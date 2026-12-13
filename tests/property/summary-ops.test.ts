import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Summary, SummaryAck, SummaryCatchUp, SummaryEvent, SummaryOp, TextDiff } from "../../src/rpc.ts"
import type { TextUpdate } from "../../src/shared-text.ts"
import { freshRoom, type Seat, startRoom } from "./support/room.ts"

const point = gs.sampledFrom(["a", "🦊", "e\u0301", "\u0301", "日", "🦊🦊"])
const insert = (text: string, start = 0) => ({ start, remove: 0, insert: text })

async function session(count: number) {
  const server = await startRoom(0, async () => {})
  const room = freshRoom()
  const seats: Seat[] = []
  for (let i = 0; i < count; i++) {
    const { memberID, secret } = await server.join(room, String(i))
    seats.push({ room, memberID, secret })
  }
  const initial = (await server.call("open", seats[0])) as Summary
  const { draftID } = initial
  return {
    ...server,
    seats,
    initial,
    events: () => server.events.filter((e) => e.name === "summary").map((e) => e.data as SummaryEvent),
    write: (i: number, change: object) =>
      server.call("update", { ...seats[i], draftID, ...change }) as Promise<SummaryAck>,
    since: (version: string) => server.call("catchUp", { ...seats[0], draftID, version }) as Promise<SummaryCatchUp>,
    async [Symbol.asyncDispose]() {
      for (const seat of seats) await server.leave(seat)
      await server.stop()
    },
  }
}

function apply(before: Pick<Summary, "version" | "text">, op: SummaryOp) {
  expect(op.previousVersion).toBe(before.version)
  expect(op.version).not.toBe(before.version)
  let end = 0
  let result = ""
  for (const { start, remove, insert } of op.ranges) {
    expect(Number.isInteger(start) && start >= end).toBe(true)
    expect(Number.isInteger(remove) && remove >= 0 && start + remove <= before.text.length).toBe(true)
    const kept = before.text.slice(end, start)
    end = start + remove
    expect(kept.isWellFormed() && before.text.slice(start, end).isWellFormed() && insert.isWellFormed()).toBe(true)
    result += kept + insert
  }
  return { text: result + before.text.slice(end), version: op.version }
}

function batch(text: string) {
  const gaps = [0]
  for (const ch of text) gaps.push(gaps[gaps.length - 1] + ch.length)
  return gs.composite((tc) => {
    const offsets = tc.draw(gs.arrays(gs.sampledFrom(gaps), { minSize: 4, maxSize: 4 })).sort((a, b) => a - b)
    const [a, b, c, d] = offsets
    return [
      { start: a, remove: b - a, insert: tc.draw(point) },
      { start: c, remove: d - c, insert: tc.draw(gs.booleans()) ? tc.draw(point) : "" },
    ]
  })
}

