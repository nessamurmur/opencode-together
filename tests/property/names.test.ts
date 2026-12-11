import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { sanitizeName } from "../../src/presence.ts"

const MAX_NAME = 24

// Things that must not survive in a name: controls, terminal escapes, a lone half of an emoji, and spacing.
const specials = gs.sampledFrom([
  "\u0000",
  "\u0007",
  "\n",
  "\t",
  "\r",
  "\u001b",
  "\u001b[31m",
  "\u007f",
  "\u0085",
  "\u009b",
  " ",
  " ",
  "　",
  "‮",
  "⁦",
  "\ud83e",
  "\udd8a",
  "👩‍💻",
  "é",
])
const anything = gs.oneOf(gs.text({ maxSize: 12 }), specials)
const rawName = gs.oneOf(
  gs.none(),
  gs.arrays(anything, { maxSize: 40 }).map((parts) => parts.join("")),
)
const slot = gs.integers({ minValue: 0, maxValue: 50 })

test("a name is trimmed, at most 24 characters, free of control characters and never empty", () =>
  hegel.test((tc) => {
    const raw = tc.draw(rawName, "raw")
    const n = tc.draw(slot, "slot")
    const name = sanitizeName(raw ?? undefined, n)
    expect(name).not.toMatch(/\p{Cc}/u)
    expect(name.isWellFormed()).toBe(true)
    expect([...name].length).toBeLessThanOrEqual(MAX_NAME)
    expect(name).toBe(name.trim())
    expect(name).not.toBe("")
    expect(sanitizeName(name, n)).toBe(name)
  }))

test("a name with nothing to show becomes Guest and its place in the room", () =>
  hegel.test((tc) => {
    const empty = gs.sampledFrom(["", " ", "\n", "\t", "\u0000", "\u001b", "\u001b[31m", "\u0085", " ", "　"])
    const raw = tc.draw(gs.arrays(empty, { maxSize: 30 }), "raw").join("")
    const n = tc.draw(slot, "slot")
    expect(sanitizeName(raw, n)).toBe(`Guest ${n + 1}`)
    expect(sanitizeName(undefined, n)).toBe(`Guest ${n + 1}`)
  }))

test("a plain name keeps its words, is cut at 24 characters, and loses the spaces around it", () =>
  hegel.test((tc) => {
    // Letters and digits only, so the words come back exactly as given.
    const words = tc.draw(
      gs.arrays(gs.text({ minSize: 1, maxSize: 12, categories: ["Lu", "Ll", "Nd"] }), { maxSize: 6 }),
      "words",
    )
    const pad = tc.draw(gs.sampledFrom(["", " ", "  ", "\t", "\n "]), "padding")
    const joined = words.join(" ")
    tc.note(`name ${JSON.stringify(pad + joined + pad)}`)
    const name = sanitizeName(pad + joined + pad, 3)
    const expected = [...joined].slice(0, MAX_NAME).join("").trim()
    expect(name).toBe(expected === "" ? "Guest 4" : expected)
  }))
