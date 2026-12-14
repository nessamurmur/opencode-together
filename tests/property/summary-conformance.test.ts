import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type {
  Cursor,
  Joined,
  Member,
  PresenceEvent,
  Snapshot,
  Summary,
  SummaryAck,
  SummaryCatchUp,
  SummaryEvent,
  SummaryOp,
} from "../../src/rpc.ts"
import type { RoomRecord } from "../../src/summary-storage.ts"
import {
  checkRecords,
  type Draft,
  durable,
  EditLog,
  Lifetime,
  type Method,
  type Op,
  type Stamp,
} from "./support/lifetime-model.ts"
import { migrationTrace } from "./support/migration-trace.ts"
import { replayRoom } from "./support/replay-room.ts"
import { freshPlugin, freshRoom, startRoom } from "./support/room.ts"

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

class Room {
  readonly id = freshRoom()
  readonly model = new Lifetime()
  readonly seats: Record<string, Joined> = {}
  readonly ids = new Map<string, number>()
  readonly pending: (() => Promise<void>)[] = []
  readonly joins: (() => Promise<void>)[] = []
  gate?: ReturnType<typeof hold>
  draftID = ""
  readonly versions = [""]
  readonly copies: Server[] = []
  next = 0
  seq = 0
  early = false

  constructor(readonly server: Server) {}

  // The first observation binds each opaque UUID to one model lifetime, in both directions.
  cursor(actual: Cursor, expected: Stamp) {
    expect(actual.lifetime).toBeString()
    if (!this.ids.has(actual.lifetime)) {
      expect([...this.ids.values()]).not.toContain(expected.life)
      this.ids.set(actual.lifetime, expected.life)
    }
    expect({ life: this.ids.get(actual.lifetime), order: actual.order }).toEqual({
      life: expected.life,
      order: expected.order,
    })
  }

  // Versions are opaque. Bind each new one at the edit acknowledgement and
  // compare every snapshot, event and replay against that same chain.
  draft(actual: Summary | undefined, expected: Draft | undefined) {
    if (!expected) return expect(actual).toBeUndefined()
    expect(actual).toMatchObject({
      draftID: this.draftID,
      text: expected.text,
      version: this.versions[expected.version],
    })
    expect(actual?.sentBy?.name).toBe(expected.sentBy)
    expect(actual?.editors.map((m) => m.name)).toEqual(expected.editors)
  }

  op(actual: SummaryOp | undefined, expected: Op | undefined, life: number) {
    if (!expected) return expect(actual).toBeUndefined()
    expect(expected.source).toBe(life)
    expect(actual).toMatchObject({
      seq: expected.seq,
      writer: { name: expected.writer },
      previousVersion: this.versions[expected.previousVersion],
      version: this.versions[expected.version],
    })
  }

  check() {
    expect(this.early).toBe(false)
    const events = this.server.events.splice(0)
    const expected = this.model.events.splice(0)
    expect(events.map((e) => e.name)).toEqual(expected.map((e) => e.kind))
    for (const [i, event] of expected.entries()) {
      const data = events[i].data as PresenceEvent | SummaryEvent
      expect(data.room).toBe(this.id)
      this.cursor(data, event)
      if (event.kind === "presence") expect(names((data as PresenceEvent).members)).toEqual(event.members)
      else {
        const { summary, op } = data as SummaryEvent
        this.draft(summary, event.draft)
        this.op(op, event.op, event.life)
      }
    }
  }

  snapshot(reply: Snapshot) {
    const expected = this.model.snapshot()
    this.cursor(reply, expected)
    expect(names(reply.members)).toEqual(expected.members)
    this.draft(reply.summary, expected.draft)
  }

  // Admission is immediate. Presence and draft requests wait for the room queue.
  // Join snapshots queue after the presence notifications already waiting there.
  async queue<T>(reply: Promise<T>, finish: (value: T) => void) {
    if (!this.gate) return finish(await reply)
    void reply.then(() => {
      if (this.gate) this.early = true
    })
    this.pending.push(async () => {
      finish(await reply)
    })
  }

  presence() {
    if (this.model.emitPresence()) this.model.summary()
  }

