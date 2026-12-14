import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { beat, EXPIRY_MS, type Presence } from "../../src/presence.ts"
import type { Joined, PresenceEvent, SummaryCatchUp, SummaryEvent } from "../../src/rpc.ts"
import {
  type Owner,
  ownerAct,
  ownerInit,
  type Queue,
  type QueueAction,
  queueFields,
  queueInit,
  recordedAnnouncer,
} from "./support/lifetime-ref.ts"
import { freshPlugin, freshRoom, startRoom } from "./support/room.ts"

type Step =
  | "expire-one"
  | "expire-last"
  | "sweep"
  | "snapshot"
  | "reload-owner"
  | "reload-other"
  | "stop-owner"
  | "setup-owner"
  | "leave"
  | "depart"
  | "catch-up"
  | "save"
  | "join"

const steps: readonly Step[] = [
  "expire-one",
  "expire-last",
  "sweep",
  "snapshot",
  "reload-owner",
  "reload-other",
  "stop-owner",
  "setup-owner",
  "leave",
  "depart",
  "catch-up",
  "save",
  "join",
]
// Home serves every request to the room, so while it is down only time, sweeps and the other copy act.
const homeOnly: readonly Step[] = [
  "snapshot",
  "reload-owner",
  "stop-owner",
  "leave",
  "depart",
  "catch-up",
  "save",
  "join",
]

type Observed = {
  kind: "presence" | "summary" | "catchUp" | "snapshot"
  order: number
  life: string
  occ: boolean
  ops: number
  via: "home" | "other"
}

type Predicted = {
  kind: string
  order: number
  life: number
  occ: boolean
  ops: number
  via: string
}

class Binder {
  private readonly ids = new Map<string, number>()
  private readonly used = new Map<number, string>()

  /** Returns a mismatch. A new id for a life already bound is the deleted cursor kept. */
  check(life: string, expected: number): string | null {
    const known = this.ids.get(life)
    if (known === undefined) {
      const previous = this.used.get(expected)
      if (previous !== undefined) return `server lifetime is new, model reuses ${expected}`
      this.ids.set(life, expected)
      this.used.set(expected, life)
      return null
    }
    if (known !== expected) return `lifetime ${life.slice(0, 8)} is ${known}, model says ${expected}`
    return null
  }
}

// A snapshot can discard the live position while unswept seats still need cleanup.
function sessionAnnouncer(state: Owner) {
  return state.up.includes("home") ? "home" : "none"
}

function queueAct(state: Queue, action: QueueAction): Queue {
  return { ...state, ...queueFields(state, action) }
}

function reloadSweepOrder(message: string): never {
  throw new Error(message)
}

function drainedSweepLife(message: string): never {
  throw new Error(message)
}

function editorCleanupOrder(message: string): never {
  throw new Error(message)
}

function stoppedOwnerAnnounce(message: string): never {
  throw new Error(message)
}

function traceMismatch(message: string): never {
  throw new Error(message)
}

const presence = () => Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")) as Presence
const registry = () =>
  Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as {
    queue: Map<string, Promise<void> | undefined>
    positions: Map<string, { cursor: { lifetime: string; order: number } }>
  }

function predictedFrom(state: Owner): Predicted | null {
  if (state.out.kind === "none") return null
  return {
    kind: state.out.kind,
    order: state.out.order ?? 0,
    life: state.out.life ?? 0,
    occ: state.out.occ ?? false,
    ops: state.out.ops?.length ?? 0,
    via: state.out.via ?? "home",
  }
}

function showPredicted(events: Predicted[]): string {
  if (!events.length) return "(none)"
  return events.map((event) => `${event.kind} order ${event.order} life ${event.life} via ${event.via}`).join(", ")
}

function showObserved(events: Observed[]): string {
  if (!events.length) return "(none)"
  return events.map((event) => `${event.kind} order ${event.order}`).join(", ")
}

