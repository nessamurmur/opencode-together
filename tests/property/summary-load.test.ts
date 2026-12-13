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

test("320 committed operations are bounded before and after every first save", async () => {
  await using d = await draft(320)
  const log = operations(d)
  const version = d.versions[320]
  const count = (state: State) => state.log.filter((entry) => "op" in entry).length
  const counts = []
  for (const action of ["edit", "legacy", "no-op", "miss", "send"]) {
    await d.seed({ log: structuredClone(log) })
    await d.snapshot()
    const loaded = count(d.loaded())
    if (action === "send") await d.send()
    else if (action === "legacy") await d.update({ version, diff: edit("", 0).diff })
    else if (action === "miss") await d.update({ ...edit(version, 320), expectedVersion: "" })
    else await d.update(edit(version, 320, action === "no-op" ? "" : "x"))
    const saved = await d.saved()
    const length = action === "edit" || action === "legacy" ? 321 : 320
    expect(saved.log).toHaveLength(length)
    expect((await d.snapshot())?.text).toBe("x".repeat(length))
    counts.push([loaded, count(saved)])
  }
  log[319].op.previousVersion = d.versions[318]
  await d.seed({ log })
  await d.snapshot()
  const loaded = count(d.loaded())
  await d.update(edit(version, 320, ""))
  counts.push([loaded, count(await d.saved())])
  expect(counts).toEqual([
    [64, 0],
    [64, 0],
    [64, 64],
    [64, 64],
    [64, 64],
    [0, 0],
  ])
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
const metadata = gs.integers({ minValue: -2, maxValue: 100 })

test(
  "loading arbitrary persisted drafts bounds history and replies, preserves counters and is idempotent",
  () =>
    hegel.testAsync(async (tc) => {
      const length = tc.draw(size, "edits")
      await using d = await draft(length)
      const { seat, memberID, versions } = d
      const ops = operations(d)
      // A broken history or a newer reply can mask a missing history limit.
      if (length > 64) {
        await d.seed({ log: structuredClone(ops) })
        expect(await d.snapshot()).toMatchObject({ version: versions[length], text: "x".repeat(length) })
        expect(d.loaded().horizon).toBe(length - 64)
        expect(d.loaded().log.filter((entry) => entry.op)).toEqual(ops.slice(-64))

        // The copy before the history window can carry a request hash instead of the version.
        const i = tc.draw(gs.integers({ minValue: 0, maxValue: length - 65 }), "legacy position")
        const version = requestHash(seat, { version: versions[i], diff: edit("", i).diff })
        const shifted = d.log.toSpliced(i, 0, { ...d.log[i], version })
        const change = edit(versions[i + 1], i + 2)
        await d.seed({ log: shifted, recent: [reply(seat, change, i + 2)] })
        expect(await d.update(change)).toMatchObject({ type: "request_expired" })
      }

      const count = tc.draw(size, "replies")
      const high = tc.draw(size, "counter")
      const horizon = tc.draw(metadata, "horizon")
      const damage =
        length > 1
          ? tc.draw(
              gs.sampledFrom(["none", "gap", "version", "repeat", "shift", "boundary", "predecessor", "future"]),
              "damage",
            )
          : "none"
      const log: TextUpdate[] = damage === "repeat" || damage === "shift" ? d.log : ops
      let snapshotAt = 0
      if (damage !== "none") {
        const minValue = damage === "repeat" ? 0 : Math.max(0, length - 64)
        const i = tc.draw(gs.integers({ minValue, maxValue: length - 2 }), "position")
        if (damage === "gap") log.splice(i, 1)
        if (damage === "version") log[i].version = versions[i + 2]
        if (damage === "shift") log.splice(i, 2, log[i + 1], log[i])
        if (damage === "predecessor") ops[i + 1].op.previousVersion = versions[i]
        if (damage === "future") ops[i].op.version = "future"
        if (damage === "boundary") {
          snapshotAt = tc.draw(gs.sampledFrom([length + 1, -1, 0.5, i + 1]), "snapshotAt")
        }
        if (damage === "repeat") {
          const after = tc.draw(gs.integers({ minValue: i, maxValue: length - 1 }), "duplicate after")
          log.splice(after + 1, 0, log[i])
        }
      }
      const extra = tc.draw(
        gs.arrays(gs.record({ seq: metadata, position: metadata, missed: gs.booleans(), mismatch: gs.booleans() }), {
          maxSize: 12,
        }),
        "extra",
      )
      const recent: State["recent"] = []
      for (let seq = 1; seq <= count; seq++) {
        const position = Math.ceil((seq * length) / count)
        recent.push(reply(seat, edit(versions[position], seq, ""), position))
      }
      if (tc.draw(gs.booleans(), "duplicates")) recent.push(...recent)
      if (tc.draw(gs.booleans(), "reversed")) recent.reverse()
      for (const { seq, position, missed, mismatch } of extra) {
        const change = edit(versions[position] ?? "", seq, "")
        const row = reply(seat, change, position)
        recent.push({ ...row, committedVersion: missed ? null : position + Number(mismatch) })
      }
      const highest = { [memberID]: high, [d.other]: high + 1 }
      const input = { recent, highest, horizon, log, snapshotAt }
      const before = structuredClone(input)
      await d.seed(input)
      const current = new SharedText(log).view
      expect(await d.snapshot()).toMatchObject(current)
      expect(input).toEqual(before)
      const state = d.loaded()
      await d.seed(structuredClone(state))
      expect(await d.snapshot()).toMatchObject(current)
      expect(d.loaded()).toEqual(state)

      const expectedHigh = Math.max(high, count, ...extra.map((row) => row.seq))
      expect(state.highest).toEqual({ [memberID]: expectedHigh, [d.other]: high + 1 })
      const expected: State["recent"] = []
      if (damage === "none") {
        for (const row of recent) {
          if (row.seq < 0 || row.logLength < 0 || row.logLength > length) continue
          if (row.committedVersion !== null && row.committedVersion !== row.logLength) continue
          const index = expected.findIndex((r) => r.seq === row.seq)
          if (index < 0) expected.push(row)
          else if (row.logLength >= expected[index].logLength) expected[index] = row
        }
        expected.sort((a, b) => a.logLength - b.logLength || a.seq - b.seq)
      }
      const window = expected.slice(-64)
      expect(state.recent).toEqual(window)
      const floor = damage === "none" ? Math.max(0, length - 64, window[0]?.logLength ?? 0) : log.length
      expect(state.horizon).toBe(floor)
      expect(state.snapshotAt ?? 0).toBe(damage === "none" ? 0 : log.length)
      expect(state.log.filter((entry) => entry.op)).toEqual(damage === "none" ? ops.slice(-64) : [])
      expect(state.log).toHaveLength(log.length)
      expect(state.log.slice(floor).map((entry) => entry.version)).toEqual(
        damage === "none" ? versions.slice(floor + 1) : [],
      )
      const oldest = window[0]
      if (oldest) {
        const retry = edit(versions[oldest.logLength], oldest.seq, "")
        expect(await d.update(retry)).toMatchObject({ replayed: true, text: "x".repeat(oldest.logLength) })
      }
      const seq = expectedHigh + 1
      if (floor) {
        const old = damage === "none" ? versions[floor - 1] : ""
        expect(await d.update(edit(old, seq))).toMatchObject({ type: "stale_base" })
      }
      const fresh = edit(current.version, seq, "!")
      const ack = await d.update(fresh)
      expect(ack).toMatchObject({ text: `!${current.text}`, committedVersion: log.length + 1, replayed: false })
      const saved = await d.saved()
      expect(saved.recent.length).toBeLessThanOrEqual(64)
      expect(saved.highest).toEqual({ [memberID]: seq, [d.other]: high + 1 })
      const nextPositions = [...window.map((r) => r.logLength), log.length + 1].slice(-64)
      expect(saved.horizon).toBe(Math.max(log.length + 1 - 64, nextPositions[0]))
      expect(saved.log.some((entry) => entry.op)).toBeFalse()
      expect(normalize(saved)).toEqual(saved)
      await d.seed(saved)
      expect(await d.update(fresh)).toEqual({ ...ack, replayed: true })
      expect(d.loaded()).toEqual(saved)
      expect(await d.snapshot()).toMatchObject({ version: ack.version, text: ack.text })
    }),
  30_000,
)

test("a seat with a high sequence number cannot displace another seat's newer reply on the same version", async () => {
  await using d = await draft(0)
  const first = reply(d.seat, edit("", 1_000, ""), 0)
  const others = Array.from({ length: 64 }, (_, i) => ({ ...first, memberID: d.other, seq: i + 1 }))
  await d.seed({ recent: [first, ...others] })
  expect(await d.update(edit("", 1_000, ""))).toMatchObject({ type: "request_expired" })
  expect(d.loaded().recent).toEqual(others)
  expect(d.loaded().highest).toEqual({ [d.memberID]: 1_000, [d.other]: 64 })
})