  async join(name: string, delay = false) {
    this.model.join(name)
    if (delay) this.gate = hold(this.server, "chat")
    const joining = this.server.join(this.id, name)
    const snapshot = async () => {
      const reply = await joining
      this.snapshot(reply)
      this.seats[name] = reply
    }
    if (!this.gate || delay) this.presence()
    else this.pending.push(async () => this.presence())
    if (this.gate) {
      void joining.then(() => {
        if (this.gate) this.early = true
      })
      this.joins.push(snapshot)
      if (delay) await this.gate.waitForPause(joining)
    } else await snapshot()
  }

  async open(name: string) {
    const result = (await this.server.call("open", this.seats[name])) as Summary
    this.model.draft = true
    this.model.editors.add(name)
    this.model.summary()
    this.draftID = result.draftID
    this.draft(result, this.model.view())
  }

  async leave(name: string, delay = false) {
    this.model.leave(name)
    if (delay) this.gate = hold(this.server, "summary")
    const leaving = this.server.leave(this.seats[name])
    if (delay) {
      await this.gate?.waitForPause(leaving)
      expect(this.model.emitPresence()).toBe(true)
    }
    const life = this.model.life
    await this.queue(leaving, (reply) => {
      if (delay) {
        if (life === this.model.life) this.model.summary()
      } else this.presence()
      expect(reply).toEqual({})
    })
  }

  expire(ms: number) {
    this.server.clock.now += ms
    this.model.expire(ms)
  }

  async heartbeat() {
    const status = this.model.heartbeat("A")
    const reply = await this.server.beat(this.seats.A)
    expect(reply).toEqual(status === "ok" ? {} : { type: status, message: expect.any(String) })
  }

  async reload(fresh = true) {
    this.model.reload(fresh)
    await this.server.reload(fresh)
  }

  async loadCopy() {
    const entry = await freshPlugin()
    this.model.loadCopy()
    this.copies.push(await startRoom(this.model.now, undefined, `project-${this.copies.length}`, entry))
  }

  edit(name = "A", insert = "X") {
    return this.server.call("update", {
      ...this.seats[name],
      draftID: this.draftID,
      version: this.versions.at(-1),
      seq: ++this.seq,
      diff: { start: this.model.text.length, remove: 0, insert },
    })
  }

  // Hold the real storage acknowledgement after persist has removed the
  // document and committed the edit. Restore resumes the same request.
  async uncache(name = "A", insert = "X") {
    return this.request("edit", "save", name, insert)
  }

  async restore() {
    expect(this.model.saving).toBeDefined()
    await this.release()
  }

  async request(method: Method, delay?: "save" | "summary", name = "A", insert = "X") {
    const m = this.model
    const admitted = m.request(name)
    if (delay) this.gate = hold(this.server, delay)
    const reply =
      method === "edit"
        ? this.edit(name, insert)
        : this.server.call(method, { ...this.seats[name], draftID: this.draftID, version: "" })
    const seq = this.seq
    if (!admitted) {
      expect(await reply).toMatchObject({ type: "not_member" })
      return
    }
    const decide = () => {
      const status = m.reply(method, name)
      if (status === "accepted") {
        m.delaySave()
        m.uncache()
      }
      return status
    }
    if (delay) await this.gate?.waitForPause(reply)
    if (delay === "save") expect(decide()).toBe("accepted")
    await this.queue(reply, (value) => {
      const status = delay === "save" ? "accepted" : decide()
      if (status === "accepted") {
        const editors = m.restore()
        m.releaseSave(name, seq, insert)
        const ack = value as SummaryAck
        expect(ack).toMatchObject({ ...m.ack(), memberID: this.seats[name].memberID, seq })
        expect(ack.version).toBeString()
        expect(this.versions).not.toContain(ack.version)
        this.versions.push(ack.version)
        this.draft(ack, { ...m.view(), editors })
      } else if (status === "sent") {
        this.draft(value as Summary, m.view())
      } else if (status === "ops" || status === "snapshot") {
        const result = value as SummaryCatchUp
        const expected = m.snapshot()
        this.cursor(result, expected)
        expect(names(result.members)).toEqual(expected.members)
        expect("ops" in result).toBe(status === "ops")
        expect("summary" in result).toBe(status === "snapshot")
        if ("ops" in result) {
          expect(result.draftID).toBe(this.draftID)
          expect(result.version).toBe(this.versions[m.text.length])
          expect(names(result.editors)).toEqual(m.view().editors)
          expect(result.ops).toHaveLength(m.history.length)
          for (const [index, op] of result.ops.entries()) this.op(op, m.history[index], expected.life)
        } else this.draft(result.summary, expected.draft)
      } else expect(value).toMatchObject({ type: status })
    })
  }

