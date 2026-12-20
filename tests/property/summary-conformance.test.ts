import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Joined, Member, PresenceEvent, SummaryAck, SummaryOp } from "../../src/rpc.ts"
import type { RoomRecord } from "../../src/summary-storage.ts"
import { checkRecords, durable, EditLog } from "./support/edit-log.ts"
import { migrationTrace } from "./support/migration-trace.ts"
import { replayRoom } from "./support/replay-room.ts"
import { freshRoom, startRoom } from "./support/room.ts"

type Server = Awaited<ReturnType<typeof startRoom>>
const names = (members: readonly Member[]) => members.map((m) => m.name)
const positions: Map<string, unknown> = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")).positions

function hold(server: Pick<Server, "storage">, where: "save" | "summary" | "chat" | "summary-v2") {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const { storage } = server
  const { set, scan } = storage
  if (where === "save") {
    storage.set = async (key, value) => {
      await set(key, value)
      storage.set = set
      entered.resolve()
      await resume.promise
    }
  } else {
    storage.scan = async (options) => {
      if (options.prefix.startsWith(`${where}/`)) {
        storage.scan = scan
        entered.resolve()
        await resume.promise
      }
      return scan(options)
    }
  }
  return {
    async waitForPause(call: Promise<unknown>) {
      const paused = await Promise.race([entered.promise.then(() => true), call.then(() => false)])
      expect(paused).toBe(true)
    },
    release: resume.resolve,
  }
}

// quint/check-lifetime.sh replays Lifetime.qnt traces through the room server for the lifetime races: reloads,
// plugin copies, expiry around joins and requests, and saves that outlive their lifetime. The tests below cover
// what that model leaves out: rooms without a draft, failed saves, Send and the number of cached positions.
const seat = ({ room, memberID, secret }: Joined) => ({ room, memberID, secret })

async function joinAndOpen(server: Server) {
  const room = freshRoom()
  const a = await server.join(room, "A")
  const { draftID } = (await server.call("open", seat(a))) as { draftID: string }
  return { room, a, draftID }
}

const failSaves = (server: Server) => {
  const { set } = server.storage
  server.storage.set = async () => {
    throw new Error("save failed")
  }
  return () => {
    server.storage.set = set
  }
}

test("unbounded retention after join/leave cycles and unused-room snapshots", async () => {
  const server = await startRoom(0)
  const before = positions.size
  try {
    for (let i = 0; i < 100; i++) {
      const seat = await server.join(freshRoom(), "A")
      await server.leave(seat)
      await server.snapshot(freshRoom())
    }
    expect(positions.size - before).toBe(0)
  } finally {
    await server.stop()
  }
})

test("owner entries never exceed active rooms", () =>
  hegel.testAsync(async (tc) => {
    const server = await startRoom(0)
    const before = positions.size
    const active: Joined[] = []
    try {
      for (const action of tc.draw(
        gs.arrays(gs.sampledFrom(["join", "leave", "expire", "unused"]), { minSize: 1, maxSize: 32 }),
      )) {
        if (action === "join") active.push(await server.join(freshRoom(), "A"))
        else if (action === "unused") {
          const snapshot = await server.snapshot(freshRoom())
          expect(snapshot).toMatchObject({ lifetime: expect.any(String), order: 0, members: [] })
          expect(snapshot.summary).toBeUndefined()
        } else if (action === "expire") {
          server.clock.now += 15_000
          for (const joined of active.splice(0)) {
            expect(await server.snapshot(joined.room)).toMatchObject({ order: 0, members: [] })
          }
        } else if (active.length) await server.leave(seat(active.splice(0, 1)[0]))
        expect(positions.size - before).toBeLessThanOrEqual(active.length)
      }
    } finally {
      await server.stop()
    }
  }))

test("queued catch-up after expiry without a draft returns draft_sent", async () => {
  const server = await startRoom(0, async () => {})
  try {
    const room = freshRoom()
    const request = { ...seat(await server.join(room, "A")), draftID: "", version: "" }
    server.events.length = 0
    const gate = hold(server, "summary")
    const first = server.call("catchUp", request)
    await gate.waitForPause(first)
    let early = false
    const second = server.call("catchUp", request).finally(() => {
      early = true
    })
    server.clock.now += 15_000
    await Promise.resolve()
    expect(early).toBe(false)
    gate.release()
    expect(await first).toMatchObject({ type: "draft_sent" })
    expect(await second).toMatchObject({ type: "draft_sent" })
    expect(server.events).toEqual([])
  } finally {
    await server.stop()
  }
})

