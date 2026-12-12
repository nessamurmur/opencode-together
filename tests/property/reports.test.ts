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