  async release() {
    this.gate?.release()
    this.gate = undefined
    for (const finish of [...this.pending.splice(0), ...this.joins.splice(0)]) await finish()
  }

  async [Symbol.asyncDispose]() {
    this.gate?.release()
    await this.server.stop()
    for (const copy of this.copies) await copy.stop()
  }
}

async function start(draft = true, prompt?: (request: { text: string }) => Promise<void>) {
  const r = new Room(await startRoom(0, prompt ?? (async () => {})))
  await r.join("A")
  r.check()
  if (draft) await r.open("A")
  r.check()
  return r
}

test("another project loads while a committed save is uncached", async () => {
  await using r = await start()
  await r.join("B")
  await r.open("B")
  await r.request("edit")
  r.check()
  await r.uncache("B", "Y")
  r.check()
  await r.loadCopy()
  r.check()
  await r.join("C")
  r.check()
  await r.restore()
  r.check()
  await r.request("catchUp")
  r.check()
})

test.each(["fresh module", "cached entry"])("reload race with a held committed save (%s)", async (entry) => {
  await using r = await start()
  await r.join("B")
  r.check()
  await r.open("B")
  r.check()
  await r.uncache()
  r.check()
  await r.reload(entry === "fresh module")
  r.check()
  await r.join("C")
  r.check()
  await r.release()
  r.check()
  await r.request("catchUp")
  r.check()
})

test("lifetime reuse during a delayed cleanup read", async () => {
  await using r = await start()
  await r.leave("A", true)
  r.check()
  await r.join("C")
  r.check()
  r.expire(15_000)
  r.check()
  await r.release()
  r.check()
})

test.each(["fresh module", "cached entry"])(
  "an edit admitted before reload cannot restore history (%s)",
  async (entry) => {
    await using r = await start()
    await r.request("edit")
    r.check()
    const read = hold(r.server, "summary-v2")
    const pending = r.request("edit")
    await read.waitForPause(pending)
    await r.reload(entry === "fresh module")
    read.release()
    await pending
    r.check()
    await r.request("catchUp")
    r.check()
  },
)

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

test("an idle room forgets its empty cursor once the last leave drains", async () => {
  await using r = await start()
  await r.leave("A")
  r.check()
  r.model.forgetIdle()
  r.snapshot(await r.server.snapshot(r.id))
  r.check()
})

test("owner entries never exceed active rooms", () =>
  hegel.testAsync(async (tc) => {
    const server = await startRoom(0)
    const before = positions.size
    const active: Room[] = []
    try {
      for (const action of tc.draw(
        gs.arrays(gs.sampledFrom(["join", "leave", "expire", "unused"]), { minSize: 1, maxSize: 32 }),
      )) {
        if (action === "join") {
          const r = new Room(server)
          r.model.now = server.clock.now
          await r.join("A")
          r.check()
          active.push(r)
        } else if (action === "unused") {
          const r = new Room(server)
          r.snapshot(await server.snapshot(r.id))
          r.check()
        } else if (action === "expire") {
          server.clock.now += 15_000
          for (const r of active.splice(0)) {
            r.model.expire(15_000)
            r.snapshot(await server.snapshot(r.id))
            r.check()
          }
        } else if (active.length) {
          const [r] = active.splice(0, 1)
          await r.leave("A")
          r.check()
        }
        expect(positions.size - before).toBeLessThanOrEqual(active.length)
      }
    } finally {
      await server.stop()
    }
  }))

