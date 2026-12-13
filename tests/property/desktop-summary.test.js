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

test("queued Desktop edits converge with remote edits in every delivery order", () =>
  hegel.testAsync(async (tc) => {
    const left = tc.draw(word, "left").join("")
    const middle = tc.draw(word, "middle").join("")
    const right = tc.draw(word, "right").join("")
    const insert = tc.draw(word, "insert").join("")
    const boundary = left.length + middle.length
    const base = `${left}${middle}${right}.`
    const room = new Map()
    const local = join(room, "room", "Ada", 0)
    const remote = join(room, "room", "Bo", 0)
    const source = new SharedText()
    const initial = source.append([], local, { version: "", diff: { start: 0, remove: 0, insert: base } })
    const { version } = source.view
    let agreed
    for (const order of orders(["prefix", "inside", "trim", "replace"])) {
      if (order.indexOf("trim") > order.indexOf("replace")) continue
      const server = new SharedText(initial)
      const edits = rangeQueue(source.view)
      edits.change({ start: base.length - 1, remove: 1, insert: "" })
      edits.change({ start: left.length, remove: middle.length + right.length, insert })
      let log = initial
      for (const action of order) {
        if (action === "trim" || action === "replace") {
          log = server.append(log, local, await edits.request(server.view, local.member.memberID))
          edits.queue.shift()
        } else {
          const diff =
            action === "prefix" ? { start: 0, remove: 0, insert: left } : { start: boundary, remove: 0, insert: "!" }
          log = server.append(log, remote, { version, diff })
        }
      }
      const input = {
        selectionStart: 0,
        selectionEnd: left.length,
        setSelectionRange(start, end) {
          this.selection = [start, end]
        },
      }
      edits.render(input, server.view)
      expect(input.value).toBe(`${left}${left}!${insert}`)
      expect(input.selection).toEqual([left.length, 2 * left.length])
      agreed ??= server.view
      expect(new SharedText(log).view).toEqual(agreed)
    }
  }))
