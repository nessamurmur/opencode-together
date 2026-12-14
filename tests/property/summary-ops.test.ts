import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { StorageEntry } from "@opencode/plugin"
import { join } from "../../src/presence.ts"
import type {
  PresenceEvent,
  Summary,
  SummaryAck,
  SummaryCatchUp,
  SummaryEvent,
  SummaryOp,
  TextDiff,
} from "../../src/rpc.ts"
import { SharedText, type TextUpdate } from "../../src/shared-text.ts"
import { freshRoom, type Seat, startRoom } from "./support/room.ts"

const point = gs.sampledFrom(["a", "🦊", "e\u0301", "\u0301", "日", "🦊🦊"])
const insert = (text: string, start = 0) => ({ start, remove: 0, insert: text })

async function session(count: number, stored?: StorageEntry["value"]) {
  const room = freshRoom()
  const server = await startRoom(0, async () => {}, room)
  if (stored) server.storage.data.set(`summary/${room}/`, stored)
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
    stream: () => server.events.map((e) => e.data as SummaryEvent | PresenceEvent),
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

test("replay from every version follows concurrent writes, retries and draft snapshots", () =>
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
    expect(await d.since("")).toMatchObject({ ops: d.events().flatMap(({ op }) => op ?? []) })
    const sent = (await d.call("send", { ...bo, draftID })) as Summary
    expect(await d.since(current.version)).toMatchObject({ summary: sent })
    const opened = (await d.call("open", ada)) as Summary
    expect(await d.since("")).toMatchObject({ summary: opened })
    const next = await d.write(0, { ...seed, draftID: opened.draftID })
    const events = d.events()
    expect(events).toHaveLength(states.length + 3)
    expect(events[0]).toMatchObject({ room: ada.room, summary: d.initial })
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
      for (const [start, base] of states.entries()) {
        const missing = count - start
        const reply = await d.since(base.version)
        if (missing > 64) {
          expect(reply).toMatchObject({ summary })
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
      expect(await d.since("unknown")).toMatchObject({ summary })
    })
      .settings({ testCases: 30 })
      .run(),
  20_000,
)

test("catch-up and live events share a lifetime, order and committed operations", () =>
  hegel.testAsync(async (tc) => {
    const edits = tc.draw(gs.arrays(point, { minSize: 1, maxSize: 16 }), "edits")
    const connected = tc.draw(gs.integers({ minValue: 0, maxValue: edits.length }), "before connection")
    const caughtUp = tc.draw(gs.integers({ minValue: connected, maxValue: edits.length }), "before reply")
    const snapshot = tc.draw(gs.booleans(), "force snapshot")
    await using d = await session(1)
    const { room } = d.seats[0]
    let version = ""
    async function write(seq: number) {
      version = (await d.write(0, { version, seq, diff: insert(edits[seq]) })).version
    }
    for (let seq = 0; seq < connected; seq++) await write(seq)
    const start = d.stream().length
    const { memberID, secret } = await d.join(room)
    const editor = { room, memberID, secret }
    await d.call("open", editor)
    for (let seq = connected; seq < caughtUp; seq++) await write(seq)
    const at = await d.snapshot(room)
    expect(d.stream().at(-1)?.order).toBe(at.order)
    const reply = await d.since(snapshot ? "unknown" : "")
    expect(reply).toMatchObject({ lifetime: at.lifetime, order: at.order, members: at.members })
    await d.leave(editor)
    for (let seq = caughtUp; seq < edits.length; seq++) await write(seq)
    const events = d.stream().slice(start)
    for (const [i, event] of events.entries()) {
      expect(event.lifetime).toBe(reply.lifetime)
      expect(event.order).toBe(events[0].order + i)
    }
    if (snapshot || !caughtUp) {
      expect(reply).toMatchObject({ summary: at.summary })
    } else {
      if (!("ops" in reply)) throw new Error("Missing retained operations")
      expect(reply).toMatchObject({ version: at.summary?.version, editors: at.summary?.editors })
      expect(reply.ops).toHaveLength(caughtUp)
      const overlap = events.filter((event) => event.order <= reply.order)
      expect(overlap.flatMap((event) => ("op" in event ? (event.op ?? []) : []))).toEqual(reply.ops.slice(connected))
    }
    const live = events.flatMap((event) => ("op" in event && event.op ? [event.op.seq] : []))
    expect(live).toEqual(edits.map((_, i) => i).slice(connected))
    const final = await d.snapshot(room)
    expect(final).toMatchObject({
      lifetime: reply.lifetime,
      order: events.at(-1)?.order,
      summary: { text: edits.toReversed().join(""), version, editors: d.initial.editors },
    })
  }))

test("the live log never exceeds 64 operations and starts empty on reload", () =>
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 1, maxValue: 90 }), "writes")
    const writer = join(new Map(), "room", "Ada", 0)
    const doc = new SharedText()
    let log: TextUpdate[] = []
    for (let seq = 0; seq < count; seq++) {
      const next = doc.append(log, writer, { version: doc.view.version, seq, diff: insert("a") })
      if (!next) throw new Error("Rejected edit")
      log = next
      expect(doc.ops).toHaveLength(Math.min(seq + 1, 64))
    }
    expect(new SharedText(log).ops).toEqual([])
  }))