test("a successful retry commits silently if the last seat expires during the save", async () => {
  const server = await startRoom(0, async () => {})
  try {
    const { room, a, draftID } = await joinAndOpen(server)
    const edit = { ...seat(a), draftID, version: "", seq: 1, diff: { start: 0, remove: 0, insert: "X" } }
    const restore = failSaves(server)
    await expect(server.call("update", edit)).rejects.toThrow("save failed")
    restore()
    server.events.length = 0
    const gate = hold(server, "save")
    const retry = server.call("update", edit) as Promise<SummaryAck>
    await gate.waitForPause(retry)
    const caught = server.call("catchUp", { ...seat(a), draftID, version: "" })
    server.clock.now += 15_000
    gate.release()
    const ack = await retry
    expect(ack).toMatchObject({
      draftID,
      text: "X",
      committedVersion: 1,
      replayed: false,
      memberID: a.memberID,
      seq: 1,
    })
    expect(names(ack.editors)).toEqual(["A"])
    const reply = (await caught) as { lifetime: string; summary?: SummaryAck }
    expect(reply).toMatchObject({ order: 0, members: [], summary: { text: "X", version: ack.version, editors: [] } })
    expect(reply.lifetime).not.toBe(a.lifetime)
    expect(reply).not.toHaveProperty("ops")
    expect(reply.summary?.sentBy).toBeUndefined()
    // The write committed after the lifetime ended, so no summary event announces it.
    expect(server.events).toEqual([])
    expect((await server.snapshot(room)).summary?.text).toBe("X")
  } finally {
    await server.stop()
  }
})

test("Send rejects expiry during draft load without prompting or marking the draft sent", async () => {
  const prompts: string[] = []
  const server = await startRoom(0, async ({ text }) => {
    prompts.push(text)
  })
  try {
    const { room, a, draftID } = await joinAndOpen(server)
    const first = (await server.call("update", {
      ...seat(a),
      draftID,
      version: "",
      seq: 1,
      diff: { start: 0, remove: 0, insert: "X" },
    })) as SummaryAck
    // A failed write evicts the live draft, so Send must load the committed X.
    const restore = failSaves(server)
    const second = { ...seat(a), draftID, version: first.version, seq: 2, diff: { start: 1, remove: 0, insert: "X" } }
    await expect(server.call("update", second)).rejects.toThrow("save failed")
    restore()
    server.events.length = 0
    const gate = hold(server, "summary")
    const send = server.call("send", { ...seat(a), draftID, version: "" })
    await gate.waitForPause(send)
    server.clock.now += 15_000
    gate.release()
    expect(await send).toMatchObject({ type: "not_member" })
    expect(server.events).toEqual([])
    expect(prompts).toEqual([])
    const snapshot = await server.snapshot(room)
    expect(snapshot).toMatchObject({
      order: 0,
      members: [],
      summary: { text: "X", version: first.version, editors: [] },
    })
    expect(snapshot.lifetime).not.toBe(a.lifetime)
    expect(snapshot.summary?.sentBy).toBeUndefined()
  } finally {
    await server.stop()
  }
})

const actions = ["append", "replace", "noop", "condition", "reject", "fence"] as const
const faults = ["ok", "before", "torn", "lost save", "lost reply", "held"] as const
type Step = { actor: 0 | 1; action: (typeof actions)[number]; fault: (typeof faults)[number]; insert: string }