test("replay from every version follows concurrent writes, retries, Send and rollover", () =>
  hegel.testAsync(async (tc) => {
    const count = tc.draw(gs.integers({ minValue: 2, maxValue: 3 }), "writers")
    const rounds = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }), "rounds")
    await using d = await session(count)
    const { draftID } = d.initial
    const [ada, bo] = d.seats
    const seed = { version: "", diff: insert("🦊e\u0301"), seq: 0 }
    const first = await d.write(0, seed)
    const states: (Summary | SummaryAck)[] = [d.initial, first]
    let current = first
    for (let seq = 1; seq <= rounds; seq++) {
      const order = tc.draw(gs.permutations(d.seats.map((_, i) => i)), "order")
      const changes = order.map((i) => ({
        version: current.version,
        seq,
        requestID: String(i),
        diff: tc.draw(batch(current.text), "ranges"),
      }))
      const replies = await Promise.all(order.map((i, n) => d.write(i, changes[n])))
      for (const [n, ack] of replies.entries()) {
        expect(ack).toMatchObject({
          seq,
          memberID: d.seats[order[n]].memberID,
          replayed: false,
          committedVersion: states.length,
        })
        states.push(ack)
        current = ack
      }
      const retry = tc.draw(gs.integers({ minValue: 0, maxValue: count - 1 }), "retry")
      await expect(d.write(order[retry], { ...changes[retry], requestID: "retry" })).resolves.toEqual({
        ...replies[retry],
        replayed: true,
      })
    }
    for (let i = 1; i <= 64; i++) {
      const idle = await d.write(1, { version: current.version, diff: insert(""), seq: rounds + i })
      expect(idle.version).toBe(current.version)
    }
    expect(await d.write(0, seed)).toMatchObject({ type: "request_expired" })
    const sent = (await d.call("send", { ...bo, draftID })) as Summary
    expect(sent.sentBy?.memberID).toBe(bo.memberID)
    expect(await d.since(current.version)).toEqual({ summary: sent })
    const opened = (await d.call("open", ada)) as Summary
    expect(opened.draftID).not.toBe(draftID)
    expect(await d.since("")).toEqual({ summary: opened })
    const next = await d.write(0, { ...seed, draftID: opened.draftID })
    const events = d.events()
    expect(events).toHaveLength(states.length + 3)
    expect(events[0]).toEqual({ room: ada.room, summary: d.initial })
    expect(events.slice(-3, -1)).toEqual([
      { room: ada.room, summary: sent },
      { room: ada.room, summary: opened },
    ])
    states.push(sent, opened, next)
    for (const [start, base] of states.entries()) {
      let state = { text: base.text, version: base.version }
      for (let i = start + 1; i < events.length; i++) {
        const { summary, op } = events[i]
        const expected = states[i]
        expect(summary.draftID).toBe(expected.draftID)
        if ("seq" in expected) {
          if (!op) throw new Error("Missing committed operation")
          expect(op.writer.memberID).toBe(expected.memberID)
          expect(op.seq).toBe(expected.seq)
          expect(op.requestID).toBe(expected.requestID)
          state = apply(state, op)
        } else {
          expect(op).toBeUndefined()
          state = { text: summary.text, version: summary.version }
        }
        expect(state).toEqual({ text: expected.text, version: expected.version })
        expect(summary).toMatchObject(state)
      }
    }
    expect((await d.snapshot(ada.room)).summary).toEqual(events.at(-1)?.summary)
  }))

test(
  "catch-up replays a continuous suffix of 64 writes or returns the current snapshot",
  () =>
    new hegel.Hegel(async (tc) => {
      const count = tc.draw(gs.integers({ minValue: 65, maxValue: 85 }), "writes")
      const age = tc.draw(gs.integers({ minValue: 0, maxValue: count }), "missed writes")
      await using d = await session(tc.draw(gs.integers({ minValue: 2, maxValue: 3 })))
      const states = [d.initial]
      for (let i = 0; i < count; i++) {
        const before = states[i]
        const diff: TextDiff[] = tc.draw(batch(before.text))
        const writer = tc.draw(gs.integers({ minValue: 0, maxValue: d.seats.length - 1 }))
        const identity = tc.draw(gs.booleans()) ? { seq: i } : {}
        const saved = await d.write(writer, { version: before.version, diff, ...identity })
        expect(saved.version).not.toBe(before.version)
        states.push(saved)
      }
      const { summary } = await d.snapshot(d.seats[0].room)
      if (!summary) throw new Error("Missing draft")
      const ops = d.events().flatMap(({ op }) => op ?? [])
      expect(ops).toHaveLength(count)
      for (const missing of new Set([age, 0, 64, 65])) {
        const start = count - missing
        const base = states[start]
        const reply = await d.since(base.version)
        if (missing > 64) {
          expect(reply).toEqual({ summary })
          continue
        }
        if (!("ops" in reply)) throw new Error("Missing retained operations")
        expect(reply.ops).toEqual(ops.slice(start))
        expect(reply).toMatchObject({ draftID: base.draftID, version: summary.version, editors: summary.editors })
        let state = { version: base.version, text: base.text }
        for (const [i, op] of reply.ops.entries()) {
          state = apply(state, op)
          expect(states[start + i + 1]).toMatchObject(state)
        }
        expect(summary).toMatchObject(state)
      }
      expect(await d.since("unknown")).toEqual({ summary })
    })
      .settings({ testCases: 30 })
      .run(),
  20_000,
)

