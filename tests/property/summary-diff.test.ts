import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { join } from "../../src/presence.ts"
import { SharedText, type TextChange } from "../../src/shared-text.ts"
import { rebaseEdits } from "../../src/summary-input.ts"
import { createDraft, moveCursor } from "../../src/tui/summary-diff.ts"

const unicode = gs.oneOf(gs.text({ codec: "utf-8", maxSize: 32 }), gs.sampledFrom(["🦊", "🦁", "e\u0301", "日", "\n"]))

test("the terminal diff applied to the server's Y.Text reproduces the textarea at any cursor position", () =>
  hegel.test((tc) => {
    const a = tc.draw(unicode, "before")
    const b = tc.draw(unicode, "after")
    const cursor = tc.draw(gs.integers({ minValue: 0, maxValue: [...a].length }), "cursor")
    const offset = [...a].slice(0, cursor).join("").length
    const writer = join(new Map(), "room", "Ada", 0)
    for (const next of [b, a.slice(0, offset) + b + a.slice(offset)]) {
      const doc = new SharedText()
      doc.apply(writer, { version: "", diff: { start: 0, remove: 0, insert: a } })
      const initial = { ...doc.view, draftID: "draft", editors: [] }
      let sent: TextChange | undefined
      const unexpected = (): never => {
        throw new Error("Unexpected RPC")
      }
      const draft = createDraft(
        {
          open: unexpected,
          send: unexpected,
          snapshot: unexpected,
          update: async (_, change) => {
            if (Array.isArray(change.diff)) throw new Error("Expected a single edit")
            sent = { ...change, diff: change.diff }
            return { ...initial, text: next }
          },
        },
        initial,
        () => {},
        unexpected,
      )
      draft.change(next)
      draft.stop()
      if (a !== next) expect(sent?.diff).toBeDefined()
      expect(sent ? doc.apply(writer, sent)?.text : doc.view.text).toBe(next)
      const moved = moveCursor(a, next, offset)
      expect(moved).toBeGreaterThanOrEqual(0)
      expect(moved).toBeLessThanOrEqual(next.length)
      expect(next.slice(0, moved).isWellFormed()).toBeTrue()
    }
  }))

test("a remote prefix survives any amount of local typing while the first edit is in flight", () =>
  hegel.testAsync(async (tc) => {
    const prefix = `>${tc.draw(unicode, "remote")}`
    const pieces = tc.draw(gs.arrays(unicode, { minSize: 1, maxSize: 8 }), "local")
    const initial = { draftID: "draft", text: "", version: "", update: "", editors: [] }
    const writer = join(new Map(), "room", "Ada", 0)
    const doc = new SharedText()
    const unexpected = (): never => {
      throw new Error("Unexpected RPC")
    }
    const draft = createDraft(
      {
        open: unexpected,
        send: unexpected,
        snapshot: unexpected,
        update: async (_, change) => {
          if (Array.isArray(change.diff)) throw new Error("Expected a single edit")
          const ack = doc.apply(writer, { ...change, diff: change.diff })
          if (!ack) throw new Error("Invalid update")
          if (!change.version)
            doc.apply(writer, { version: doc.view.version, diff: { start: 0, remove: 0, insert: prefix } })
          return { ...initial, ...doc.view }
        },
      },
      initial,
      () => {},
      unexpected,
    )
    let local = "X"
    draft.change(local)
    for (const piece of pieces) {
      local += piece
      draft.change(local)
    }
    await draft.stop()
    expect(doc.view.text).toBe(prefix + local)
  }))

test("separate remote edits keep the cursor inside the unchanged word", () =>
  hegel.test((tc) => {
    const prefix = tc.draw(unicode, "prefix")
    const suffix = tc.draw(unicode, "suffix")
    const word = "calendar"
    const offset = tc.draw(gs.integers({ minValue: 1, maxValue: word.length - 1 }), "offset")
    const before = `(${word})`
    const after = `${prefix}[${word}]${suffix}`
    expect(moveCursor(before, after, offset + 1)).toBe(prefix.length + offset + 1)
  }))

test("a queued replacement keeps every peer insertion and every surviving code point once", () =>
  hegel.test((tc) => {
    const a = tc.draw(unicode, "left")
    const b = tc.draw(unicode, "right")
    const left = `${a}🦊`
    const right = `日${b}`
    const insert = tc.draw(unicode, "peer")
    const base = left + right
    const change = { start: left.length, remove: 0, insert }
    const batches = [
      [{ start: base.length, remove: 0, insert: "." }],
      [{ start: 0, remove: base.length, insert: "cat" }],
    ]
    const { text } = rebaseEdits(base, left + insert + right, batches, [change])
    expect(text).toBe(`${insert}cat.`)
  }))