async function trace(steps: Step[], fresh: boolean, note?: (message: string) => void) {
  await using d = await replayRoom()
  const { room, storage, events, call, bytes } = d
  const seats = [await d.enter("Ada"), await d.enter("Bo")]
  const { streamID } = durable(bytes())
  const { lifetime, members } = structuredClone(events[1].data as PresenceEvent)
  const [ada, bo] = members
  expect(members.map((m) => [m.memberID, m.name])).toEqual([
    [seats[0].memberID, "Ada"],
    [seats[1].memberID, "Bo"],
  ])
  const presence = (lifetime: string, order: number, members: readonly Member[]) => ({
    name: "presence",
    data: { room, lifetime, order, members },
  })
  expect(events.splice(0)).toEqual([presence(lifetime, 1, [ada]), presence(lifetime, 2, members)])
  const opened = await d.open(seats[0])
  const { draftID } = durable(bytes()).head
  if (!draftID) throw new Error("Missing draft")
  const model = new EditLog(room, streamID, lifetime, draftID, ada)
  const { records, floor } = model
  const read = (life = lifetime, roster = members, editors = [ada]) => ({
    protocol: "v2" as const,
    room,
    lifetime: life,
    members: [...roster],
    cursor: model.cursor,
    floor,
    summary: { ...model.view, editors },
  })
  expect(opened).toEqual({ ...read(), nextSeq: 0 })
  for (const seat of seats) expect(seat.cursor).toEqual(floor)
  let order = 2
  const summaryEvent = (editors: Member[], op?: SummaryOp) => ({
    name: "summary",
    data: { room, lifetime, order: ++order, summary: { ...model.view, editors }, ...(op && { op }) },
  })
  expect(events.splice(0)).toEqual([summaryEvent([ada])])

  function checkStorage() {
    const slot = durable(bytes())
    checkRecords(records, slot.suffix)
    expect(slot).toMatchObject({ room, streamID, home: "home", schema: 2 })
    expect(slot.generation).toBe(records.length)
    const { sendStatus, ...cursor } = model.cursor
    const { sendStatus: initial, ...start } = floor
    expect(slot.checkpoint).toEqual({ ...start, log: [], send: null })
    const log = records.flatMap((r) => (r.delta ? [r.delta] : []))
    expect(slot.head).toEqual({ ...cursor, log, send: null })
    expect(slot.retry).toEqual(model.retry)
  }

  async function lookup(reader: (typeof seats)[number], request: ReturnType<typeof d.edit>, proof?: RoomRecord) {
    const { memberID, seq, protocol, requestID } = request
    for (const key of [requestID, { protocol, draftID, memberID, seq }]) {
      expect(await call("outcome", { ...reader, key })).toEqual(
        proof ? { status: "record", proof } : { status: "unknown" },
      )
    }
  }

  checkStorage()
  const requests = []
  for (const [index, { actor, action, fault, insert }] of steps.entries()) {
    const seat = seats[actor]
    const writer = members[actor]
    const size = model.text.length
    const fence = action === "fence"
    const edit = d.edit(seat, model.cursor, action === "replace" ? 0 : size, action === "noop" ? "" : insert, index)
    if (action === "replace") edit.diff.remove = size
    if (action === "reject") edit.diff.start++
    const input = { ...edit, ...(action === "condition" && { expectedVersion: "other" }) }
    const { secret, ...request } = structuredClone(input)
    const resolve = () => call("resolve", { ...seat, request: { ...request, method: "update" } })
    const submit = () => call("update", input)
    const run = fence ? resolve : submit
    note?.(`step ${index + 1} home at ${d.clock.now} ${writer.name} ${action} ${JSON.stringify(edit.diff)} ${fault}`)
    const before = bytes()
    let reply: unknown
    let queued: Promise<unknown> | undefined
    if (fault === "held") {
      const pause = hold(d, "save")
      const pending = run()
      await pause.waitForPause(pending)
      expect(durable(bytes()).generation).toBe(records.length + 1)
      queued = fence ? submit() : resolve()
      pause.release()
      reply = await pending
    } else if (fault === "ok") reply = await run()
    else if (fault === "lost reply") await run()
    else {
      const { set } = storage
      storage.set = async (key, value) => {
        if (fault === "lost save") await set(key, value)
        if (fault === "torn") await set(key, { ...(value as object), checksum: "" })
        throw new Error(fault)
      }
      await expect(run()).rejects.toThrow(fault)
      storage.set = set
    }
    if (fault === "before" || fault === "torn") {
      expect(durable(bytes())).toEqual(durable(before))
      if (fault === "before") expect(bytes()).toBe(before)
      else expect(bytes()).not.toBe(before)
      checkStorage()
      await lookup(seats[1], edit)
      expect(await d.since(seats[1], floor)).toEqual({ ...read(), kind: "replay", records })
      reply = await run()
    }
    const { record, ack } = model.decide(writer, request, fence)
    checkStorage()
    const after = bytes()
    const known = { status: "record", proof: record }
    if (fault !== "lost save" && fault !== "lost reply") expect(reply).toEqual(fence ? known : ack)
    if (queued) expect(await queued).toEqual(fence ? { ...ack, replayed: true } : known)
    await lookup(seats[1], edit, record)
    expect(await resolve()).toEqual(known)
    expect(await call("update", { ...input, diff: { ...input.diff, insert: `${input.diff.insert}X` } })).toMatchObject({
      type: "request_id_conflict",
    })
    expect(await submit()).toEqual({ ...ack, replayed: true })
    expect(await d.since(seats[1], floor)).toEqual({ ...read(), kind: "replay", records })
    expect(bytes()).toBe(after)
    if (record.kind === "edit" && fault !== "lost save") {
      const { version, ranges } = record
      const { seq, requestID, version: previousVersion } = request
      expect(events.splice(0)).toEqual([
        summaryEvent([ada], { writer, previousVersion, version, ranges, seq, requestID }),
      ])
    } else expect(events).toEqual([])
    requests.push(edit)
  }
  const saved = bytes()
  await d.leave(seats[0])
  expect(events.splice(0)).toEqual([presence(lifetime, ++order, [bo]), summaryEvent([])])
  await d.leave(seats[1])
  await d.reload(fresh)
  const reader = await d.enter("Cy")
  const empty = (events[0].data as PresenceEvent).lifetime
  const { lifetime: next, members: roster } = events[1].data as PresenceEvent
  const ids = [lifetime, empty, next, streamID, draftID, ada.memberID, bo.memberID, reader.memberID]
  for (const id of ids) expect(id).toBeString()
  expect(new Set(ids).size).toBe(ids.length)
  expect(roster).toMatchObject([{ name: "Cy", memberID: reader.memberID }])
  expect(events).toEqual([presence(empty, 0, []), presence(next, 1, roster)])
  expect(reader.cursor).toEqual(model.cursor)
  const restart = await d.since(reader, floor)
  expect(restart).toEqual({ ...read(next, roster, []), kind: "replay", records })
  for (const [i, request] of requests.entries()) await lookup(reader, request, records[i + 1])
  expect(bytes()).toBe(saved)
  return { records, stored: durable(saved).suffix, text: model.text }
}