test("restart returns the current snapshot for every version, then replays only new edits", () =>
  hegel.testAsync(async (tc) => {
    const count = tc.draw(gs.integers({ minValue: 1, maxValue: 12 }), "writes")
    await using d = await session(1)
    const states = [d.initial]
    for (let i = 0; i < count; i++) {
      const identity = tc.draw(gs.booleans()) ? { seq: i, requestID: "write" } : {}
      states.push(await d.write(0, { version: states[i].version, diff: insert(tc.draw(point)), ...identity }))
    }
    const stored = structuredClone(d.storage.data.get(`summary/${d.seats[0].room}/`))
    await using restarted = await session(1, stored)
    const { text, version, draftID } = states[count]
    expect(restarted.initial).toMatchObject({ text, version, draftID })
    for (const before of states) {
      expect(await restarted.since(before.version)).toMatchObject({ summary: restarted.initial })
    }
    const next = await restarted.write(0, { version, diff: insert("!") })
    expect(await restarted.since(version)).toMatchObject({
      version: next.version,
      ops: [{ previousVersion: version, version: next.version, ranges: [insert("!")] }],
    })
    expect(await restarted.since(states[count - 1].version)).toMatchObject({ summary: next })
  }))

test("storage contains only the existing draft, Yjs updates and retry data", async () => {
  await using d = await session(1)
  const { room } = d.seats[0]
  const key = `summary/${room}/`
  const legacy = await d.write(0, { version: "", diff: insert("a") })
  const ack = await d.write(0, { version: legacy.version, diff: insert("b"), seq: 1, requestID: "label" })
  expect([...d.storage.data.keys()]).toEqual([key])
  expect(d.storage.data.get(key)).toEqual({
    draftID: ack.draftID,
    log: [
      { version: legacy.version, update: expect.any(String), request: expect.any(String) },
      { version: ack.version, update: expect.any(String) },
    ],
    highest: { [ack.memberID]: 1 },
    recent: [
      {
        hash: expect.any(String),
        logLength: 2,
        editors: ack.editors,
        memberID: ack.memberID,
        seq: 1,
        requestID: "label",
        committedVersion: 2,
      },
    ],
  })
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
  expect(d.events().at(-1)).toMatchObject({ room: ada.room, summary: after, op })
  await d.leave(bo)
  expect(await d.since(before.version)).toMatchObject({
    draftID: after.draftID,
    version: after.version,
    editors: after.editors,
    ops: [op],
  })
  expect(await d.call("catchUp", { ...bo, draftID: after.draftID, version })).toMatchObject({ type: "not_member" })
})

