import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { parseReport } from "../../src/bots/reports.ts"

test("a report needs a single-line title and a body, and preserves each line", () =>
  hegel.test((tc) => {
    const word = gs.sampledFrom(["", " ", "a", "  🦊", "café", "x\ny", "a\0b"])
    const title = tc.draw(word, "title")
    const lines = tc.draw(gs.arrays(word, { maxSize: 5 }), "lines")
    const body = lines.join(tc.draw(gs.sampledFrom(["\n", "\r\n", "\r"]), "newline"))
    const report = parseReport({ title, body })
    if (!title.trim() || !body.trim() || title.includes("\n") || (title + body).includes("\0")) {
      expect(report).toBeUndefined()
    } else {
      expect(report).toEqual({ title: title.trim(), body: lines.join("\n").trim() })
    }
  }))

test("report titles and bodies reject bidi controls", () => {
  for (const control of "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069") {
    const text = `abc${control}exe.txt`
    expect(parseReport({ title: text, body: "Details" })).toBeUndefined()
    expect(parseReport({ title: "Files", body: text })).toBeUndefined()
  }
})

test("reports reject Unicode line and paragraph separators even at the edges", () => {
  for (const text of ["Files\u2028", "A\u2028B", "A\u2029B"]) {
    expect(parseReport({ title: text, body: "Details" })).toBeUndefined()
    expect(parseReport({ title: "Files", body: text })).toBeUndefined()
  }
})

test("reports preserve ordinary markup and multilingual text literally", () => {
  const report = { title: "<b>ملفات</b>", body: "**שלום**\n<script>alert(1)</script>" }
  expect(parseReport(report)).toEqual(report)
})

test("report titles allow at most 160 code points", () => {
  const title = "🦊".repeat(160)
  const body = "Details"
  expect(parseReport({ title, body })).toEqual({ title, body })
  expect(parseReport({ title: `${title}x`, body })).toBeUndefined()
})

test("report previews allow at most 1,800 code points, with longer lines below", () => {
  const title = "Files"
  const preview = "🦊".repeat(1_800)
  const body = `${preview}\n${"x".repeat(2_001)}`
  expect(parseReport({ title, body })).toEqual({ title, body })
  expect(parseReport({ title, body: `${preview}x` })).toBeUndefined()
})
