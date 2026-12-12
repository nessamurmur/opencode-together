import { expect, test } from "bun:test"
import { diff } from "../src/rpc.ts"
import * as Y from "../vendor/yjs/yjs.cjs"
import { text, update, withDraft } from "./shared-text-fixture.ts"

test("a delayed append stays after a teammate replaces the whole draft", async () => {
  for (let i = 0; i < 32; i++) {
    await withDraft(async (join) => {
      const ada = await join()
      const bo = await join()
      await ada.edit("cat dog owl")
      expect(await bo.edit("")).toBe("cat dog owl")
      await ada.edit("fox dog bat")
      expect(await bo.edit("cat dog owl!")).toBe("fox dog bat!")
    })
  }
})

test("an insertion inside a replacement survives in either order", async () => {
  for (const replaceFirst of [true, false]) {
    await withDraft(async (join) => {
      const ada = await join()
      const bo = await join()
      await ada.edit("Ship the draft today.")
      expect(await bo.edit("")).toBe("Ship the draft today.")
      const replace = () => ada.edit("Ship version two today.")
      const insert = () => bo.edit("Ship the final draft today.")
      const [first, second] = replaceFirst ? [replace, insert] : [insert, replace]
      await first()
      expect(await second()).toBe("Ship final version two today.")
    })
  }
})

test("the room returns a base64 Yjs update that recreates the text in a fresh document", () =>
  withDraft(async (join) => {
    const desktop = await join()
    const reply = (await desktop.send({ update })) as { update: string }
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Buffer.from(reply.update, "base64"))
    expect(doc.getText("text").toString()).toBe(text)
    doc.destroy()
  }))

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

test("the room refuses malformed base64 and truncated Yjs data without changing the draft", () =>
  withDraft(async (join) => {
    const client = await join()
    await client.edit("keep")
    for (const invalid of [`${update}!`, "AA==", update.slice(0, -4)]) {
      expect(await client.send({ update: invalid })).toMatchObject({ type: "invalid_update" })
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
      { version, diff: diff("🦊", ""), update },
    ]) {
      expect(await client.send(invalid)).toMatchObject({ type: "invalid_update" })
    }
    expect(await client.send({ version, diff: diff("🦊", "🦁") })).toMatchObject({ text: "🦁" })
  }))
