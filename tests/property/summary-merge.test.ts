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

// Read the base once. Skip deleted characters and emit replacements at the end of their ranges.
// Writers at the same gap may tie in any order, but all replicas must choose the same one.
function render(base: string, edits: TextDiff[]) {
  let result = ""
  for (let i = 0; i <= base.length; i++) {
    for (const edit of edits) if (edit.start + edit.remove === i) result += edit.insert
    if (i < base.length && !edits.some(({ start, remove }) => start <= i && i < start + remove)) result += base[i]
  }
  return result
}

function merge(base: string, edits: TextDiff[]) {
  const room = new Map()
  const writer = join(room, "room", "Author", 0)
  const source = new SharedText()
  const initial = source.append([], writer, { version: "", diff: { start: 0, remove: 0, insert: base } })
  if (!initial) throw new Error("Rejected base")
  const { version } = source.view
  const changes = edits.map((diff, i) => ({ seat: join(room, "room", String(i), 0), diff }))
  const deliveries = orders(changes)
  const replica = new Y.Doc()
  let agreed: string | undefined
  try {
    for (const order of deliveries) {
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
    const expected = orders(edits).map((order) => render(base, order))
    expect(expected).toContain(merge(base, edits))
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
        { start: base.length - 1, remove: 0, insert: ", too" },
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
      { start: 4 + phrase.length, remove: suffix.length, insert: " tomorrow. Meet in the hall." },
      { start: 4, remove: phrase.length, insert: "cat" },
    ]),
  ).toBe("Check cat tomorrow. Meet in the hall.")
})
