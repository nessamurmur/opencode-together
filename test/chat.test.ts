import { expect, test } from "bun:test"
import fc from "fast-check"
import { parseText, retain } from "../src/chat.ts"
import type { ChatMessage, Member } from "../src/rpc.ts"

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_800_000_000_000
const CUTOFF = NOW - 7 * DAY
const from: Member = {
  memberID: "m",
  name: "Ada",
  initial: "A",
  icon: "🦊",
  colour: { dark: "#ffffff", light: "#000000" },
}

const times = fc.array(
  fc.oneof(fc.integer({ min: NOW - 10 * DAY, max: NOW }), fc.constantFrom(CUTOFF - 1, CUTOFF, CUTOFF + 1)),
  { minLength: 400, maxLength: 1_200, size: "max" },
)

test("retention keeps at most 500 messages younger than 7 days, dropping the oldest first", () => {
  fc.assert(
    fc.property(times, (ats) => {
      const messages: ChatMessage[] = ats.map((at, i) => ({ id: `m${i}`, at, from, text: "hi" }))
      const { keep, drop } = retain(messages, NOW)
      const qualifying = messages.filter((message) => message.at > CUTOFF)

      expect(keep.length).toBe(Math.min(500, qualifying.length))
      expect(keep.every((message) => message.at > CUTOFF)).toBe(true)
      expect([...keep, ...drop].map((message) => message.id).sort()).toEqual(
        messages.map((message) => message.id).sort(),
      )

      const droppedQualifying = drop.filter((message) => message.at > CUTOFF)
      const oldestKept = Math.min(...keep.map((message) => message.at))
      expect(droppedQualifying.every((message) => message.at <= oldestKept)).toBe(true)

      for (const list of [keep, drop]) {
        expect(list.map((message) => message.at)).toEqual(list.map((message) => message.at).sort((a, b) => a - b))
      }
    }),
    // Shrinking a 1,200-message counterexample takes minutes; report the first failure as it is.
    { endOnFailure: true },
  )
})

test("chat text is trimmed, keeps new lines and tabs, and loses other control characters", () => {
  expect(parseText("  hi\u0000 there\u001b\n\tnext line  ")).toBe("hi there\n\tnext line")
})

test("empty text and text over 2,000 characters are refused", () => {
  expect(parseText("")).toBeUndefined()
  expect(parseText(" \n\t\u0007 ")).toBeUndefined()
  expect(parseText("🦊".repeat(2_000))).toBe("🦊".repeat(2_000))
  expect(parseText("🦊".repeat(2_001))).toBeUndefined()
})