test("the first write after rollback trims excess stored ops across a legacy gap", async () => {
  await using d = await session(1)
  const { room } = d.seats[0]
  const log = () => (d.storage.data.get(`summary/${room}/`) as { log: TextUpdate[] }).log
  let { version } = d.initial
  for (let i = 0; i < 66; i++) version = (await d.write(0, { version, diff: insert("a") })).version
  await d.leave(d.seats[0])
  const ops = d.events().flatMap(({ op }) => op ?? [])
  const stored = log()
  stored[0].op = ops[0]
  stored[1].op = ops[1]
  delete stored[2].op
  const { memberID, secret } = await d.join(room)
  d.seats[0] = { room, memberID, secret }
  const after = await d.write(0, { version, diff: insert("b") })
  expect(log().filter((entry) => entry.op)).toHaveLength(64)
  expect(log().map((entry) => entry.version)).toEqual([...ops.map((op) => op.version), after.version])
  expect(await d.since(ops[2].version)).toMatchObject({
    version: after.version,
    ops: [...ops.slice(3), d.events().at(-1)?.op],
  })
  expect(await d.since(ops[1].version)).toEqual({ summary: after })
})

test("a stale deletion splits around a teammate's emoji, including after the writer leaves", async () => {
  await using d = await session(2)
  const [ada, bo] = d.seats
  const { version } = await d.write(0, { version: "", diff: insert("abc") })
  const before = await d.write(1, { version, diff: insert("🦊", 1) })
  const remove = { version, diff: { start: 0, remove: 3, insert: "" } }
  const after = await d.write(1, remove)
  expect(after.text).toBe("🦊")
  expect(await d.write(1, remove)).toEqual(after)
  const writer = (await d.snapshot(ada.room)).members.find((m) => m.memberID === bo.memberID)
  if (!writer) throw new Error("Missing writer")
  const op = {
    writer,
    previousVersion: before.version,
    version: after.version,
    ranges: [
      { start: 0, remove: 1, insert: "" },
      { start: 3, remove: 2, insert: "" },
    ],
  }
  expect(d.events().at(-1)).toEqual({ room: ada.room, summary: after, op })
  await d.leave(bo)
  expect(await d.since(before.version)).toEqual({
    draftID: after.draftID,
    version: after.version,
    editors: after.editors,
    ops: [op],
  })
  expect(await d.call("catchUp", { ...bo, draftID: after.draftID, version })).toMatchObject({ type: "not_member" })
})

test("a missed condition and a failed save publish nothing, a lost storage reply publishes once", async () => {
  await using d = await session(2)
  const edit = { version: "", diff: insert("ready"), seq: 1 }
  const missed = await d.write(0, { ...edit, expectedVersion: "stale", seq: 0 })
  expect(missed.committedVersion).toBeNull()
  const set = d.storage.set
  d.storage.set = async () => {
    throw new Error("failed save")
  }
  await expect(d.write(0, edit)).rejects.toThrow("failed save")
  expect(d.events()).toHaveLength(1)
  expect(await d.since("")).toMatchObject({ ops: [] })
  d.storage.set = async (key, value) => {
    await set(key, value)
    throw new Error("lost storage reply")
  }
  await expect(d.write(0, edit)).rejects.toThrow("lost storage reply")
  d.storage.set = set
  const ack = await d.write(0, edit)
  expect(ack).toMatchObject({ replayed: true, text: "ready" })
  expect(d.events()).toHaveLength(2)
  expect(d.events()[1].op).toMatchObject({ version: ack.version, seq: 1, previousVersion: "" })
})

test("editor changes refresh the snapshot without advancing or repeating an edit", async () => {
  await using d = await session(2)
  const [ada, bo] = d.seats
  const { room } = ada
  const edited = await d.write(0, { version: "", diff: insert("🦊"), seq: 0 })
  await d.call("open", bo)
  await d.leave(bo)
  const { memberID, secret } = await d.join(room, "Renamed")
  await d.call("open", { memberID, secret, room })
  d.clock.now = 10_000
  await d.beat(ada)
  d.clock.now = 15_000
  const newcomer = await d.join(room)
  try {
    const events = d.events().slice(2)
    expect(events.map(({ summary }) => summary.editors.map((m) => m.name))).toEqual([
      ["0", "1"],
      ["0"],
      ["0", "Renamed"],
      ["0"],
    ])
    for (const event of events) {
      expect(event.op).toBeUndefined()
      expect(event.summary).toMatchObject({ version: edited.version, text: edited.text })
    }
    expect(await d.since(edited.version)).toMatchObject({ ops: [], editors: edited.editors })
  } finally {
    await d.leave({ room, memberID: newcomer.memberID, secret: newcomer.secret })
  }
})
