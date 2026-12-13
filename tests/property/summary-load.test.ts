import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Seat } from "../../src/presence.ts"
import type { DraftChange, SummaryAck } from "../../src/rpc.ts"
import { fingerprint, SharedText, type TextUpdate } from "../../src/shared-text.ts"
import { normalize, type State } from "../../src/summary-draft.ts"
import { freshRoom, startRoom } from "./support/room.ts"

const edit = (version: string, seq: number, insert = "x") => ({ version, seq, diff: { start: 0, remove: 0, insert } })

function requestHash(seat: Seat, change: DraftChange) {
  const hash = fingerprint(seat, change)
  if (!hash) throw new Error("Missing fingerprint")
  return hash
}

function reply(seat: Seat, change: DraftChange & { seq: number }, logLength: number) {
  const hash = requestHash(seat, change)
  return { memberID: seat.member.memberID, seq: change.seq, hash, editors: [], logLength, committedVersion: logLength }
}

async function draft(length: number, firstSeq = 0) {
  const room = freshRoom()
  const server = await startRoom(0, async () => {})
  const { memberID, secret } = await server.join(room, "Ada")
  const other = await server.join(room, "Bo")
  const seats = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")).get(room)
  const seat: Seat = seats.get(memberID)
  const live = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")).live
  const draftID = "draft"
  const key = `summary/${room}/`
  const doc = new SharedText()
  let log: TextUpdate[] = []
  const versions = [""]
  for (let i = 0; i < length; i++) {
    const next = doc.append(log, seat, edit(versions[i], i + firstSeq))
    if (!next) throw new Error("Rejected edit")
    log = next
    versions.push(doc.view.version)
  }
  const credentials = { memberID, room, secret, draftID }
  return {
    seat,
    memberID,
    other: other.memberID,
    versions,
    log,
    async seed(fields: object) {
      live.delete(seats)
      await server.storage.set(key, { draftID, log, ...fields })
    },
    snapshot: async () => (await server.snapshot(room)).summary,
    saved: () => server.storage.get(key) as Promise<State>,
    loaded: (): State => live.get(seats).stored,
    update: (change: DraftChange) => server.call("update", { ...credentials, ...change }) as Promise<SummaryAck>,
    send: () => server.call("send", credentials),
    async [Symbol.asyncDispose]() {
      await server.leave(credentials)
      await server.leave({ room, memberID: other.memberID, secret: other.secret })
      await server.stop()
    },
  }
}

function operations({ log, versions, seat }: Awaited<ReturnType<typeof draft>>) {
  return log.map((entry, i) => ({
    ...entry,
    op: { writer: seat.member, previousVersion: versions[i], version: entry.version, ranges: [edit("", i).diff] },
  }))
}

test("a legacy hash cannot disguise a duplicate that shifts the second retry", async () => {
  await using d = await draft(65, 1)
  const change = edit(d.versions[1], 2)
  const version = requestHash(d.seat, { version: "", diff: change.diff })
  await d.seed({ log: [{ ...d.log[0], version }, ...d.log], recent: [reply(d.seat, change, 2)] })
  expect(await d.update(change)).toMatchObject({ type: "request_expired" })
  expect(await d.snapshot()).toMatchObject({ text: "x".repeat(65), version: d.versions[65] })
})

test("320 committed operations all expire before every first save", async () => {
  await using d = await draft(320)
  const log = operations(d)
  const version = d.versions[320]
  const count = (state: State) => state.log.filter((entry) => "op" in entry).length
  for (const action of ["edit", "legacy", "no-op", "miss", "send"]) {
    await d.seed({ log: structuredClone(log) })
    await d.snapshot()
    expect(count(d.loaded())).toBe(0)
    expect(d.loaded()).toMatchObject({ snapshotAt: 320, horizon: 320, recent: [] })
    if (action === "send") await d.send()
    else if (action === "legacy") await d.update({ version, diff: edit("", 0).diff })
    else if (action === "miss") await d.update({ ...edit(version, 320), expectedVersion: "" })
    else await d.update(edit(version, 320, action === "no-op" ? "" : "x"))
    const saved = await d.saved()
    const length = action === "edit" || action === "legacy" ? 321 : 320
    expect(saved.log).toHaveLength(length)
    expect((await d.snapshot())?.text).toBe("x".repeat(length))
    expect(count(saved)).toBe(0)
  }
})

test("a future snapshot boundary expires replies and requires the current base", async () => {
  await using d = await draft(3, 1)
  const change = edit("", 1)
  await d.seed({ snapshotAt: 4, recent: [reply(d.seat, change, 1)] })
  const retry = await d.update(change)
  const stale = await d.update(edit(d.versions[1], 4))
  expect([retry, stale]).toMatchObject([{ type: "request_expired" }, { type: "stale_base" }])
  expect(await d.update(edit(d.versions[3], 4))).toMatchObject({ text: "xxxx", committedVersion: 4 })
})