test("catch-up includes a save whose reply was lost and excludes failed and skipped edits", async () => {
  await using d = await session(2)
  const { version } = await d.write(1, { version: "", diff: insert("!") })
  const edit = { version, diff: insert("ready"), seq: 1 }
  const missed = await d.write(0, { ...edit, expectedVersion: "stale", seq: 0 })
  expect(missed.committedVersion).toBeNull()
  const set = d.storage.set
  d.storage.set = async () => {
    throw new Error("failed save")
  }
  await expect(d.write(0, edit)).rejects.toThrow("failed save")
  expect(d.events()).toHaveLength(2)
  expect(await d.since("")).toMatchObject({ summary: { version, text: "!" } })
  d.storage.set = async (key, value) => {
    await set(key, value)
    throw new Error("lost storage reply")
  }
  await expect(d.write(0, edit)).rejects.toThrow("lost storage reply")
  d.storage.set = set
  const ack = await d.write(0, edit)
  expect(ack).toMatchObject({ replayed: true, text: "ready!" })
  expect(await d.since(version)).toMatchObject({ summary: { version: ack.version, text: "ready!" } })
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

async function expireDuringCatchUp(edits: string[], from: number, beforeExpiry: number) {
  await using d = await session(1)
  const states = [d.initial]
  for (const [i, text] of edits.entries()) {
    states.push(await d.write(0, { version: states[i].version, diff: insert(text) }))
  }
  const events = d.events()
  const { lifetime, order, summary } = events[edits.length]
  await d.beat(d.seats[0])
  let reads = 0
  Object.defineProperty(d.clock, "now", { get: () => (++reads <= beforeExpiry ? 14_995 : 15_000) })
  const reply = await d.since(states[from].version)
  if (reads > beforeExpiry) {
    expect(reply.lifetime).not.toBe(lifetime)
    expect("ops" in reply).toBe(false)
    expect(reply).toEqual({ lifetime: expect.any(String), order: 0, members: [], summary: { ...summary, editors: [] } })
    return
  }

  if (!("ops" in reply)) throw new Error("Missing live edits")
  expect(reply).toMatchObject({ lifetime, order, members: summary.editors, editors: summary.editors })
  expect(reply.draftID).toBe(summary.draftID)
  expect(reply.version).toBe(summary.version)
  expect(reply.ops).toHaveLength(edits.length - from)
  let held = { text: states[from].text, version: states[from].version }
  for (const [i, op] of reply.ops.entries()) {
    expect(events[from + i + 1]).toMatchObject({ lifetime: reply.lifetime, op })
    held = apply(held, op)
  }
  expect(summary).toMatchObject(held)
}

test("catch-up 14,995 ms after heartbeat never returns an old op at order 0 with zero members", async () => {
  await expireDuringCatchUp(["A"], 0, 2)
  await expireDuringCatchUp(["A"], 0, 1)
})

test("expiry during catch-up keeps the roster, snapshot and every op in one lifetime", () =>
  hegel.testAsync(async (tc) => {
    const edits = tc.draw(gs.arrays(point, { minSize: 1, maxSize: 6 }), "edits")
    const from = tc.draw(gs.integers({ minValue: 0, maxValue: edits.length }), "held version")
    const beforeExpiry = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }), "clock reads before expiry")
    await expireDuringCatchUp(edits, from, beforeExpiry)
  }))

test("after a silent miss, consecutive operations reference the saved versions", () =>
  hegel.testAsync(async (tc) => {
    const later = tc.draw(gs.arrays(point, { minSize: 1, maxSize: 6 }), "later edits")
    await using d = await session(2)
    const [before] = d.events()
    const lost = { version: before.summary.version, diff: insert("A"), seq: 1 }
    const { set } = d.storage
    d.storage.set = async (key, value) => {
      await set(key, value)
      throw new Error("lost acknowledgement")
    }
    await expect(d.write(1, lost)).rejects.toThrow("lost acknowledgement")
    d.storage.set = set
    const saved = await d.write(1, lost)
    expect(saved).toMatchObject({ replayed: true, text: "A" })
    expect(d.events().at(-1)).toEqual(before)

    let current = saved
    let order = before.order
    const ops = []
    for (const text of ["B", ...later]) {
      const next = await d.write(1, { version: current.version, diff: insert(text) })
      const event = d.events().at(-1)
      if (!event?.op) throw new Error("Missing live edit")
      expect(event.lifetime).toBe(before.lifetime)
      expect(event.order).toBe(++order)
      expect(event.op.previousVersion).toBe(current.version)
      expect(event.op.previousVersion).not.toBe(before.summary.version)
      expect(event.op.version).toBe(next.version)
      ops.push(event.op)
      current = next
    }
    const at = { order, lifetime: before.lifetime }
    const summary = { version: current.version, text: current.text }
    expect(await d.since(before.summary.version)).toMatchObject({ ...at, summary })
    expect(await d.since(saved.version)).toMatchObject({ ...at, ops, version: current.version })
    expect(await d.snapshot(d.seats[0].room)).toMatchObject({ ...at, summary })
  }))
