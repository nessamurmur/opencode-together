import { expect, test } from "bun:test"
import { retryUnavailable } from "../src/client.ts"
import { type Joined, type Snapshot, type Summary, type SummaryAck, Together } from "../src/rpc.ts"
import { botChatServer } from "./bot-chat-server.ts"

if (Bun.which("opencode")) {
  test("OpenCode replays A, saves XAB and reopens the entire multi-range edit", async () => {
    await using server = botChatServer()
    const { client, project } = await server.start()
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
    const ada = await join(client)
    const pending = { version: "", diff: { start: 0, remove: 0, insert: "A" }, requestID: "a" }
    await ada.update(pending)
    const bo = await join(client)
    await bo.update({ version: bo.draft.version, diff: { start: 0, remove: 0, insert: "X" } })
    const ack = await ada.update({ ...pending, diff: [pending.diff] })
    expect(ack).toMatchObject({ text: "A", requestID: "a", replayed: true, committedVersion: bo.draft.version })
    const { version, text } = await ada.update({
      version: ack.committedVersion,
      diff: { start: 1, remove: 0, insert: "B" },
    })
    expect(text).toBe("XAB")
    const left = { start: 0, remove: 1, insert: "🦊" }
    const right = { start: 2, remove: 1, insert: "e\u0301" }
    const change = { version, diff: [left, right], requestID: "batch" }
    await expect(ada.update({ ...change, diff: [right, left] })).rejects.toMatchObject({ type: "invalid_update" })
    await expect(
      ada.update({ ...change, diff: [left, { ...right, insert: "🦊".repeat(65_536) }] }),
    ).rejects.toMatchObject({ type: "invalid_update" })
    const saved = await ada.update(change)
    expect(saved).toMatchObject({ text: "🦊Ae\u0301", committedVersion: saved.version, replayed: false })
    await expect(ada.update({ ...change, diff: left })).rejects.toMatchObject({ type: "request_id_conflict" })
    await expect(ada.update({ ...change, update: saved.update })).rejects.toMatchObject({ type: "version_mismatch" })
    expect(await ada.update(change)).toEqual({ ...saved, replayed: true })
    const next = await join((await server.start()).client)
    expect(next.draft).toMatchObject({ text: saved.text, version: saved.version, update: saved.update })
  }, 30_000)

  test("OpenCode rejects an evicted ID on old and current bases after 320 no-ops", async () => {
    await using server = botChatServer()
    const { client, peer, project } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const at = { location }
    const ada = client.rpc(Together)
    const bo = peer.rpc(Together)
    const { memberID, secret } = (await retryUnavailable(() => ada.join({ room, name: "Ada" }, at))) as Joined
    const seat = { room, memberID, secret }
    const other = (await bo.join({ room, name: "Bo" }, at)) as Joined
    const { draftID } = (await ada.open(seat, at)) as Summary
    const edit = { ...seat, draftID, version: "", requestID: "a", diff: { start: 0, remove: 0, insert: "A" } }
    const { version } = (await ada.update(edit, at)) as SummaryAck
    const idle = {
      room,
      memberID: other.memberID,
      secret: other.secret,
      draftID,
      version,
      diff: { ...edit.diff, insert: "" },
    }
    for (let i = 0; i < 320; i++) await bo.update({ ...idle, requestID: String(i) }, at)
    const changed = { ...edit, diff: { ...edit.diff, insert: "B" } }
    for (const base of ["", version]) {
      await expect(ada.update({ ...changed, version: base }, at)).rejects.toMatchObject({ type: "request_id_conflict" })
    }
    const pending = { ...changed, requestID: "b" }
    await expect(ada.update(pending, at)).rejects.toMatchObject({ type: "stale_base" })
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "request_expired" })
    expect(((await bo.snapshot({ room }, at)) as Snapshot).summary).toMatchObject({ text: "A", version })
    await ada.send({ ...seat, draftID }, at)
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "request_expired" })
    await expect(ada.update(pending, at)).rejects.toMatchObject({ type: "draft_sent" })
    const next = (await ada.open(seat, at)) as Summary
    await expect(ada.update(edit, at)).rejects.toMatchObject({ type: "draft_sent" })
    expect(await ada.update({ ...edit, draftID: next.draftID }, at)).toMatchObject({ text: "A", replayed: false })
  }, 30_000)
}
