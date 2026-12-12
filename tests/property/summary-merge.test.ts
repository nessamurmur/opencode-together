import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { join } from "../../src/presence.ts"
import type { TextDiff } from "../../src/rpc.ts"
import { SharedText } from "../../src/shared-text.ts"
import * as Y from "../../vendor/yjs/yjs.cjs"

function orders<T>(items: T[]): T[][] {
  if (!items.length) return [[]]
  return items.flatMap((item, i) => orders(items.toSpliced(i, 1)).map((rest) => [item, ...rest]))
}

function expectedForTieOrder(base: string, edits: TextDiff[]) {
  let result = ""
  for (let i = 0; i <= base.length; i++) {
    for (const edit of edits) if (edit.start + edit.remove === i) result += edit.insert
    if (i < base.length && !edits.some(({ start, remove }) => start <= i && i < start + remove)) result += base[i]
  }
  return result
}

function merge(base: string, edits: (TextDiff & { writer?: number })[]) {
  const room = new Map()
  const author = join(room, "room", "Author", 0)
  const source = new SharedText()
  const initial = source.append([], author, { version: "", diff: { start: 0, remove: 0, insert: base } })
  if (!initial) throw new Error("Rejected base")
  const { version } = source.view
  const writers = edits.map((_, i) => join(room, "room", String(i), 0))
  const changes = edits.map(({ writer, ...diff }, i) => ({ seat: writers[writer ?? i], diff }))
  const replica = new Y.Doc()
  let agreed: string | undefined
  try {
    for (const order of orders(changes)) {
      const server = new SharedText(initial)
      let log = initial
      for (const { seat, diff } of order) {
        const next = server.append(log, seat, { version, diff })
        if (!next) throw new Error("Rejected valid edit")
        log = next
      }
      const { text, update } = server.view
      agreed ??= text
      expect(text).toBe(agreed)
      expect(new SharedText(log).view.text).toBe(agreed)
      Y.applyUpdate(replica, Buffer.from(update, "base64"))
      expect(replica.getText("text").toString()).toBe(agreed)
    }
    return replica.getText("text").toString()
  } finally {
    replica.destroy()
  }
}

const text = gs.oneOf(
  gs.sampledFrom(["a", "aa", "🦊🦊", "e\u0301", "日", ""]),
  gs.text({ codec: "utf-8", maxSize: 16 }),
)

test("concurrent edits converge in every delivery order and keep each insertion and untouched character once", () =>
  hegel.test((tc) => {
    const base = tc.draw(text, "base")
    const gaps = [0]
    for (const point of base) gaps.push(gaps[gaps.length - 1] + point.length)
    const edit = gs.composite<TextDiff>((tc) => {
      const start = tc.draw(gs.sampledFrom(gaps))
      const end = tc.draw(gs.sampledFrom(gaps.filter((gap) => gap >= start)))
      return { start, remove: end - start, insert: tc.draw(text) }
    })
    const edits = tc.draw(gs.arrays(edit, { maxSize: 4 }), "edits")
    const expected = orders(edits).map((order) => expectedForTieOrder(base, order))
    expect(expected).toContain(merge(base, edits))
  }))

test("a deletion from an older version preserves every concurrent insertion", () =>
  hegel.test((tc) => {
    const words = tc.draw(gs.arrays(gs.sampledFrom(["a", "日", "🦊", "e\u0301"]), { minSize: 7, maxSize: 24 }), "words")
    const base = `${words.join("")}b`
    const room = new Map()
    const author = join(room, "room", "Author", 0)
    const source = new SharedText()
    const initial = source.append([], author, { version: "", diff: { start: 0, remove: 0, insert: base } })
    if (!initial) throw new Error("Rejected base")
    const { version } = source.view
    const insertAt = (start: number, insert: string) => ({
      seat: join(room, "room", insert, 0),
      diff: { start, remove: 0, insert },
    })
    const inserts = words.map((_, i) => insertAt(words.slice(0, i).join("").length, String(i)))
    const order = tc.draw(gs.permutations(inserts.map((_, i) => i)), "delivery")
    const suffix = insertAt(base.length, "Y")
    const withSuffix = source.append(initial, suffix.seat, { version, diff: suffix.diff })
    if (!withSuffix) throw new Error("Rejected suffix")
    const deletion = { version: source.view.version, diff: { start: 0, remove: base.length - 1, insert: "" } }
    const expected = `${inserts.map(({ diff }) => diff.insert).join("")}bY`
    const replica = new Y.Doc()
    try {
      for (const [start, edits] of [
        [withSuffix, inserts],
        [initial, [...order.map((i) => inserts[i]), suffix]],
      ] as const) {
        const server = new SharedText(start)
        let log = start
        for (const { seat, diff } of edits) {
          const next = server.append(log, seat, { version, diff })
          if (!next) throw new Error("Rejected insertion")
          log = next
        }
        const before = server.view
        const result = server.append(log, author, deletion)
        if (result) expect(server.view.text).toBe(expected)
        else {
          expect(start).toBe(initial)
          expect(server.view).toEqual(before)
        }
        const reopened = new SharedText(result ?? log)
        expect(reopened.view).toEqual(server.view)
        Y.applyUpdate(replica, Buffer.from(reopened.view.update, "base64"))
        expect(replica.getText("text").toString()).toBe(expected)
      }
    } finally {
      replica.destroy()
    }
  }))

