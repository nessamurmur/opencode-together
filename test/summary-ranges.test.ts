import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client"
import { retryUnavailable } from "../src/client.ts"
import { type Joined, type Snapshot, type Summary, type SummaryAck, Together } from "../src/rpc.ts"
import type { State } from "../src/summary-draft.ts"
import { botChatServer } from "./bot-chat-server.ts"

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
    return { ada, bo, seat, base, at, noOps }
  }

  test("OpenCode restores the reply horizon from an oversized SQLite draft on restart", async () => {
    await using server = botChatServer()
    const { ada, seat, base, at } = await editors(server)
    const { room } = seat
    const { draftID } = base
    const diff = { start: 0, remove: 0, insert: "x" }
    const [path] = new Bun.Glob("**/opencode.db").scanSync({ cwd: server.home, dot: true, absolute: true })
    using db = new Database(path, { create: false })
    const row = db.query<{ value: string }, [string]>(
      "SELECT value FROM kv WHERE key LIKE '%summary%' AND json_extract(value, '$.draftID') = ?",
    )
    function read(): State {
      const result = row.get(draftID)
      if (!result) throw new Error("Missing summary")
      return JSON.parse(result.value)
    }
    const versions = [""]
    const edit = async (seq: number) => {
      const ack = (await ada.update({ ...seat, draftID, version: versions[seq], seq, diff }, at)) as SummaryAck
      versions.push(ack.version)
    }
    await edit(0)
    expect(read().horizon).toBe(1)
    await edit(1)
    const first = read().recent[1]
    for (let seq = 2; seq <= 65; seq++) await edit(seq)
    const stored = read()
    stored.recent.unshift(first)
    stored.horizon = 0
    stored.log = stored.log.map((entry, i) => ({
      ...entry,
      op: { writer: base.editors[0], previousVersion: versions[i], version: entry.version, ranges: [diff] },
    }))
    db.query("UPDATE kv SET value = ? WHERE key LIKE '%summary%' AND json_extract(value, '$.draftID') = ?").run(
      JSON.stringify(stored),
      draftID,
    )

    const rpc = (await server.start()).client.rpc(Together)
    const { memberID, secret, summary } = (await retryUnavailable(() => rpc.join({ room }, at))) as Joined
    expect(summary).toMatchObject({ version: versions[66], text: "x".repeat(66) })
    const write = (version: string) => rpc.update({ room, memberID, secret, draftID, version, seq: 1, diff }, at)
    await expect(write(versions[2])).rejects.toMatchObject({ type: "stale_base" })
    const ack = (await write(versions[3])) as SummaryAck
    expect(ack).toMatchObject({ committedVersion: 67, replayed: false })
    expect(await write(versions[3])).toEqual({ ...ack, replayed: true })
    const saved = read()
    expect(saved.recent).toHaveLength(64)
    expect(saved.horizon).toBe(4)
    expect(saved.highest).toEqual({ [seat.memberID]: 65, [memberID]: 1 })
    expect(saved.log.some((entry) => entry.op)).toBeFalse()
  }, 30_000)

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
