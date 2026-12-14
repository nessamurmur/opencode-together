import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { OpenCode } from "@opencode/client"
import { retryUnavailable } from "../src/client.ts"
import {
  type Joined,
  type Snapshot,
  type Summary,
  type SummaryAck,
  type SummaryCatchUp,
  type SummaryEvent,
  Together,
} from "../src/rpc.ts"
import { botChatServer } from "./bot-chat-server.ts"

async function connected(client: ReturnType<typeof OpenCode.make>) {
  for await (const event of client.event.subscribe()) {
    if (event.type === "server.connected") return
  }
  throw new Error("Event stream closed before connecting")
}

if (Bun.which("opencode")) {
  test("OpenCode routes a second project's join, edit and replay to the session home", async () => {
    await using server = botChatServer()
    const { client, project } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const directory = `${project}-other`
    await mkdir(directory)
    const other = { location: { directory } }
    const rpc = client.rpc(Together)
    const ada = (await retryUnavailable(() => rpc.join({ room }, { location }))) as Joined
    const { draftID } = (await rpc.open({ room, memberID: ada.memberID, secret: ada.secret }, { location })) as Summary
    const bo = (await retryUnavailable(() => rpc.join({ room }, other))) as Joined
    expect(bo.summary?.draftID).toBe(draftID)
    const edit = {
      room,
      memberID: bo.memberID,
      secret: bo.secret,
      draftID,
      version: "",
      seq: 1,
      diff: { start: 0, remove: 0, insert: "A" },
    }
    const ack = (await rpc.update(edit, other)) as SummaryAck
    expect(ack).toMatchObject({ text: "A", replayed: false })
    expect(await rpc.update(edit, { location })).toEqual({ ...ack, replayed: true })
    const { client: restarted } = await server.start()
    const snapshot = await retryUnavailable(() => restarted.rpc(Together).snapshot({ room }, { location }))
    expect(snapshot).toMatchObject({ summary: { draftID, text: "A" } })
  }, 30_000)

  test("OpenCode replays A after a lost reply and HTTP 503, then returns a snapshot after restart", async () => {
    await using server = botChatServer()
    const { client, project, baseUrl, env } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const at = { location }
    async function join(host: typeof client) {
      const rpc = host.rpc(Together)
      const { memberID, secret } = (await retryUnavailable(() => rpc.join({ room }, at))) as Joined
      const seat = { room, memberID, secret }
      const draft = (await rpc.open(seat, at)) as Summary
      return {
        draft,
        since: (version: string) => rpc.catchUp({ ...seat, draftID: draft.draftID, version }, at),
        update: (change: object) =>
          rpc.update({ ...seat, draftID: draft.draftID, ...change }, at) as Promise<SummaryAck>,
      }
    }
    let attempts = 0
    const ada = await join(
      OpenCode.make({
        baseUrl,
        headers: { authorization: `Basic ${btoa(`opencode:${env.OPENCODE_PASSWORD}`)}` },
        fetch: (async (url, init) => {
          const response = await fetch(url, init)
          if (new URL(response.url).pathname.endsWith("/update") && response.ok && ++attempts <= 2) {
            await response.arrayBuffer()
            if (attempts === 1) throw new Error("lost reply")
            return new Response(null, { status: 503 })
          }
          return response
        }) as typeof fetch,
      }),
    )
    const pending = { version: "", diff: { start: 0, remove: 0, insert: "A" }, seq: 1, requestID: "a" }
    await expect(ada.update(pending)).rejects.toMatchObject({ reason: "Transport" })
    const bo = await join(client)
    await bo.update({ version: bo.draft.version, diff: { start: 0, remove: 0, insert: "X" } })
    await expect(ada.update(pending)).rejects.toMatchObject({ cause: { status: 503 } })
    const ack = await ada.update({ ...pending, diff: [pending.diff] })
    expect(ack).toMatchObject({ text: "A", seq: 1, requestID: "a", replayed: true, committedVersion: 1 })
    expect(ack.version).toBe(bo.draft.version)
    const { version, text } = await ada.update({
      version: ack.version,
      seq: 2,
      diff: { start: 1, remove: 0, insert: "B" },
    })
    expect(text).toBe("XAB")
    const left = { start: 0, remove: 1, insert: "🦊" }
    const right = { start: 2, remove: 1, insert: "e\u0301" }
    const change = { version, diff: [left, right], seq: 3, requestID: "batch" }
    await expect(ada.update({ ...change, diff: [right, left] })).rejects.toMatchObject({ type: "invalid_update" })
    await expect(
      ada.update({ ...change, diff: [left, { ...right, insert: "🦊".repeat(65_536) }] }),
    ).rejects.toMatchObject({ type: "invalid_update" })
    const saved = await ada.update(change)
    expect(saved).toMatchObject({ text: "🦊Ae\u0301", committedVersion: 4, replayed: false })
    await expect(ada.update({ ...change, diff: left })).rejects.toMatchObject({ type: "request_id_conflict" })
    await expect(ada.update({ ...change, update: saved.update })).rejects.toMatchObject({ type: "version_mismatch" })
    expect(await ada.update(change)).toEqual({ ...saved, replayed: true })
    const reply = (await ada.since("")) as SummaryCatchUp
    if (!("ops" in reply)) throw new Error("Missing edits")
    expect(reply).toMatchObject({ draftID: saved.draftID, version: saved.version, editors: saved.editors })
    expect(reply.ops).toHaveLength(4)
    expect(reply.ops[0]).toMatchObject({
      writer: { memberID: ack.memberID },
      seq: ack.seq,
      requestID: ack.requestID,
      previousVersion: "",
      version: ack.version,
      ranges: [pending.diff],
    })
    expect(reply.ops[3].ranges).toEqual([left, right])
    const next = await join((await server.start()).client)
    expect(next.draft).toMatchObject({ text: saved.text, version: saved.version, update: saved.update })
    for (const op of reply.ops) {
      expect(await next.since(op.previousVersion)).toMatchObject({ summary: next.draft })
    }
    expect(await next.since(saved.version)).toMatchObject({ summary: next.draft })
  }, 30_000)

  test("OpenCode catches up after a delayed subscription without losing or repeating an edit", async () => {
    await using server = botChatServer()
    const { client, project, baseUrl, env } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const at = { location }
    const writer = client.rpc(Together)
    const { memberID, secret } = (await retryUnavailable(() => writer.join({ room }, at))) as Joined
    const initial = (await writer.open({ room, memberID, secret }, at)) as Summary
    const { draftID } = initial
    const seat = { room, memberID, secret, draftID }
    const gate = Promise.withResolvers<void>()
    const reader = OpenCode.make({
      baseUrl,
      headers: { authorization: `Basic ${btoa(`opencode:${env.OPENCODE_PASSWORD}`)}` },
      fetch: (async (url, init) => {
        await gate.promise
        return fetch(url, init)
      }) as typeof fetch,
    })
    const rpc = reader.rpc(Together)
    const live: SummaryEvent[] = []
    const last = Promise.withResolvers<void>()
    const off = rpc.events.on("summary", ({ data }) => {
      const event = data as unknown as SummaryEvent
      if (event.room !== room) return
      live.push(event)
      if (event.op?.seq === 3) last.resolve()
    })
    const ready = connected(reader)
    const write = (seq: number, version: string) =>
      writer.update(
        { ...seat, seq, version, diff: { start: 0, remove: 0, insert: String(seq) } },
        at,
      ) as Promise<SummaryAck>
    const first = await write(1, "")
    gate.resolve()
    await ready
    const editor = (await rpc.join({ room }, at)) as Joined
    await rpc.open({ room, memberID: editor.memberID, secret: editor.secret }, at)
    const second = await write(2, first.version)
    const reply = (await rpc.catchUp({ ...seat, version: "" }, at)) as SummaryCatchUp
    if (!("ops" in reply)) throw new Error("Missing edits")
    const third = await write(3, second.version)
    await last.promise
    off()
    expect(reply.ops.map((op) => op.seq)).toEqual([1, 2])
    expect(reply.ops.map((op) => op.previousVersion)).toEqual(["", first.version])
    expect(live.map(({ op }) => op?.seq)).toEqual([undefined, 2, 3])
    expect(live[0].summary.version).toBe(first.version)
    expect(live.map((event) => event.order)).toEqual([reply.order - 1, reply.order, reply.order + 1])
    for (const event of live) expect(event.lifetime).toBe(reply.lifetime)
    expect(live[1].op).toEqual(reply.ops[1])
    expect(live[2].op).toMatchObject({ previousVersion: reply.version, version: third.version })
    expect(live[2].summary.text).toBe("321")
  }, 30_000)

  async function editors(server: ReturnType<typeof botChatServer>) {
    const { client, peer, project } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const at = { location }
    const ada = client.rpc(Together)
    const bo = peer.rpc(Together)
    const { memberID, secret } = (await retryUnavailable(() => ada.join({ room, name: "Ada" }, at))) as Joined
    const seat = { room, memberID, secret }
    const other = (await bo.join({ room, name: "Bo" }, at)) as Joined
    const base = (await ada.open(seat, at)) as Summary
    const writer = { room, memberID: other.memberID, secret: other.secret, draftID: base.draftID }
    async function noOps(version: string, count: number) {
      const idle = { ...writer, version, diff: { start: 0, remove: 0, insert: "" } }
      for (let i = 0; i < count; i++) await bo.update({ ...idle, seq: i + 1 }, at)
    }
    return { ada, bo, seat, base, at, noOps }
  }

  test("OpenCode rejects invalid sequence numbers and accepts a gap only once", async () => {
    await using server = botChatServer()
    const { ada, seat, base, at } = await editors(server)
    const edit = { ...seat, draftID: base.draftID, version: "", diff: { start: 0, remove: 0, insert: "A" } }
    for (const bad of [{ requestID: "alone" }, { seq: -1 }, { seq: 0.5 }, { seq: Number.MAX_SAFE_INTEGER + 1 }]) {
      await expect(ada.update({ ...edit, ...bad }, at)).rejects.toMatchObject({ type: "invalid_update" })
    }
    const idle = { seq: 0, diff: { start: 0, remove: 0, insert: "" } }
    expect(await ada.update({ ...edit, ...idle }, at)).toMatchObject({
      memberID: seat.memberID,
      seq: 0,
      committedVersion: 0,
    })
    const write = () => ada.update({ ...edit, seq: 5 }, at) as Promise<SummaryAck>
    const replies = await Promise.all([write(), write(), write()])
    expect(replies.map((r) => r.replayed).sort()).toEqual([false, true, true])
    for (const reply of replies) expect(reply).toMatchObject({ seq: 5, text: "A" })
    await expect(ada.update({ ...edit, seq: 4 }, at)).rejects.toMatchObject({ type: "request_expired" })
    expect(((await ada.snapshot(seat, at)) as Snapshot).summary?.text).toBe("A")
  }, 30_000)

  test("OpenCode rejects an evicted sequence number on old and current bases after 320 no-ops", async () => {
    await using server = botChatServer()
    const { ada, bo, seat, base, at, noOps } = await editors(server)
    const { draftID } = base
    const edit = { ...seat, draftID, version: "", seq: 1, requestID: "a", diff: { start: 0, remove: 0, insert: "A" } }
    const { version } = (await ada.update(edit, at)) as SummaryAck
    await noOps(version, 320)
    const changed = { ...edit, diff: { ...edit.diff, insert: "B" } }
    for (const from of ["", version]) {
      await expect(ada.update({ ...changed, version: from }, at)).rejects.toMatchObject({ type: "request_expired" })
    }
    const pending = { ...changed, seq: 2 }
    await expect(ada.update(pending, at)).rejects.toMatchObject({ type: "stale_base" })
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "request_expired" })
    expect(((await bo.snapshot({ room: seat.room }, at)) as Snapshot).summary).toMatchObject({ text: "A", version })
    await ada.send({ ...seat, draftID }, at)
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "request_expired" })
    await expect(ada.update(pending, at)).rejects.toMatchObject({ type: "draft_sent" })
    const next = (await ada.open(seat, at)) as Summary
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "draft_sent" })
    expect(await ada.update({ ...edit, draftID: next.draftID }, at)).toMatchObject({ text: "A", replayed: false })
  }, 30_000)
}