// Model mutants that the trace must reject: a sweep that never announces, or an order one ahead of the server.
async function runTrace(twoEditors: boolean, actions: readonly Step[], mutant?: "silent" | "order") {
  const original = globalThis.setInterval
  const sweeps = new Map<"home" | "other", () => void>()
  let current: "home" | "other" = "home"
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    if (!sweeps.has(current)) sweeps.set(current, fn)
    return original(fn, ms)
  }) as typeof setInterval
  const room = freshRoom()
  const home = await startRoom(0, undefined, `home-${room}`, await freshPlugin())
  current = "other"
  const other = await startRoom(0, undefined, `other-${room}`, await freshPlugin())
  const ownerLives = new Binder()
  const queueLives = new Binder()
  let owner = ownerInit()
  let queue = queueInit()
  let draftID = ""
  let version = ""
  let text = ""
  let homeUp = true
  const seats: { seat: Joined; editor: boolean }[] = []

  const fail = (kind: "reload" | "drained" | "cleanup" | "stopped" | "trace", detail: string): never => {
    const caught = ownerAct(owner, "CatchUp")
    const message = [
      detail,
      `server events ${showObserved(lastObserved)}`,
      `model events ${showPredicted(lastPredicted)}`,
      `model catch-up order ${caught.out.order ?? 0}`,
      `steps ${actions.join(" ")}`,
      `two editors ${twoEditors}`,
    ].join("; ")
    if (kind === "reload") reloadSweepOrder(message)
    if (kind === "drained") drainedSweepLife(message)
    if (kind === "cleanup") editorCleanupOrder(message)
    if (kind === "stopped") stoppedOwnerAnnounce(message)
    traceMismatch(message)
  }

  let lastObserved: Observed[] = []
  let lastPredicted: Predicted[] = []

  const liveSeats = () => {
    const map = presence().get(room)
    if (!map) return 0
    let count = 0
    for (const seat of map.values()) if (home.clock.now - seat.lastSeen < EXPIRY_MS) count++
    return count
  }

  const take = (): Observed[] => {
    const found: Observed[] = []
    for (const via of ["home", "other"] as const) {
      const server = via === "home" ? home : other
      for (const event of server.events.splice(0)) {
        if (event.name !== "presence" && event.name !== "summary") continue
        const data = event.data as PresenceEvent | SummaryEvent
        if (data.room !== room) continue
        const members = "members" in data ? data.members.length : liveSeats()
        const op = "op" in data && data.op !== undefined
        found.push({
          kind: event.name,
          order: data.order,
          life: data.lifetime,
          occ: members > 0,
          ops: op ? 1 : 0,
          via,
        })
      }
    }
    return found
  }

  const compareOccupied = (observed: Observed[], predicted: Predicted[]) => {
    lastObserved = observed
    lastPredicted = predicted
    const cleanup = observed.at(-1)
    const modelEvent = predicted.at(-1)
    if (
      cleanup?.kind === "summary" &&
      cleanup.occ &&
      observed.length === predicted.length + 1 &&
      modelEvent?.kind === "presence"
    ) {
      fail(
        "cleanup",
        `with two editors, expiring one: server presence order ${observed[0]?.order} and editor cleanup order ${cleanup.order}, model predicts catch-up at ${modelEvent.order}`,
      )
    }
    if (!homeUp && observed.length > predicted.length) {
      const emitted = observed.map((event) => `${event.kind} order ${event.order} via ${event.via}`).join(", ")
      const order = registry().positions.get(room)?.cursor.order
      fail(
        "stopped",
        `while home is down, a sweep emits ${emitted} (server position at order ${order}); model predicts ${predicted.length} events`,
      )
    }
    if (observed.length > predicted.length && owner.oOrder === 0 && observed.some((event) => event.order === 1)) {
      const serverOrder = observed.find((event) => event.kind === "presence")?.order ?? observed[0]?.order
      const caught = registry().positions.get(room)?.cursor.order
      fail(
        "reload",
        `after reload, a foreign sweep emits presence and catch-up at order ${serverOrder}, model predicts ${owner.oOrder} (catch-up ${caught})`,
      )
    }
    if (observed.length !== predicted.length) {
      fail("trace", `event count server ${observed.length} model ${predicted.length}`)
    }
    for (const [index, event] of observed.entries()) {
      const model = predicted[index]
      if (!model) fail("trace", "missing model event")
      const life = ownerLives.check(event.life, model.life)
      if (life) fail("trace", life)
      if (
        event.kind !== model.kind ||
        event.order !== model.order ||
        event.occ !== model.occ ||
        event.via !== model.via
      ) {
        fail(
          "trace",
          `field ${event.kind} order ${event.order} occ ${event.occ} via ${event.via} vs ${model.kind} order ${model.order} occ ${model.occ} via ${model.via}`,
        )
      }
      if (event.kind === "catchUp" && event.ops !== model.ops) fail("trace", `ops ${event.ops} vs ${model.ops}`)
    }
  }

  const drain = async () => {
    await registry().queue.get(room)
    await Promise.resolve()
  }

  const voiced = (): Predicted[] => {
    const predicted: Predicted[] = []
    if (owner.job !== "none") {
      owner = ownerAct(owner, "Announce")
      const event = predictedFrom(owner)
      if (event) predicted.push(event)
    }
    if (owner.clean !== "none") {
      owner = ownerAct(owner, "Cleanup")
      const event = predictedFrom(owner)
      if (event) predicted.push(event)
    }
    return predicted
  }

  const announce = (action: "Join" | "Leave", dropEditors = 0) => {
    owner = ownerAct(owner, action, "home", recordedAnnouncer, true, dropEditors)
    return voiced()
  }

  try {
    const joined = async (name: string, editor: boolean) => {
      const seat = await home.join(room, name)
      seats.push({ seat, editor })
      if (editor) {
        const opened = (await home.call("open", seat)) as { draftID: string; version: string }
        draftID = opened.draftID
        version = opened.version
      }
      return seat
    }
    await joined("A", true)
    await joined("B", twoEditors)
    const edited = (await home.call("update", {
      ...seats[0].seat,
      draftID,
      version,
      diff: { start: 0, remove: 0, insert: "X" },
    })) as { version: string }
    version = edited.version
    text = "X"
    home.events.length = 0
    other.events.length = 0
    const cursor = registry().positions.get(room)?.cursor
    if (!cursor) throw new Error("setup left no position")
    if (twoEditors && cursor.order !== 5) throw new Error(`setup order ${cursor.order}`)
    const order = cursor.order + (mutant === "order" ? 1 : 0)
    owner = {
      ...owner,
      editors: twoEditors ? 2 : 1,
      seated: twoEditors ? 2 : 1,
      pos: { ...owner.pos, order },
      oOrder: order,
    }
    ownerLives.check(cursor.lifetime, owner.pos.life)

    for (const action of actions) {
      lastObserved = []
      lastPredicted = []
      if (action === "setup-owner" ? homeUp : !homeUp && homeOnly.includes(action)) continue
      if (action === "expire-one") {
        const survivor = seats.find((seat) => seat.editor) ?? seats[0]
        home.clock.now += 10_000
        other.clock.now = home.clock.now
        // Heartbeats are not model steps. This one only picks the seat that survives, even while home is down.
        if (survivor) beat(presence(), survivor.seat, home.clock.now)
        home.clock.now += EXPIRY_MS - 1
        other.clock.now = home.clock.now
        const map = presence().get(room)
        const stale = seats.filter((seat) => {
          const entry = map?.get(seat.seat.memberID)
          return entry !== undefined && home.clock.now - entry.lastSeen >= EXPIRY_MS
        })
        for (const seat of stale) {
          if (owner.live === 0) break
          owner = ownerAct(owner, "Expire", "home", recordedAnnouncer, true, seat.editor ? 1 : 0)
        }
        sweeps.get("other")?.()
        await drain()
        const predicted: Predicted[] = []
        if (stale.length > 0) {
          owner = ownerAct(owner, "Sweep", "other", sessionAnnouncer, mutant !== "silent")
          predicted.push(...voiced())
        }
        compareOccupied(take(), predicted)
      } else if (action === "expire-last") {
        home.clock.now += EXPIRY_MS
        other.clock.now = home.clock.now
        while (owner.live > 0) owner = ownerAct(owner, "Expire")
        if (queue.live) queue = queueAct(queue, "Expire")
        compareOccupied(take(), [])
      } else if (action === "sweep") {
        const before = queue.seenE
        const mapCursor = queue.mapCur
        sweeps.get("other")?.()
        await drain()
        const observed = take()
        if (owner.phys > owner.live) owner = ownerAct(owner, "Sweep", "other", sessionAnnouncer, mutant !== "silent")
        const predicted = voiced()
        if (!queue.live && queue.mapOn) queue = queueAct(queue, "Sweep")
        if (!owner.live && observed[0]) {
          lastObserved = observed
          const reused = queueLives.check(observed[0].life, queue.seenE || queue.lives)
          if (reused && mapCursor !== 0 && queue.seenE === before) {
            fail(
              "drained",
              `after the last seat expires and the empty snapshot drains, sweep starts a fresh lifetime at order ${observed[0].order}; model keeps the deleted cursor (${reused})`,
            )
          }
          if (reused) fail("drained", `empty sweep lifetime: ${reused}`)
        }
        if (queue.q > 0) queue = queueAct(queue, "Drain")
        if (owner.live > 0) compareOccupied(observed, predicted)
      } else if (action === "snapshot") {
        const reply = await home.snapshot(room)
        await drain()
        if ((reply.members?.length ?? 0) === 0 && reply.lifetime) {
          if (queue.live) queue = queueAct(queue, "Expire")
          if (!presence().get(room) && queue.mapOn && queue.q < 2) {
            queue = queueAct(queue, "Sweep")
            if (queue.q > 0) queue = queueAct(queue, "Drain")
          }
          if (queue.q < 2) queue = queueAct(queue, "Enqueue")
          if (queue.q > 0) queue = queueAct(queue, "Drain")
          const reported = queue.seenE !== 0 ? queue.seenE : queue.lives
          const reused = reported === 0 ? "model has no empty cursor" : queueLives.check(reply.lifetime, reported)
          if (reused) fail("drained", reused)
          if ((reply.order ?? 0) !== 0) fail("trace", `empty snapshot order ${reply.order}`)
          if (owner.live === 0 && owner.job === "none" && owner.clean === "none") owner = ownerAct(owner, "Snapshot")
        }
      } else if (action === "reload-owner") {
        sweeps.delete("home")
        current = "home"
        await home.reload()
        owner = ownerAct(owner, "Stop", "home")
        owner = ownerAct(owner, "Setup", "home")
        compareOccupied(take(), [])
      } else if (action === "reload-other") {
        sweeps.delete("other")
        current = "other"
        await other.reload()
        owner = ownerAct(owner, "Stop", "other")
        owner = ownerAct(owner, "Setup", "other")
        compareOccupied(take(), [])
      } else if (action === "stop-owner") {
        sweeps.delete("home")
        await home.stop()
        homeUp = false
        owner = ownerAct(owner, "Stop", "home")
        compareOccupied(take(), [])
      } else if (action === "setup-owner") {
        current = "home"
        await home.start()
        homeUp = true
        owner = ownerAct(owner, "Setup", "home")
        compareOccupied(take(), [])
      } else if (action === "leave" || action === "depart") {
        const leaving = action === "depart" ? [...seats] : seats.slice(-1)
        const predicted: Predicted[] = []
        const observed: Observed[] = []
        for (const seat of leaving) {
          if (liveSeats() === 0) break
          if (!presence().get(room)?.has(seat.seat.memberID)) continue
          await home.leave(seat.seat)
          await drain()
          observed.push(...take())
          if (owner.live > 0) predicted.push(...announce("Leave", seat.editor ? 1 : 0))
        }
        compareOccupied(observed, owner.live > 0 || predicted.length ? predicted : [])
      } else if (action === "catch-up") {
        const seat = seats.find((item) => liveSeats() > 0 && item.editor) ?? seats[0]
        if (!seat || liveSeats() === 0 || !draftID) continue
        const reply = (await home.call("catchUp", { ...seat.seat, draftID, version: "" })) as SummaryCatchUp & {
          ops?: unknown[]
          type?: string
        }
        if (!reply || typeof reply.order !== "number" || !reply.lifetime) continue
        owner = ownerAct(owner, "CatchUp")
        const event: Observed = {
          kind: "catchUp",
          order: reply.order,
          life: reply.lifetime,
          occ: (reply.members?.length ?? 0) > 0,
          ops: reply.ops?.length ?? 0,
          via: "home",
        }
        const model = predictedFrom(owner)
        compareOccupied([event], model ? [model] : [])
      } else if (action === "save") {
        if (owner.version >= 2 || owner.held || owner.live === 0 || !draftID) continue
        const seat = seats[0]
        if (!seat || liveSeats() === 0) continue
        const reply = (await home.call("update", {
          ...seat.seat,
          draftID,
          version,
          diff: { start: [...text].join("").length, remove: 0, insert: "Y" },
        })) as { version?: string; type?: string }
        await drain()
        if (!reply.version) continue
        version = reply.version
        text += "Y"
        owner = ownerAct(owner, "AdmitEdit")
        owner = ownerAct(owner, "ReleaseSave")
        compareOccupied(take(), predictedFrom(owner) ? [predictedFrom(owner) as Predicted] : [])
      } else if (action === "join") {
        if (owner.live >= 2 || liveSeats() >= 2) continue
        const seat = await home.join(room, "C")
        await drain()
        seats.push({ seat, editor: false })
        if (owner.live < 2) compareOccupied(take(), announce("Join"))
      } else {
        const _never: never = action
        return _never
      }
    }
  } finally {
    globalThis.setInterval = original
    await home.stop()
    await other.stop()
  }
}

