import { expect, test } from "bun:test"
import { join } from "../src/presence.ts"
import { SharedText, type TextChange, type TextUpdate } from "../src/shared-text.ts"
import * as Y from "../vendor/yjs/yjs.cjs"

declare module "../vendor/yjs/yjs.cjs" {
  function decodeUpdate(update: Uint8Array): { structs: { id: { client: number } }[] }
}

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

function draftWithOccupiedID(source: TextUpdate[], change: TextChange, deleted: boolean) {
  const branch = draft(source)
  branch.edit(ada, change)
  const entry = branch.log.at(-1)
  if (!entry) throw new Error("Missing insertion")
  const doc = new Y.Doc()
  doc.clientID = Y.decodeUpdate(Buffer.from(entry.update, "base64")).structs[0].id.client
  const text = doc.getText("text")
  text.insert(0, "other")
  if (deleted) text.delete(0, 5)
  const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")
  doc.destroy()
  return draft([...source, { update, version: "legacy" }])
}

test("an occupied insertion ID cannot turn a replacement into a deletion", () => {
  const source = draft()
  const { version } = source.edit(ada, edit("", 0, 0, "ab"))
  for (const change of [edit(version, 0, 0, "U"), edit(version, 1, 1, "V")]) {
    for (const deleted of [false, true]) {
      const server = draftWithOccupiedID(source.log, change, deleted)
      server.reject(ada, change)
      expect(server.view.text).toContain("ab")
    }
  }
})

test("retrying an insertion after deletion and reopen keeps its ID and hides the deleted text", () => {
  const server = draft()
  const original = edit("", 0, 0, "draft")
  const before = server.edit(ada, original)
  expect(server.edit(ada, original)).toEqual(before)
  expect(server.log).toHaveLength(1)
  const after = server.edit(bo, edit(before.version, 0, 5, "sent"))
  expect(Buffer.from(after.update, "base64").includes("draft")).toBeFalse()
  const reopened = draft(server.log)
  expect(reopened.edit(ada, original)).toEqual(after)
  expect(reopened.log).toHaveLength(2)
})

test("offset one is inside the old emoji but after its replacement, even after reopen", () => {
  const server = draft()
  const fox = server.edit(ada, edit("", 0, 0, "🦊"))
  const letter = server.edit(ada, edit(fox.version, 0, 2, "B"))
  server.reject(bo, edit(fox.version, 1, 0, "!"))
  server.reject(bo, edit(fox.version, 1, 1, "X"))
  const reopened = draft(server.log)
  expect(reopened.view).toEqual(letter)
  expect(reopened.edit(bo, edit(letter.version, 1, 0, "!")).text).toBe("B!")
  expect(draft(reopened.log).view).toEqual(reopened.view)
})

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
