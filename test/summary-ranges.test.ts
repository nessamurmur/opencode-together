import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client"
import { saveSummaryEdit, Together } from "opencode-together/summary"
import { retryUnavailable } from "../src/client.ts"
import type { Joined, Snapshot, Summary, SummaryAck } from "../src/rpc.ts"
import { botChatServer } from "./bot-chat-server.ts"

const seat = { room: "room", memberID: "ada", secret: "test" }
const base = { draftID: "draft", version: "", text: "", update: "", editors: [] }
const edit = { seq: 1, diff: { start: 0, remove: 0, insert: "A" } }
const summary = { ...base, version: "v", text: "A" }
const ack = { ...summary, memberID: seat.memberID, seq: edit.seq, committedVersion: 1, replayed: false }

test.each([
  ["legacy summary", summary],
  ["missing seat", { ...ack, memberID: undefined }],
  ["wrong seat", { ...ack, memberID: "bo" }],
  ["missing sequence", { ...ack, seq: undefined }],
  ["wrong sequence", { ...ack, seq: 2 }],
  ["missing version", { ...ack, committedVersion: undefined }],
  ["null version", { ...ack, committedVersion: null }],
  ["string version", { ...ack, committedVersion: "1" }],
  ["negative version", { ...ack, committedVersion: -1 }],
  ["fractional version", { ...ack, committedVersion: 0.5 }],
] as const)("saveSummaryEdit rejects a %s", async (_, reply) => {
  const rpc = { update: async () => reply, snapshot: async () => ({}) }
  await expect(saveSummaryEdit(rpc, seat, base, edit)).rejects.toMatchObject({ type: "unrecognized_server" })
})

if (Bun.which("opencode")) {
  test("OpenCode replays A, saves XAB and reopens the entire multi-range edit", async () => {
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
    const next = await join((await server.start()).client)
    expect(next.draft).toMatchObject({ text: saved.text, version: saved.version, update: saved.update })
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
    return { ada, bo, seat, writer, base, at, noOps }
  }

  test("OpenCode rejects invalid sequence numbers and accepts a gap only once", async () => {
    await using server = botChatServer()
    const { ada, seat, base, at } = await editors(server)
    const edit = { ...seat, draftID: base.draftID, version: "", diff: { start: 0, remove: 0, insert: "A" } }
    for (const bad of [{ requestID: "alone" }, { seq: -1 }, { seq: 0.5 }, { seq: Number.MAX_SAFE_INTEGER + 1 }]) {
      await expect(ada.update({ ...edit, ...bad }, at)).rejects.toMatchObject({ type: "invalid_update" })
    }
    const idle = { seq: 0, diff: { start: 0, remove: 0, insert: "" } }
    expect(await saveSummaryEdit(ada, seat, base, idle, at)).toMatchObject({
      status: "acknowledged",
      summary: { memberID: seat.memberID, seq: 0, committedVersion: 0 },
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
    const recovered = await saveSummaryEdit(ada, seat, base, edit, at)
    expect(recovered).toMatchObject({ status: "request_expired", summary: { text: "A", version } })
    expect(((await bo.snapshot({ room: seat.room }, at)) as Snapshot).summary).toMatchObject({ text: "A", version })
    await ada.send({ ...seat, draftID }, at)
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "request_expired" })
    await expect(ada.update(pending, at)).rejects.toMatchObject({ type: "draft_sent" })
    const next = (await ada.open(seat, at)) as Summary
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "draft_sent" })
    expect(await ada.update({ ...edit, draftID: next.draftID }, at)).toMatchObject({ text: "A", replayed: false })
  }, 30_000)

  test("OpenCode rebases an offline replacement across another member's insert", async () => {
    await using server = botChatServer()
    const { ada, bo, seat, writer, base, at, noOps } = await editors(server)
    const dog = { start: 0, remove: 0, insert: "dog" }
    const before = (await ada.update({ ...seat, draftID: base.draftID, version: "", diff: dog }, at)) as Summary
    const insert = { ...writer, version: before.version, seq: 0, diff: { ...dog, start: 1, insert: "!" } }
    const { version } = (await bo.update(insert, at)) as SummaryAck
    await noOps(version, 64)
    const edit = { seq: 1, diff: { start: 0, remove: 3, insert: "cat" } }
    const response = await saveSummaryEdit(ada, seat, before, edit, at)
    expect(response).toMatchObject({ status: "stale_base", summary: { version, text: "d!og" } })
    if (response.status !== "stale_base") throw new Error("Missing rebased edit")
    const saved = await saveSummaryEdit(ada, seat, response.summary, { ...response.pending, seq: 2 }, at)
    expect(saved).toMatchObject({ status: "acknowledged", summary: { text: "!cat", replayed: false } })
    expect(((await bo.snapshot({ room: seat.room }, at)) as Snapshot).summary?.text).toBe("!cat")
  }, 30_000)
}
