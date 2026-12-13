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
} from "../../src/rpc.ts"
import { Lifetime, type Method, type Stamp } from "./support/lifetime-model.ts"
import { freshRoom, startRoom } from "./support/room.ts"

type Server = Awaited<ReturnType<typeof startRoom>>
const names = (members: readonly Member[]) => members.map((m) => m.name)
const positions: Map<string, unknown> = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")).positions

function hold(server: Server, where: "save" | "summary" | "chat") {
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
  version = ""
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
        expect(summary.text).toBe(event.text)
        expect(op?.seq).toBe(event.seq)
        expect(!!op).toBe(event.seq !== undefined)
      }
    }
  }

  snapshot(reply: Snapshot) {
    const expected = this.model.snapshot()
    this.cursor(reply, expected)
    expect(names(reply.members)).toEqual(expected.members)
    expect(reply.summary?.text).toBe(expected.text)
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
    expect(result.text).toBe(this.model.text)
    expect(names(result.editors)).toEqual([...this.model.editors])
  }

  async leave(name: string, delay = false) {
    this.model.leave(name)
    if (delay) this.gate = hold(this.server, "summary")
    const leaving = this.server.leave(this.seats[name])
    if (delay) {
      await this.gate?.waitForPause(leaving)
      expect(this.model.emitPresence()).toBe(true)
    }
    await this.queue(leaving, (reply) => {
      if (delay) this.model.summary()
      else this.presence()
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
    this.model.reload()
    await this.server.reload(fresh)
  }

  edit() {
    return this.server.call("update", {
      ...this.seats.A,
      draftID: this.draftID,
      version: this.version,
      seq: ++this.seq,
      diff: { start: this.model.text.length, remove: 0, insert: "X" },
    })
  }

  async request(method: Method, delay?: "save" | "summary") {
    const m = this.model
    const admitted = m.request("A")
    if (delay) this.gate = hold(this.server, delay)
    const reply =
      method === "edit"
        ? this.edit()
        : this.server.call(method, {
            ...this.seats.A,
            draftID: this.draftID,
            version: "",
          })
    if (!admitted) {
      expect(await reply).toMatchObject({ type: "not_member" })
      return
    }
    if (delay === "save") expect(m.reply("edit", "A")).toBe("accepted")
    if (delay) await this.gate?.waitForPause(reply)
    await this.queue(reply, (value) => {
      const status = delay === "save" ? "accepted" : m.reply(method, "A")
      if (status === "accepted") {
        m.releaseSave()
        expect(value).toMatchObject(m.ack())
        this.version = (value as SummaryAck).version
      } else if (status === "sent") {
        expect(value).toMatchObject({ sentBy: { name: "A" }, text: m.text })
      } else if (status === "ops" || status === "snapshot") {
        const result = value as SummaryCatchUp
        this.cursor(result, m.stamp())
        expect(names(result.members)).toEqual([...m.seats.keys()])
        expect("ops" in result ? "ops" : "snapshot").toBe(status)
        if ("ops" in result) expect(result.ops.map((op) => op.seq)).toEqual(m.history)
        else expect(result.summary.text).toBe(m.text)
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

test.each(["fresh module", "cached entry"])("reload race with a held committed save (%s)", async (entry) => {
  await using r = await start()
  await r.join("B")
  r.check()
  await r.open("B")
  r.check()
  await r.request("edit", "save")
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
    const pending = r.request("edit")
    // Let the queued request read the live document, then stop before it checks the roster.
    await Promise.resolve()
    await r.reload(entry === "fresh module")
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
  await r.request("edit", "save")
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
    delaySave: (tc, r) => {
      tc.assume(!r.gate && !r.model.sent && r.model.seats.has("A"))
      return r.request("edit", "save")
    },
    delayCleanup: (tc, r) => {
      // An expired but unswept seat can still keep the document cached, skipping the read.
      tc.assume(!r.gate && !r.model.sent && r.next === 0 && r.model.seats.has("A"))
      return r.leave("A", true)
    },
    release: (tc, r) => {
      tc.assume(!!r.gate)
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