test("an insertion inside a replacement stays before the replacement text", () =>
  hegel.test((tc) => {
    const left = tc.draw(gs.text({ codec: "utf-8", minSize: 1, maxSize: 12 }), "left")
    const right = tc.draw(gs.text({ codec: "utf-8", minSize: 1, maxSize: 12 }), "right")
    const base = left + right
    expect(
      merge(base, [
        { start: 0, remove: base.length, insert: "X" },
        { start: left.length, remove: 0, insert: "!" },
      ]),
    ).toBe("!X")
  }))

test("deleting an anchor cannot reorder late insertions inside a replacement", () => {
  const replace = { start: 1, remove: 3, insert: "X" }
  const bang = { start: 2, remove: 0, insert: "!" }
  expect(merge("abcde", [{ start: 2, remove: 2, insert: "" }, bang, replace])).toBe("a!Xe")
  expect(merge("abcde", [replace, bang, { start: 3, remove: 0, insert: "?" }])).toBe("a!?Xe")
})

test("deleting the first occurrence leaves the second one intact", () => {
  for (const word of ["cat", "🦊", "e\u0301"]) {
    const prefix = `old ${word}, `
    const base = `${prefix}new ${word}.`
    expect(
      merge(base, [
        { start: 0, remove: prefix.length, insert: "" },
        { writer: 0, start: base.length - 1, remove: 0, insert: ", too" },
        { start: 4, remove: word.length, insert: "" },
      ]),
    ).toBe(`new ${word}, too.`)
  }
})

test("typing at the start of a replacement stays before the new words", () => {
  expect(
    merge("the cat", [
      { start: 4, remove: 3, insert: "dog and the car" },
      { start: 4, remove: 0, insert: "big " },
    ]),
  ).toBe("the big dog and the car")
})

test("editing both sides of a long identifier keeps the entire new suffix", () => {
  const phrase = "dog internationalizationConfigurationSettings"
  const suffix = " in the lab."
  expect(
    merge(`Use ${phrase}${suffix}`, [
      { start: 0, remove: 3, insert: "Check" },
      { writer: 0, start: 4 + phrase.length, remove: suffix.length, insert: " tomorrow. Meet in the hall." },
      { start: 4, remove: phrase.length, insert: "cat" },
    ]),
  ).toBe("Check cat tomorrow. Meet in the hall.")
})

test("different changes from one seat on the same version converge too", () => {
  const edits = ["A", "B"].map((insert) => ({ writer: 0, start: 0, remove: 0, insert }))
  expect(["AB", "BA"]).toContain(merge("", edits))
})

test("only accepted snapshots can supply missing characters for later collision checks", () =>
  hegel.test((tc) => {
    const hidden = `A${tc.draw(text, "deleted")}`
    const tail = `!${tc.draw(text, "visible")}`
    const conflict = `X${hidden.slice(1)}`
    const writer = join(new Map(), "room", "Ada", 0)
    function snapshot(value: string, remove = 0) {
      const doc = new Y.Doc()
      doc.clientID = 42
      const body = doc.getText("text")
      body.insert(0, value)
      if (remove) body.delete(0, remove)
      const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")
      doc.destroy()
      return { update }
    }
    const server = new SharedText()
    const log = server.append([], writer, snapshot(hidden + tail, hidden.length))
    if (!log) throw new Error("Rejected deletion")
    const before = server.view
    expect(server.append(log, writer, snapshot(`${conflict}?`))).toBeUndefined()
    const original = snapshot(hidden + tail)
    const learned = server.append(log, writer, original)
    if (!learned) throw new Error("Rejected original text")
    expect(server.view).toEqual(before)
    const reopened = new SharedText(learned)
    expect(reopened.append(learned, writer, snapshot(`${conflict}${tail}+`))).toBeUndefined()
    expect(reopened.view).toEqual(before)
  }))

test("an occupied Yjs ID cannot turn a replacement into a deletion", () => {
  const writer = join(new Map(), "room", "Ada", 0)
  const source = new SharedText()
  const log = source.append([], writer, { version: "", diff: { start: 0, remove: 0, insert: "a" } })
  if (!log) throw new Error("Rejected base")
  const change = { version: source.view.version, diff: { start: 0, remove: 1, insert: "b" } }
  const branch = new SharedText(log)
  const replacement = branch.append(log, writer, change)?.at(-1)
  if (!replacement) throw new Error("Rejected replacement")
  const occupied = new Y.Doc()
  occupied.clientID = Y.decodeUpdate(Buffer.from(replacement.update, "base64")).structs[0].id.client
  occupied.getText("text").insert(0, "x")
  const update = Buffer.from(Y.encodeStateAsUpdate(occupied)).toString("base64")
  occupied.destroy()
  const next = source.append(log, writer, { update })
  if (!next) throw new Error("Rejected Yjs update")
  const before = source.view
  expect(source.append(next, writer, change)).toBeUndefined()
  expect(source.view).toEqual(before)
})