test("expiry between reload presence and join snapshot resets order again", async () => {
  await using r = await start()
  await r.reload()
  await r.join("C", true)
  r.check()
  r.expire(15_000)
  await r.release()
  r.check()
})

test("queued catch-up after expiry without a draft returns draft_sent", async () => {
  await using r = await start(false)
  await r.request("catchUp", "summary")
  await r.request("catchUp")
  r.expire(15_000)
  await r.release()
  r.check()
})

test("a successful retry commits silently if the last seat expires during the save", async () => {
  await using r = await start()
  const { storage } = r.server
  const { set } = storage
  storage.set = async () => {
    throw new Error("save failed")
  }
  await expect(r.edit()).rejects.toThrow("save failed")
  storage.set = set
  r.check()
  r.seq = 0
  await r.uncache()
  await r.request("catchUp")
  r.expire(15_000)
  await r.release()
  r.check()
})

test("Send rejects expiry during draft load without prompting or marking the draft sent", async () => {
  const prompts: string[] = []
  await using r = await start(true, async ({ text }) => {
    prompts.push(text)
  })
  await r.request("edit")
  r.check()
  // A failed write evicts the live draft, so Send must load the committed X.
  const { storage } = r.server
  const { set } = storage
  storage.set = async () => {
    throw new Error("save failed")
  }
  await expect(r.edit()).rejects.toThrow("save failed")
  storage.set = set
  await r.request("send", "summary")
  r.expire(15_000)
  await r.release()
  r.check()
  expect(prompts).toEqual([])
  const snapshot = await r.server.snapshot(r.id)
  r.snapshot(snapshot)
  expect(snapshot.summary?.sentBy).toBeUndefined()
})

const machine: hegel.stateful.StateMachine<Room> = {
  rules: {
    join: (_, r) => r.join(`C${++r.next}`),
    leave: (tc, r) => {
      const names = [...r.model.seats.keys()].filter((name) => name in r.seats)
      tc.assume(names.length > 0)
      return r.leave(tc.draw(gs.sampledFrom(names)))
    },
    heartbeat: (_, r) => r.heartbeat(),
    expire: async (tc, r) => {
      tc.assume(r.model.seats.size > 0)
      r.expire(tc.draw(gs.sampledFrom([5_000, 10_000, 14_999, 15_000])))
      if (!r.gate) r.snapshot(await r.server.snapshot(r.id))
    },
    reload: (tc, r) => {
      tc.assume(r.model.seats.size > 0)
      return r.reload(tc.draw(gs.booleans()))
    },
    loadCopy: (_, r) => r.loadCopy(),
    uncache: (tc, r) => {
      tc.assume(!r.gate && !r.model.sent && r.model.seats.has("A"))
      return r.uncache()
    },
    delayCleanup: (tc, r) => {
      // An expired but unswept seat can still keep the document cached, skipping the read.
      tc.assume(!r.gate && !r.model.sent && r.next === 0 && r.model.seats.has("A"))
      return r.leave("A", true)
    },
    restore: (tc, r) => {
      tc.assume(!!r.model.saving)
      return r.restore()
    },
    release: (tc, r) => {
      tc.assume(!!r.gate && !r.model.saving)
      return r.release()
    },
    catchUp: (_, r) => r.request("catchUp"),
    edit: (_, r) => r.request("edit"),
    send: (_, r) => r.request("send"),
    unused: async (_, r) => {
      const snapshot = await r.server.snapshot(freshRoom())
      expect(snapshot).toMatchObject({ lifetime: expect.any(String), order: 0, members: [] })
      expect(snapshot.summary).toBeUndefined()
    },
  },
  invariants: { outputs: { alwaysCheck: true, check: (_, r) => r.check() } },
}

test("server events and replies follow Lifetime.tla", () =>
  hegel.testAsync(async (tc) => {
    await using r = await start()
    await hegel.stateful.runAsync(tc, machine, r, { stepCount: 24 })
    await r.release()
    r.check()
  }))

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
    data: { room, lifetime, order: ++order, summary: { ...model.view, editors, logged: true }, ...(op && { op }) },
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
