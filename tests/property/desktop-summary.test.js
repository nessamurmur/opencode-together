import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { rangeQueue } from "../../src/desktop/summary.js"
import { join } from "../../src/presence.ts"
import { SharedText } from "../../src/shared-text.ts"

function orders(items) {
  if (!items.length) return [[]]
  return items.flatMap((item, i) => orders(items.toSpliced(i, 1)).map((rest) => [item, ...rest]))
}

const word = gs.arrays(gs.sampledFrom(["a", "日", "🦊", "e\u0301"]), { minSize: 1, maxSize: 5 })

test.each(["trim and replace", "replace before a suffix", "retype"])(
  "queued Desktop edits converge in every delivery order: %s",
  (action) =>
    hegel.testAsync(async (tc) => {
      const left = tc.draw(word, "left").join("")
      const middle = tc.draw(word, "middle").join("")
      const right = tc.draw(word, "right").join("")
      const insert = tc.draw(word, "insert").join("")
      const boundary = left.length + middle.length
      const trim = action === "trim and replace"
      const retype = action === "retype"
      const base = left + middle + right + (trim ? "." : "")
      const changes = retype
        ? [
            { start: boundary, remove: 0, insert },
            { start: left.length, remove: middle.length + insert.length, insert: "" },
            { start: left.length, remove: 0, insert },
          ]
        : [
            trim ? { start: base.length - 1, remove: 1, insert: "" } : { start: base.length, remove: 0, insert: "." },
            { start: left.length, remove: middle.length + right.length, insert },
          ]
      const marker = { start: retype ? base.length : boundary, remove: 0, insert: "!" }
      const prefix = { start: 0, remove: 0, insert: left }
      const expected = retype ? `${left}${left}${insert}${right}!` : `${left}${left}!${insert}${trim ? "" : "."}`
      const room = new Map()
      const local = join(room, "room", "Ada", 0)
      const remote = join(room, "room", "Bo", 0)
      const source = new SharedText()
      const initial = source.append([], local, { version: "", diff: { start: 0, remove: 0, insert: base } })
      const { version } = source.view
      let agreed
      for (const order of orders([prefix, marker, ...changes.keys()])) {
        if (changes.some((_, i) => i > 0 && order.indexOf(i) < order.indexOf(i - 1))) continue
        const server = new SharedText(initial)
        const edits = rangeQueue(source.view)
        for (const change of changes) edits.change(change)
        let log = initial
        for (const step of order) {
          if (typeof step === "number") {
            log = server.append(log, local, await edits.request(server.view, local.member.memberID))
            edits.accept()
          } else log = server.append(log, remote, { version, diff: step })
        }
        const input = {
          selectionStart: 0,
          selectionEnd: left.length,
          setSelectionRange(start, end) {
            this.selection = [start, end]
          },
        }
        edits.render(input, server.view)
        expect(input.value).toBe(expected)
        expect(input.selection).toEqual([left.length, 2 * left.length])
        expect(new SharedText(log).view).toEqual(server.view)
        // Only independent edits use identical request IDs in every order.
        if (trim) {
          agreed ??= server.view
          expect(server.view).toEqual(agreed)
        }
      }
    }),
)
