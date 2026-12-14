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

const migrationEdit = gs.record({
  insert: gs.sampledFrom(["A", "日", "🦊", "e\u0301"]),
  replace: gs.booleans(),
  sequenced: gs.booleans(),
})

test("migration keeps each prefix, retry hash and first edit across interrupted activation (seed 51629)", () =>
  new hegel.Hegel(async (tc) => {
    const edits = tc.draw(gs.arrays(migrationEdit, { maxSize: 8 }), "edits")
    const legacy = tc.draw(gs.integers({ minValue: 0, maxValue: edits.length }), "old prefix")
    const stopAfter = tc.draw(gs.sampledFrom(["source", "slot", "verify", "recheck", "marker", "readback"]), "stop")
    const room = freshRoom()
    const { storage, stop } = await startRoom(0)
    try {
      const source = `summary/${room}/`
      const seat = join(new Map(), room, "Ada", 0)
      const doc = new SharedText()
      let log: TextUpdate[] = []
      for (const [i, { insert, replace, sequenced }] of edits.entries()) {
        const { text, version } = doc.view
        const diff = { start: replace ? 0 : text.length, remove: replace ? text.length : 0, insert }
        const next = doc.append(log, seat, { version, diff, ...(i >= legacy && sequenced && { seq: i }) })
        if (!next) throw new Error("Expected a delta")
        log = next
      }
      const old = log.map((entry, i) =>
        i < legacy && entry.request ? { version: entry.request, update: entry.update } : entry,
      )
      await storage.set(source, { draftID: "draft", log: old })
      const { get, set } = storage
      let writes = 0
      let interrupted = false
      function interrupt(step: string) {
        if (step !== stopAfter || interrupted) return
        interrupted = true
        throw new Error("interrupted")
      }
      storage.get = async (key) => {
        const value = await get(key)
        if (key === source) interrupt(["source", "recheck", "readback"][writes])
        else if (writes === 1 && value) interrupt("verify")
        return value
      }
      storage.set = async (key, value) => {
        await set(key, JSON.parse(JSON.stringify(value)))
        writes++
        interrupt(key === source ? "marker" : "slot")
      }
      const open = () => summaryStorage(storage, room, "home")
      await expect(open().migrate("stream", new Map())).rejects.toThrow("interrupted")
      const prepared = writes > 0
      const saved = await open().migrate("restart", new Map())
      expect(writes).toBe(2)
      expect(saved.streamID).toBe(prepared ? "stream" : "restart")
      expect(saved.generation).toBe(0)
      expect(saved.suffix).toEqual([])
      expect(saved.head).toEqual(saved.checkpoint)
      expect(saved.head).toMatchObject({
        draftID: "draft",
        offset: 0,
        order: 0,
        count: log.length,
        version: doc.view.version,
      })
      expect(saved.head.log).toEqual(log)

      const { version, text } = doc.view
      const diff = { start: text.length, remove: 0, insert: "!" }
      const change = { version, diff }
      const expected = new SharedText(old)
      const next = expected.append(old, seat, change)
      if (!next) throw new Error("Expected a first edit")
      const imported = new SharedText(saved.head.log)
      const delta = imported.append(saved.head.log, seat, change)?.at(-1)
      expect(delta).toEqual(next.at(-1))
      if (!delta) throw new Error("Missing edit")
      const { first } = records(room)
      const record = {
        ...first,
        streamID: saved.streamID,
        draftID: "draft",
        offset: 1,
        writer: seat.member,
        seat: seat.member.memberID,
        fingerprint: delta.request ?? null,
        previousVersion: version,
        base: version,
        version: delta.version,
        count: next.length,
        ranges: [diff],
        delta,
        result: { committedVersion: next.length },
      }
      await open().append([record], saved.retry)
      const restarted = await open().migrate("other", new Map())
      expect(restarted).toEqual(await open().read())
      expect(restarted.head).toMatchObject({ offset: 1, order: 1, version: expected.view.version })
      expect(new SharedText(restarted.head.log).view).toEqual(new SharedText(next).view)
      expect(writes).toBe(3)
    } finally {
      await stop()
    }
  })
    .settings({ seed: 51629 })
    .run())