test("a foreign sweep after reload emits presence and catch-up at order 1", async () => {
  await runTrace(false, ["reload-owner", "expire-one", "catch-up"])
})

test("a sweep while home is down announces nothing, and catch-up after setup reports order 0", async () => {
  await runTrace(false, ["stop-owner", "expire-one", "setup-owner", "catch-up"])
})

test("a sweep after the empty snapshot drains starts a fresh lifetime", async () => {
  await runTrace(false, ["expire-last", "snapshot", "sweep"])
})

test("expiring one of two editors emits presence at 6 and the editor summary at 7", async () => {
  await runTrace(true, ["expire-one", "catch-up"])
})

test("a sweep that does not announce misses the presence the server emits", async () => {
  await expect(runTrace(false, ["reload-owner", "expire-one"], "silent")).rejects.toThrow(/order 1/)
})

test("a model one order ahead of the server fails the field comparison", async () => {
  await expect(runTrace(false, ["expire-one"], "order")).rejects.toThrow(/field presence order/)
})

test("recorded lifetime traces match the spec", async () => {
  await hegel.testAsync(
    async (tc) => {
      const twoEditors = tc.draw(gs.booleans(), "two editors")
      const actions = tc.draw(gs.arrays(gs.sampledFrom(steps), { maxSize: 5 }), "steps")
      await runTrace(twoEditors, actions)
    },
    { seed: 434n, reportMultipleFailures: true, database: { kind: "disabled" }, testCases: 200 },
  )
})