test("the first sequenced edit rejects base zero both live and after reload", async () => {
  await using d = await draft(0)
  await d.seed({})
  await d.update(edit("", 1))
  const saved = await d.saved()
  const live = await d.update(edit("", 2))
  await d.seed(saved)
  const reloaded = await d.update(edit("", 2))
  expect([live, reloaded]).toMatchObject([{ type: "stale_base" }, { type: "stale_base" }])
  expect(saved.horizon).toBe(1)
})

test("65 persisted replies expire seq 1 and reject base 2 before the first save", async () => {
  await using d = await draft(66)
  const recent = d.versions.slice(1, -1).map((version, i) => reply(d.seat, edit(version, i + 1), i + 2))
  await d.seed({ recent, highest: { [d.memberID]: 65 }, horizon: 0 })
  const retry = await d.update(edit(d.versions[1], 1))
  const stale = await d.update(edit(d.versions[2], 66))
  expect([retry, stale]).toMatchObject([{ type: "request_expired" }, { type: "stale_base" }])
  expect(await d.update(edit(d.versions[2], 2))).toMatchObject({ replayed: true, text: "xxx" })
  expect(await d.update(edit(d.versions[3], 66))).toMatchObject({ committedVersion: 67 })
})

for (const damage of ["missing entry", "wrong predecessor"]) {
  test(`a ${damage} forces a snapshot instead of replaying an untrusted prefix`, async () => {
    await using d = await draft(3)
    const change = edit(d.versions[2], 2)
    if (damage === "missing entry") d.log.splice(1, 1)
    else d.log[1].version = d.versions[1]
    await d.seed({ recent: [reply(d.seat, change, 3)], highest: { [d.memberID]: 2 } })
    expect(await d.update(change)).toMatchObject({ type: "request_expired" })
    expect(await d.update(edit("", 3))).toMatchObject({ type: "stale_base" })
    const snapshot = new SharedText(d.log).view
    expect(await d.snapshot()).toMatchObject(snapshot)
    const fresh = edit(snapshot.version, 3)
    const ack = await d.update(fresh)
    expect(ack.text).toBe(`x${snapshot.text}`)
    await d.seed(await d.saved())
    expect(await d.update(fresh)).toEqual({ ...ack, replayed: true })
  })
}

test("a duplicate at or before the oldest editable base cannot shift a retry to an earlier snapshot", async () => {
  for (const [length, duplicateAt, position] of [
    [65, 1, 2],
    [67, 2, 4],
  ]) {
    await using d = await draft(length)
    const change = edit(d.versions[position - 1], position - 1)
    d.log.splice(duplicateAt, 0, d.log[0])
    await d.seed({ recent: [reply(d.seat, change, position)], highest: { [d.memberID]: change.seq } })
    expect(await d.update(change)).toMatchObject({ type: "request_expired" })
    expect(await d.snapshot()).toMatchObject({ version: d.versions[length], text: "x".repeat(length) })
    expect(d.loaded().horizon).toBe(length + 1)
  }
})

for (const first of ["no-op", "missed condition", "Send"]) {
  test(`${first} as the first save applies the reply and history limits together`, async () => {
    await using d = await draft(65)
    await d.seed({})
    if (first === "Send") await d.send()
    else if (first === "no-op") await d.update(edit(d.versions[65], 65, ""))
    else await d.update({ ...edit(d.versions[65], 65), expectedVersion: "" })
    expect(await d.saved()).toMatchObject({ horizon: first === "Send" ? 1 : 65, log: d.log })
    expect(await d.snapshot()).toMatchObject({ version: d.versions[65], text: "x".repeat(65) })
  })
}

const size = gs.oneOf(gs.integers({ minValue: 0, maxValue: 96 }), gs.integers({ minValue: 65, maxValue: 96 }))

// Apply the ranges a catch-up reader gets, independently of the Yjs snapshot.
function catchUp(log: TextUpdate[]) {
  const start = log.findLastIndex((entry) => !entry.op) + 1
  let { text, version } = new SharedText(log.slice(0, start)).view
  for (const { op } of log.slice(start)) {
    if (!op) throw new Error("Missing operation")
    expect(op.previousVersion).toBe(version)
    for (const { start, remove, insert } of op.ranges.toReversed()) {
      text = text.slice(0, start) + insert + text.slice(start + remove)
    }
    version = op.version
  }
  return { text, version }
}