test("handler trace checks stored decisions and restart replay (seed 83921)", () =>
  new hegel.Hegel(async (tc) => {
    const steps = tc.draw(
      gs.arrays(
        gs.composite<Step>((c) => ({
          actor: c.draw(gs.sampledFrom([0, 1] as const)),
          action: c.draw(gs.sampledFrom(actions)),
          fault: c.draw(gs.sampledFrom(faults)),
          insert: c.draw(gs.sampledFrom(["A", "猫", "🐾"])),
        })),
        { minSize: 1, maxSize: 6 },
      ),
      "steps",
    )
    const fresh = tc.draw(gs.booleans(), "fresh copy")
    await trace(steps, fresh, (message) => tc.note(message))
  })
    .settings({ seed: 83921 })
    .run())

test("migration trace separates duplicate legacy labels from typed requests after restart (seed 77123)", () =>
  new hegel.Hegel(migrationTrace).settings({ seed: 77123 }).run())

// Mutate observations, never the server's storage. All variants leave the
// snapshot text at A, including deletion of the second edit.
const equalText: Step[] = [
  { actor: 0, action: "append", insert: "A", fault: "lost save" },
  { actor: 1, action: "replace", insert: "A", fault: "lost reply" },
]

test("restart trace matches create 1/0, lost save A 2/1, lost reply A over A 3/2, text A", async () => {
  const { stored, text } = await trace(equalText, true)
  expect(stored.map((r) => [r.kind, r.offset, r.order])).toEqual([
    ["create", 1, 0],
    ["edit", 2, 1],
    ["edit", 3, 2],
  ])
  expect(stored[2].version).not.toBe(stored[1].version)
  expect(text).toBe("A")
})

