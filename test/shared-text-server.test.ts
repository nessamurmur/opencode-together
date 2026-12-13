import { expect, test } from "bun:test"
import { retryUnavailable } from "../src/client.ts"
import { diff, type Joined, type Summary, Together } from "../src/rpc.ts"
import * as Y from "../vendor/yjs/yjs.cjs"
import { botChatServer } from "./bot-chat-server.ts"
import { text, update, withDraft } from "./shared-text-fixture.ts"

test("only a live seat in this room can change its draft", () =>
  withDraft(async (join, clock) => {
    const ada = await join()
    const bo = await join(crypto.randomUUID())
    const change = { version: "", diff: diff("", "x") }
    expect(await ada.send({ secret: "wrong", update })).toMatchObject({ type: "not_member" })
    expect(await ada.send({ room: bo.seat.room, ...change })).toMatchObject({ type: "not_member" })
    expect(await ada.edit("ours")).toBe("ours")
    expect(await bo.edit("")).toBe("")
    clock.now += 15_000
    expect(await ada.send(change)).toMatchObject({ type: "not_member" })
    const next = await join()
    expect(await next.edit("")).toBe("")
  }))

test("updateText refuses every raw update without changing the draft", () =>
  withDraft(async (join) => {
    const client = await join()
    await client.edit("keep")
    for (const request of [{ update }, { update: "bad" }, { update, version: "", diff: diff("", text) }]) {
      expect(await client.send(request)).toMatchObject({
        type: "version_mismatch",
        message: expect.stringMatching(/upgrade/i),
      })
    }
    expect(await client.edit("keep")).toBe("keep")
  }))

test("a diff must match its seat's version and whole characters", () =>
  withDraft(async (join) => {
    const client = await join()
    const first = { version: "", diff: diff("", "🦊") }
    const { version } = (await client.send(first)) as { version: string }
    for (const invalid of [
      first,
      { version, diff: { start: 1, remove: 0, insert: "x" } },
      { version, diff: { start: 0, remove: 1, insert: "" } },
      { version, diff: { start: 0, remove: 3, insert: "" } },
      { version, diff: { start: 1, remove: 1, insert: "X" } },
      { version, diff: { start: 2, remove: 0, insert: "\ud800" } },
    ]) {
      expect(await client.send(invalid)).toMatchObject({ type: "invalid_update" })
    }
    expect(await client.send({ version, diff: diff("🦊", "🦁") })).toMatchObject({ text: "🦁" })
  }))

if (Bun.which("opencode")) {
  test("OpenCode rejects raw updates and reopens the last valid range edit", async () => {
    await using server = botChatServer()
    const { client, project } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const at = { location }
    async function connect(host: typeof client) {
      const rpc = host.rpc(Together)
      const { memberID, secret } = (await retryUnavailable(() => rpc.join({ room }, at))) as Joined
      const seat = { room, memberID, secret }
      const draft = (await rpc.open(seat, at)) as Summary
      return {
        draft,
        edit: (change: object) => rpc.update({ ...seat, draftID: draft.draftID, ...change }, at) as Promise<Summary>,
        updateText: (change: object) => rpc.updateText({ ...seat, ...change }, at),
      }
    }
    const first = await connect(client)
    const fox = await first.edit({ version: "", diff: diff("", "🦊") })
    const letter = await first.edit({ version: fox.version, diff: diff("🦊", "B") })
    const upgrade = { type: "version_mismatch", message: expect.stringMatching(/upgrade/i) }
    await expect(first.edit({ update: fox.update })).rejects.toMatchObject(upgrade)
    await expect(first.edit({ update: null, diff: {} })).rejects.toMatchObject(upgrade)
    await expect(first.updateText({ update: letter.update })).rejects.toMatchObject(upgrade)
    for (const start of [-1, 0.5, 1, 3]) {
      const change = { version: fox.version, diff: { start, remove: 0, insert: "!" } }
      await expect(first.edit(change)).rejects.toMatchObject({ type: "invalid_update" })
    }
    const next = await connect((await server.start()).client)
    expect(next.draft).toMatchObject({ draftID: letter.draftID, text: "B", version: letter.version })
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Buffer.from(next.draft.update, "base64"))
    expect(doc.getText("text").toString()).toBe("B")
    doc.destroy()
    await expect(next.edit({ version: fox.version, diff: diff("🦊", "old") })).rejects.toMatchObject({
      type: "stale_base",
    })
    expect((await next.edit({ version: letter.version, diff: diff("B", "B!") })).text).toBe("B!")
  }, 30000)
}