test(
  "loading arbitrary valid history keeps the operations, newest replies and seat counters",
  () =>
    hegel.testAsync(async (tc) => {
      const length = tc.draw(size, "edits")
      await using d = await draft(length)
      const { seat, memberID, versions } = d
      const ops = operations(d)
      if (length > 64) {
        const dropped = normalize({ draftID: "draft", log: ops })
        expect(dropped).toMatchObject({ snapshotAt: length, horizon: length, log: d.log, recent: [] })
        const valid = normalize({ draftID: "draft", log: [...d.log.slice(0, -64), ...ops.slice(-64)] })
        expect(valid.horizon).toBe(length - 64)
        expect(valid.log.slice(-64)).toEqual(ops.slice(-64))

        const i = tc.draw(gs.integers({ minValue: 0, maxValue: length - 65 }), "legacy")
        const version = requestHash(seat, { version: versions[i], diff: edit("", i).diff })
        const shifted = d.log.toSpliced(i, 0, { ...d.log[i], version })
        const retry = edit(versions[i + 1], i + 2)
        await d.seed({ log: shifted, recent: [reply(seat, retry, i + 2)] })
        expect(await d.update(retry)).toMatchObject({ type: "request_expired" })
      }
      const count = tc.draw(size, "replies")
      const high = tc.draw(size, "counter")
      const snapshotAt = tc.draw(gs.integers({ minValue: 0, maxValue: length }), "snapshot")
      const start = tc.draw(gs.integers({ minValue: Math.max(snapshotAt, length - 64), maxValue: length }), "start")
      const log = [...d.log.slice(0, start), ...ops.slice(start)]
      const idle = (position: number, seq: number) => ({
        ...edit(versions[position], seq, ""),
        expectedVersion: seq % 2 ? undefined : "miss",
      })
      const recent = Array.from({ length: count }, (_, i) => {
        const position = snapshotAt + Math.ceil(((i + 1) * (length - snapshotAt)) / count)
        const row = reply(seat, idle(position, i + 1), position)
        return { ...row, committedVersion: i % 2 ? null : position }
      })
      const highest = { [memberID]: high, [d.other]: high + 1 }
      const input = { draftID: "draft", recent, highest, horizon: tc.draw(size, "horizon"), log, snapshotAt }
      const before = structuredClone(input)
      await d.seed(input)
      const current = { version: versions[length], text: "x".repeat(length) }
      expect(await d.snapshot()).toMatchObject(current)
      const state = d.loaded()
      const window = recent.slice(-64)
      const horizon = Math.max(snapshotAt, length - 64, window[0]?.logLength ?? 0)
      const counters = { ...highest, [memberID]: Math.max(high, count) }
      expect(state).toEqual({ ...before, recent: window, highest: counters, horizon })
      expect(input).toEqual(before)
      expect(normalize(state)).toEqual(state)
      expect(catchUp(state.log)).toEqual(current)
      const oldest = window[0]
      if (oldest) {
        const retry = idle(oldest.logLength, oldest.seq)
        expect(await d.update(retry)).toMatchObject({ replayed: true, text: "x".repeat(oldest.logLength) })
      }
      const seq = counters[memberID] + 1
      if (horizon) expect(await d.update(edit(versions[horizon - 1], seq))).toMatchObject({ type: "stale_base" })
      const fresh = edit(current.version, seq, "!")
      const ack = await d.update(fresh)
      expect(ack).toMatchObject({ text: `!${current.text}`, committedVersion: length + 1, replayed: false })
      const saved = await d.saved()
      const next = [...window.map((row) => row.logLength), length + 1].slice(-64)
      expect(saved.recent.map((row) => row.logLength)).toEqual(next)
      expect(saved.horizon).toBe(Math.max(snapshotAt, length + 1 - 64, next[0]))
      expect(saved.log.some((entry) => entry.op)).toBeFalse()
      await d.seed(saved)
      expect(await d.update(fresh)).toEqual({ ...ack, replayed: true })
      expect(d.loaded()).toEqual(saved)
    }),
  30_000,
)