test.each([
  ["missing", "record 3 missing", (rows: RoomRecord[]) => rows.pop()],
  ["duplicate", "record 4 unexpected", (rows: RoomRecord[]) => rows.push(rows[2])],
  ["reordered", "record 2 offset", (rows: RoomRecord[]) => rows.splice(1, 2, rows[2], rows[1])],
  [
    "misattributed",
    "record 3 writer",
    (rows: RoomRecord[]) => Object.assign(rows[2], { writer: rows[1].writer, seat: rows[1].seat }),
  ],
] as const)("equal-text trace %s first mismatch at %s", async (_, mismatch, mutate) => {
  const { records, stored } = await trace(equalText, false)
  mutate(stored)
  expect(() => checkRecords(records, stored)).toThrow(mismatch)
})

const alterations: RoomRecord = {
  room: "other",
  streamID: "other",
  lifetime: "other",
  draftID: "other",
  previousDraftID: "other",
  offset: 2,
  order: 1,
  method: "resolve",
  kind: "noop",
  writer: null,
  seat: null,
  protocol: "v1",
  seq: 0,
  requestID: null,
  fingerprint: null,
  base: null,
  condition: "",
  previousVersion: "",
  version: "",
  count: 1,
  ranges: [],
  delta: null,
  sendID: "other",
  result: { committedVersion: null },
}
test.each(Object.entries(alterations))("equal-text trace first mismatch at record 3 %s", async (field, value) => {
  const { records, stored } = await trace(equalText, false)
  Object.assign(stored[2], { [field]: value })
  expect(() => checkRecords(records, stored)).toThrow(`record 3 ${field} expected`)
})

test("trace queues both lookups across reply and record eviction, then resolves after rejoin", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const { cursor, lifetime, members } = await d.open(ada)
  const a = d.edit(ada, cursor, 0, "A")
  const { secret, ...request } = a
  const model = new EditLog(d.room, cursor.streamID, lifetime, a.draftID, members[0])
  const { record, ack } = model.decide(members[0], a, false)
  expect(await d.call("update", a)).toEqual(ack)
  const keys = [a.requestID, { protocol: a.protocol, memberID: a.memberID, seq: a.seq, draftID: a.draftID }]
  const known = { status: "record", proof: record }
  for (let seq = 1; seq <= 256; seq++) {
    const noop = d.edit(bo, model.cursor, 0, "", seq)
    const expected = model.decide(members[1], noop, false)
    const pause = seq === 64 || seq === 256 ? hold(d, "save") : undefined
    const write = d.call("update", noop)
    if (pause) {
      await pause.waitForPause(write)
      const lookups = keys.map((key) => d.call("outcome", { ...bo, key }))
      pause.release()
      for (const lookup of lookups) expect(await lookup).toEqual(seq === 64 ? known : { status: "unknown" })
      const saved = d.bytes()
      const slot = durable(saved)
      checkRecords(model.records.slice(-256), slot.suffix)
      expect(slot.retry.recent).toEqual(model.retry.recent.slice(-64))
      expect(slot.retry.horizon).toBe(1)
      if (seq === 64) expect(await d.call("update", a)).toEqual({ historical: record })
      else expect(await d.call("update", a)).toMatchObject({ type: "request_expired" })
      expect(d.bytes()).toBe(saved)
    }
    expect(await write).toEqual(expected.ack)
  }
  const saved = d.bytes()
  await d.leave(ada)
  await d.leave(bo)
  await d.reload()
  const reader = await d.enter("Ada")
  expect(reader.memberID).not.toBe(ada.memberID)
  const { streamID, offset, order } = model.cursor
  expect(await d.call("resolve", { ...reader, request: { ...request, method: "update" } })).toEqual({
    status: "unknown",
    admission: "impossible",
    barrier: { streamID, offset, order },
  })
  expect(d.bytes()).toBe(saved)
  const replay = await d.since(reader, { ...cursor, offset: 2, order: 1, count: 1, version: record.version })
  expect(replay).toMatchObject({ cursor: model.cursor, summary: { text: "A" } })
  if (replay.kind !== "replay") throw new Error(replay.reason)
  checkRecords(model.records.slice(2), replay.records)
}, 15000)
