import { expect, test } from "bun:test"
import { join } from "../src/presence.ts"
import { SharedText, type TextChange, type TextUpdate } from "../src/shared-text.ts"
import * as Y from "../vendor/yjs/yjs.cjs"
import { withDraft } from "./shared-text-fixture.ts"

const room = new Map()
const ada = join(room, "room", "Ada", 0)
const bo = join(room, "room", "Bo", 0)
const cy = join(room, "room", "Cy", 0)

function draft(initial: TextUpdate[] = []) {
  const doc = new SharedText(initial)
  let log = initial
  return {
    get log() {
      return log
    },
    get view() {
      return doc.view
    },
    edit(writer: typeof ada, change: TextChange) {
      const next = doc.append(log, writer, change)
      if (!next) throw new Error("Rejected edit")
      log = next
      return doc.view
    },
    reject(writer: typeof ada, change: TextChange) {
      const before = doc.view
      expect(doc.append(log, writer, change)).toBeUndefined()
      expect(doc.view).toEqual(before)
      expect(new SharedText(log).view).toEqual(before)
    },
  }
}

function edit(version: string, start: number, remove: number, insert: string) {
  return { version, diff: { start, remove, insert } }
}

function raw(base: string, client: number, change: (text: ReturnType<Y.Doc["getText"]>) => void) {
  const doc = new Y.Doc()
  if (base) Y.applyUpdate(doc, Buffer.from(base, "base64"))
  doc.clientID = client
  change(doc.getText("text"))
  const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")
  doc.destroy()
  return { update }
}

test("a delete based on abY cannot remove X from XabY", () => {
  const source = draft()
  const { version } = source.edit(ada, edit("", 0, 0, "ab"))
  const a = edit(version, 0, 0, "X")
  const b = edit(version, 2, 0, "Y")
  const ba = draft(source.log)
  const bOnly = ba.edit(bo, b)
  ba.edit(ada, a)
  const ab = draft(source.log)
  ab.edit(ada, a)
  ab.edit(bo, b)
  expect(ab.view).toEqual(ba.view)
  const c = edit(bOnly.version, 0, 1, "")
  expect(ba.edit(cy, c).text).toBe("XbY")
  expect(new SharedText(ba.log).view).toEqual(ba.view)
  ab.reject(cy, c)
  expect(ab.view.text).toBe("XabY")
  for (const order of [
    [ba, ab],
    [ab, ba],
  ]) {
    const replica = new Y.Doc()
    for (const server of order) Y.applyUpdate(replica, Buffer.from(server.view.update, "base64"))
    expect(replica.getText("text").toString()).toBe("XbY")
    replica.destroy()
  }
})

test("reopening older logs cannot give two states the same last request as a version", () => {
  const source = draft()
  const { version } = source.edit(ada, edit("", 0, 0, "ab"))
  const branch = draft(source.log)
  branch.edit(ada, edit(version, 0, 0, "X"))
  for (const server of [source, branch]) server.edit(bo, edit(version, 2, 0, "Y"))
  const reopen = (log: TextUpdate[]) =>
    draft(log.map(({ update }, i) => ({ update, version: i === log.length - 1 ? "last" : String(i) })))
  const b = reopen(source.log)
  const ab = reopen(branch.log)
  ab.reject(cy, edit(b.view.version, 0, 1, ""))
  ab.reject(cy, edit("last", 0, 1, ""))
  const refreshed = b.view.version
  b.edit(ada, edit(refreshed, 0, 0, "X"))
  expect(draft(b.log).edit(cy, edit(refreshed, 0, 1, "")).text).toBe("XbY")
})

test("a raw append survives a concurrent replacement in either delivery order", () => {
  const { update } = raw("", 42, (text) => text.insert(0, "A"))
  const append = raw(update, 42, (text) => text.insert(1, "!"))
  const replace = raw(update, 43, (text) => {
    text.delete(0, 1)
    text.insert(0, "B")
  })
  const conflict = raw("", 42, (text) => text.insert(0, "X!+"))
  function deliver(first: TextChange, second: TextChange) {
    const server = draft()
    server.edit(ada, first)
    const reopened = draft(server.log)
    const merged = reopened.edit(bo, second)
    expect(merged.text).toBe("!B")
    const replay = draft(reopened.log)
    expect(replay.view).toEqual(merged)
    replay.reject(cy, conflict)
    return merged
  }
  expect(deliver(append, replace)).toEqual(deliver(replace, append))
})