test(
  "loading arbitrary corrupt history drops every operation and reply at the snapshot",
  () =>
    hegel.testAsync(async (tc) => {
      const length = tc.draw(gs.integers({ minValue: 2, maxValue: 64 }), "edits")
      const i = tc.draw(gs.integers({ minValue: 1, maxValue: length - 1 }), "position")
      const high = tc.draw(size, "counter")
      await using d = await draft(length)
      const { seat, memberID, versions } = d
      const ops = operations(d)
      const { op } = ops[i]
      const change = edit(versions[length], 1, "")
      const row = reply(seat, change, length)
      const highest = { [memberID]: high, [d.other]: high + 1 }

      function check(log: TextUpdate[], snapshotAt = 0, recent: State["recent"] = [row]) {
        const input = { draftID: "draft", log, snapshotAt, highest, recent }
        const before = structuredClone(input)
        const state = normalize(input)
        const data = before.log.map(({ op: _, ...entry }) => entry)
        const current = new SharedText(data).view
        expect(catchUp(state.log)).toEqual({ text: current.text, version: current.version })
        expect(state).toEqual({
          draftID: "draft",
          log: data,
          snapshotAt: data.length,
          snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          horizon: data.length,
          recent: [],
          highest: { ...highest, [memberID]: Math.max(high, 1) },
        })
        expect(input).toEqual(before)
        expect(normalize(state)).toEqual(state)
        return state
      }

      const altered = (fields: Partial<typeof op>) => ops.with(i, { ...ops[i], op: { ...op, ...fields } })
      check(altered({ ranges: [{ start: 0, remove: 0, insert: "WRONG" }] }))
      // Slicing past the end still produces the expected string of x's.
      check(altered({ ranges: [{ start: i + 1, remove: 0, insert: "x" }] }))
      check(altered({ ranges: [{ start: 0, remove: 1, insert: "x" }] }))
      check(altered({ ranges: [] }))
      check(altered({ previousVersion: versions[i - 1] }))
      check(altered({ version: versions[i] }))
      const gap: TextUpdate[] = [...ops]
      gap[i] = d.log[i]
      check(gap)
      check(ops, tc.draw(gs.sampledFrom([length + 1, -1, 0.5, i]), "boundary"))
      check(d.log.with(i, { ...d.log[i], version: versions[i - 1] }))
      check(d.log.toSpliced(i - 1, 2, d.log[i], d.log[i - 1]))
      check(d.log.toSpliced(i - 1, 1), 0, [reply(seat, change, length - 1)])
      check(d.log, 0, [row, row])
      check(d.log, 0, [{ ...row, logLength: length + 1 }])
      check(d.log, 0, [{ ...row, committedVersion: length - 1 }])

      const duplicate = d.log.toSpliced(i, 0, d.log[i - 1])
      check(duplicate)
      check(duplicate, i + 1)
      const tail = [...d.log, d.log[length - 1]]
      await d.seed(check(tail))
      const legacy = await d.update({ version: versions[length], diff: edit("", 0, "!").diff })
      expect(legacy.text).toBe(`!${"x".repeat(length)}`)
      const afterLegacy = await d.saved()
      await d.seed(afterLegacy)
      const boundary = await d.update({
        ...edit(versions[length], Math.max(high, 1) + 1),
        diff: { start: length, remove: 0, insert: "?" },
      })
      expect(boundary.text).toBe(`${legacy.text}?`)
      expect(normalize({ ...afterLegacy, log: [...ops, ...afterLegacy.log.slice(length)] })).toMatchObject({
        log: afterLegacy.log,
        snapshotAt: afterLegacy.log.length,
        recent: [],
      })
      const version = requestHash(seat, { version: versions[i - 1], diff: change.diff })
      check(duplicate.with(i - 1, { ...duplicate[i - 1], version }))

      await d.seed({ log: duplicate, snapshotAt: i + 1, highest, recent: [row] })
      expect(await d.update(change)).toMatchObject({ type: "request_expired" })
      const seq = Math.max(high, 1) + 1
      expect(await d.update(edit(versions[i], seq))).toMatchObject({ type: "stale_base" })
      const fresh = edit(versions[length], seq, "!")
      const ack = await d.update(fresh)
      expect(ack).toMatchObject({ text: `!${"x".repeat(length)}`, committedVersion: length + 2, replayed: false })
      const saved = await d.saved()
      await d.seed(saved)
      expect(await d.update(fresh)).toEqual({ ...ack, replayed: true })
      expect(d.loaded()).toEqual(saved)
      // A second shift inside an already discarded log must invalidate the fresh reply.
      await d.seed({ ...saved, log: saved.log.toSpliced(i, 0, saved.log[i]) })
      expect(await d.update(fresh)).toMatchObject({ type: "request_expired" })
    }),
  30_000,
)

test("a corrupted version label cannot impersonate a new legacy request", async () => {
  await using d = await draft(1)
  const change = { version: d.versions[1], diff: edit("", 0, "!").diff }
  const version = requestHash(d.seat, change)
  await d.seed({ log: [{ ...d.log[0], version }] })
  expect(await d.update(change)).toMatchObject({ text: "!x" })
  await d.seed(await d.saved())
  expect(await d.update(change)).toMatchObject({ text: "!x" })
})

test("a seat with a high sequence number cannot displace another seat's newer reply on the same version", async () => {
  await using d = await draft(0)
  const first = reply(d.seat, edit("", 1_000, ""), 0)
  const others = Array.from({ length: 64 }, (_, i) => ({ ...first, memberID: d.other, seq: i + 1 }))
  await d.seed({ recent: [first, ...others] })
  expect(await d.update(edit("", 1_000, ""))).toMatchObject({ type: "request_expired" })
  expect(d.loaded().recent).toEqual(others)
  expect(d.loaded().highest).toEqual({ [d.memberID]: 1_000, [d.other]: 64 })
})
