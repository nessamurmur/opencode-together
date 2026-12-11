import { expect, test } from "bun:test"
import { parseText } from "../src/chat.ts"

test("chat text is trimmed, keeps new lines and tabs, and loses other control characters", () => {
  expect(parseText("  hi\u0000 there\u001b\n\tnext line  ")).toBe("hi there\n\tnext line")
})

test("empty text and text over 2,000 characters are refused", () => {
  expect(parseText("")).toBeUndefined()
  expect(parseText(" \n\t\u0007 ")).toBeUndefined()
  expect(parseText("🦊".repeat(2_000))).toBe("🦊".repeat(2_000))
  expect(parseText("🦊".repeat(2_001))).toBeUndefined()
})