test("raw replacements with a reused insertion ID fail atomically in either order", () => {
  const source = draft()
  const { version, update } = source.edit(ada, edit("", 0, 0, "ab"))
  const prepend = edit(version, 0, 0, "U")
  const first = draft(source.log)
  expect(first.edit(ada, prepend).text).toBe("Uab")
  const entry = first.log.at(-1)
  if (!entry) throw new Error("Missing insertion")
  const client = Y.decodeUpdate(Buffer.from(entry.update, "base64")).structs[0].id.client
  const replace = raw(update, client, (text) => {
    text.insert(2, "V")
    text.delete(1, 1)
  })
  const second = draft(source.log)
  expect(second.edit(bo, replace).text).toBe("aV")
  second.reject(ada, prepend)
  first.reject(bo, replace)
})

test("a raw insertion ID can repeat only for the same insertion", () => {
  const changes = ["U", "V"].map((letter) => raw("", 42, (text) => text.insert(0, letter)))
  for (const [first, second] of [changes, changes.toReversed()]) {
    const server = draft()
    const before = server.edit(ada, first)
    expect(server.edit(bo, first)).toEqual(before)
    expect(server.log).toHaveLength(1)
    server.reject(bo, second)
  }
})

test("deleted insertions still reserve their IDs without exposing the deleted text", () => {
  const server = draft()
  const original = raw("", 42, (text) => text.insert(0, "draft"))
  const { version } = server.edit(ada, original)
  const after = server.edit(bo, edit(version, 0, 5, "sent"))
  expect(Buffer.from(after.update, "base64").includes("draft")).toBeFalse()
  const reopened = draft(server.log)
  expect(reopened.edit(cy, original)).toEqual(after)
  reopened.reject(
    cy,
    raw("", 42, (text) => text.insert(0, "other")),
  )
})

test("a replacement arriving first cannot let a split emoji block a valid append", () => {
  const { update } = raw("", 42, (text) => text.insert(0, "🦊"))
  const replace = raw(update, 43, (text) => {
    text.delete(0, 2)
    text.insert(0, "B")
  })
  const append = raw(update, 42, (text) => text.insert(2, "!"))
  for (const split of [
    raw(update, 44, (text) => text.insert(1, "?")),
    raw(update, 44, (text) => text.delete(0, 1)),
    raw(update, 44, (text) => text.delete(1, 1)),
  ]) {
    const server = draft()
    server.edit(ada, replace)
    server.reject(bo, split)
    expect(draft(server.log).edit(cy, append).text).toBe("!B")
  }
})

test("a snapshot of intact replacement characters disambiguates later edits between them", () => {
  const original = raw("", 42, (text) => text.insert(0, "��"))
  const server = draft()
  server.edit(
    ada,
    raw(original.update, 43, (text) => text.delete(0, 2)),
  )
  const insert = raw(original.update, 44, (text) => text.insert(1, "!"))
  server.reject(bo, insert)
  server.edit(cy, original)
  expect(draft(server.log).edit(bo, insert).text).toBe("!")
})

test("a raw delta cannot split an emoji recovered after deletion", () => {
  const original = raw("", 42, (text) => text.insert(0, "🦊"))
  const server = draft()
  const deletion = raw(original.update, 43, (text) => text.delete(0, 2))
  server.edit(ada, deletion)
  server.edit(bo, original)
  const client = new Y.Doc()
  Y.applyUpdate(client, Buffer.from(original.update, "base64"))
  client.clientID = 44
  let update = ""
  client.on("update", (delta) => {
    update = Buffer.from(delta).toString("base64")
  })
  client.getText("text").insert(1, "?")
  client.destroy()
  expect(update).not.toBe("")
  draft(server.log).reject(cy, { update })
})

test("the server refuses raw edits inside an emoji", () =>
  withDraft(async (joinRoom) => {
    const client = await joinRoom()
    const initial = raw("", 42, (text) => text.insert(0, "a🦊b"))
    const before = (await client.send(initial)) as { update: string }
    for (const change of [
      raw(before.update, 43, (text) => text.insert(2, "!")),
      raw(before.update, 43, (text) => text.delete(2, 1)),
    ]) {
      expect(await client.send(change)).toEqual({ type: "invalid_update" })
      expect(await client.send(initial)).toEqual(before)
    }
    const valid = raw(before.update, 43, (text) => text.insert(3, "�"))
    expect(await client.send(valid)).toMatchObject({ text: "a🦊�b" })
  }))

test("doubling replacements keeps serialized history near linear", () => {
  const server = draft()
  let half = 0
  let version = ""
  for (let i = 1; i <= 1024; i++) {
    const letter = i % 2 ? "a" : "b"
    const next = server.edit(ada, edit(version, 0, i === 1 ? 0 : 1, letter))
    expect(next.text).toBe(letter)
    version = next.version
    if (i === 512) half = JSON.stringify(server.log).length
  }
  expect(server.log).toHaveLength(1024)
  expect(JSON.stringify(server.log).length).toBeLessThan(3 * half)
  expect(new SharedText(server.log).view).toEqual(server.view)
})
