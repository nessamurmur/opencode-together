import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { join } from "../../src/presence.ts"
import { fingerprint, SharedText, type TextUpdate } from "../../src/shared-text.ts"
import { type RoomRecord, summaryStorage } from "../../src/summary-storage.ts"
import { freshRoom, startRoom } from "./support/room.ts"
import { records } from "./support/summary-records.ts"

const save = gs.record({
  fault: gs.sampledFrom(["saved", "lost ack", "before", "torn", "missing"]),
  insert: gs.sampledFrom(["A", "日", "🦊", "e\u0301"]),
  replace: gs.booleans(),
})

test("slots recover exactly the completed edits and retry state after each restart (seed 73519)", () =>
  new hegel.Hegel(async (tc) => {
    const steps = tc.draw(gs.arrays(save, { minSize: 2, maxSize: 12 }), "saves")
    const room = freshRoom()
    const { storage, stop } = await startRoom(0)
    try {
      const open = () => summaryStorage(storage, room, "home")
      const seat = join(new Map(), room, "Bo", 0)
      const { memberID } = seat.member
      const { create } = records(room)
      const { retry } = await open().initialize("stream")
      await open().append([create], retry)
      const { set } = storage
      let log: TextUpdate[] = []
      let text = ""
      let expected = retry
      for (const [index, { insert, replace, fault }] of steps.entries()) {
        const doc = new SharedText(log)
        const seq = index + 1
        const { version } = doc.view
        const range = { start: replace ? 0 : text.length, remove: replace ? text.length : 0, insert }
        const change = { version, diff: range, seq }
        const updated = doc.append(log, seat, change)
        const delta = updated?.at(-1)
        if (!updated || !delta) throw new Error("Expected a delta")
        const record: RoomRecord = {
          ...create,
          writer: seat.member,
          seat: memberID,
          seq,
          method: "update",
          kind: "edit",
          offset: log.length + 2,
          order: log.length + 1,
          base: version,
          fingerprint: fingerprint(seat, change) ?? null,
          previousVersion: version,
          version: doc.view.version,
          count: updated.length,
          ranges: doc.ops[0].ranges,
          delta,
          result: { committedVersion: updated.length },
        }
        const next = {
          highest: { [memberID]: seq },
          recent: [...expected.recent, { seq, version: record.version }],
          horizon: 0,
        }
        const committed = fault === "saved" || fault === "lost ack"
        const writes: string[] = []
        storage.set = async (key, value) => {
          writes.push(key)
          if (committed) await set(key, JSON.parse(JSON.stringify(value)))
          if (fault === "torn") await set(key, { ...record, checksum: "incomplete" })
          if (fault === "missing") await storage.remove(key)
          if (fault !== "saved") throw new Error(fault)
        }
        const attempt = open().append([record], next)
        if (fault === "saved") await attempt
        else await expect(attempt).rejects.toThrow(fault)
        expect(writes).toEqual([`summary-v2/${room}/${(log.length + 2) % 2}`])
        if (committed) {
          log = updated
          text = replace ? insert : text + insert
          expected = next
        }
        const saved = await open().read()
        expect(saved.generation).toBe(log.length + 1)
        expect(saved.head.log).toEqual(log)
        expect(saved.head.offset).toBe(log.length + 1)
        expect(saved.head.order).toBe(log.length)
        expect(new SharedText(saved.head.log).view.text).toBe(text)
        expect(saved.retry).toEqual(expected)
      }
    } finally {
      await stop()
    }
  })
    .settings({ seed: 73519 })
    .run())

test(
  "slots retain every decision above the exact floor across drafts (seed 23861)",
  () =>
    new hegel.Hegel(async (tc) => {
      const offset = tc.draw(gs.integers({ minValue: 255, maxValue: 270 }), "head")
      const split = tc.draw(gs.integers({ minValue: 14, maxValue: offset - 1 }), "first save")
      const kinds = tc.draw(
        gs.arrays(gs.sampledFrom(["noop", "reject", "condition", "fence"] as const), { minSize: 1, maxSize: 8 }),
      )
      const room = freshRoom()
      const { storage, stop } = await startRoom(0)
      try {
        const { create, first, freeze, attempt, close, next, second, noop } = records(room, "🦊")
        const history = [create, first, freeze, attempt, close, next, second]
        while (history.length < offset) {
          const kind = kinds[history.length % kinds.length]
          const record = noop(history.length + 1)
          history.push({
            ...record,
            kind,
            method: kind === "fence" ? "resolve" : "update",
            result: kind === "noop" ? record.result : kind,
          })
        }
        const store = summaryStorage(storage, room, "home")
        const { retry } = await store.initialize("stream")
        await store.append(history.slice(0, split), retry)
        await store.append(history.slice(split), retry)
        const { head, suffix, checkpoint } = await summaryStorage(storage, room, "home").read()
        const floor = Math.max(0, offset - 256)
        const last = history[floor - 1]
        expect(checkpoint.offset).toBe(floor)
        expect(checkpoint.order).toBe(history.slice(0, floor).filter((r) => r.kind === "edit").length)
        expect(checkpoint.draftID).toBe(last?.draftID ?? null)
        expect(checkpoint.version).toBe(last?.version ?? null)
        const edits = history.slice(0, floor).filter((r) => r.draftID === last?.draftID)
        expect(checkpoint.log).toEqual(edits.flatMap((r) => r.delta ?? []))
        expect(suffix).toEqual(history.slice(floor))
        expect(head).toMatchObject({ offset, order: 2, draftID: "D2", count: 1, log: [second.delta], send: null })
      } finally {
        await stop()
      }
    })
      .settings({ seed: 23861 })
      .run(),
  15000,
)
