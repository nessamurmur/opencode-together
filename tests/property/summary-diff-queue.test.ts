import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { join, type Seat } from "../../src/presence.ts"
import type { TextDiff } from "../../src/rpc.ts"
import { SharedText, type TextChange, type TextUpdate } from "../../src/shared-text.ts"
import { createDraft } from "../../src/tui/summary-diff.ts"

function server() {
  const doc = new SharedText()
  let log: TextUpdate[] = []
  return {
    read: () => ({ draftID: "draft", editors: [], ...doc.view }),
    apply(writer: Seat, change: TextChange) {
      const next = doc.append(log, writer, change)
      if (!next) throw new Error("Rejected range")
      log = next
    },
  }
}

test("a queued local range and two remote ranges converge in every delivery order", () =>
  hegel.testAsync(async (tc) => {
    const unit = gs.sampledFrom(["a", "aa", "日", "🦊", "e\u0301"])
    const words = tc.draw(gs.arrays(unit, { minSize: 1, maxSize: 6 }), "words")
    const base = `${words.join("")}.`
    const gaps = [0]
    for (const word of words) gaps.push(gaps[gaps.length - 1] + word.length)
    const edit = (insert: gs.PrintableGenerator<string>) =>
      gs.composite<TextDiff>((tc) => {
        const start = tc.draw(gs.sampledFrom(gaps))
        const end = tc.draw(gs.sampledFrom(gaps.filter((gap) => gap >= start)))
        return { start, remove: end - start, insert: tc.draw(insert) }
      })
    const local = tc.draw(edit(gs.just("L")), "local")
    const remote = edit(gs.sampledFrom(["+", "", "🦊"]))
    const { start, remove } = local
    const queued = `${base.slice(0, start)}${local.insert}${base.slice(start + remove)}!`
    const [ada, bo, cy] = ["Ada", "Bo", "Cy"].map((memberID) => {
      const seat = join(new Map(), "room", memberID, 0)
      return { ...seat, member: { ...seat.member, memberID } }
    })
    const a = { writer: bo, diff: tc.draw(remote, "Bo") }
    const b = { writer: cy, diff: tc.draw(remote, "Cy") }
    const seed = { version: "", diff: { start: 0, remove: 0, insert: base } }
    const direct = server()
    direct.apply(ada, seed)
    const initial = direct.read()
    const { version } = initial
    direct.apply(ada, { version, diff: { start: base.length, remove: 0, insert: "!" } })
    direct.apply(ada, { version, diff: local })
    for (const { writer, diff } of [a, b]) direct.apply(writer, { version, diff })

    for (const order of [
      [a, b],
      [b, a],
    ]) {
      for (let ahead = 0; ahead <= order.length; ahead++) {
        const room = server()
        room.apply(ada, seed)
        const reply = Promise.withResolvers<void>()
        const beforeReply = [order.slice(0, ahead), order.slice(ahead)]
        let visible = ""
        const unexpected = (): never => {
          throw new Error("Unexpected RPC")
        }
        const draft = createDraft(
          {
            open: unexpected,
            send: unexpected,
            snapshot: async () => ({ room: "room", messages: [], members: [], summary: room.read() }),
            update: async (_, change) => {
              room.apply(ada, change)
              await reply.promise
              for (const { writer, diff } of beforeReply.shift() ?? []) room.apply(writer, { version, diff })
              return room.read()
            },
          },
          initial,
          ({ text }) => {
            visible = text
          },
          (error) => {
            throw error
          },
          () => ada.member.memberID,
        )
        draft.change(`${base}!`)
        draft.change(queued)
        reply.resolve()
        await draft.stop()
        expect(room.read().text).toBe(direct.read().text)
        expect(visible).toBe(direct.read().text)
      }
    }
  }))

async function replaceQueued(replacement: string) {
  const room = server()
  const ada = join(new Map(), "room", "Ada", 0)
  const writer = { ...ada, member: { ...ada.member, memberID: "Ada" } }
  room.apply(writer, { version: "", diff: { start: 0, remove: 0, insert: "abcd" } })
  const unexpected = (): never => {
    throw new Error("Unexpected RPC")
  }
  const errors: unknown[] = []
  const draft = createDraft(
    {
      open: unexpected,
      send: unexpected,
      snapshot: unexpected,
      update: async (_, change) => {
        if (change.diff && change.diff.insert.length > 65_536) throw { type: "rpc.invalid_input" }
        room.apply(writer, change)
        return room.read()
      },
    },
    room.read(),
    () => {},
    (error) => errors.push(error),
    () => writer.member.memberID,
  )
  draft.change("abxcd")
  draft.change(replacement)
  await draft.stop()
  return { saved: room.read().text, errors }
}

test("a queued replacement stays before its local neighbor", async () => {
  expect(await replaceQueued("yxcd")).toEqual({ saved: "yxcd", errors: [] })
})

test("a rejected replacement leaves all selected runs intact", async () => {
  expect(await replaceQueued("x".repeat(65_537))).toEqual({ saved: "abxcd", errors: [{ type: "rpc.invalid_input" }] })
})
