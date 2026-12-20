import { EXPIRY_MS, type Presence, roster } from "../../../src/presence.ts"
import type { Cursor, Joined } from "../../../src/rpc.ts"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"
import { freshRoom, startRoom } from "./room.ts"

export type LifetimeQueueState = {
  readonly live: boolean
  readonly mapOn: boolean
  readonly q: number
  readonly mapCur: number
  readonly tailCur: number
  readonly lives: number
  readonly seenE: number
  readonly past: Set<number>
  readonly carried: boolean
  readonly dropped: number
  readonly kept: boolean
  readonly steps: number
}

type SummaryRegistry = {
  queue: Map<string, Promise<void>>
  empty: WeakMap<Map<string, unknown> | Promise<void>, Cursor>
  owners: Map<string, string>
}

const presence = () => Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")) as Presence
const registry = () => Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as SummaryRegistry

class LifetimeBinder {
  private readonly ids = new Map<string, number>()
  private readonly used = new Map<number, string>()

  bind(uuid: string | undefined, expected: number): number {
    if (!uuid) return 0
    const known = this.ids.get(uuid)
    if (known !== undefined) return known
    if (expected > 0 && !this.used.has(expected)) {
      this.ids.set(uuid, expected)
      this.used.set(expected, uuid)
      return expected
    }
    return -1
  }

  known(uuid: string | undefined): number {
    return uuid ? (this.ids.get(uuid) ?? -1) : 0
  }
}

type Gate = {
  entered: PromiseWithResolvers<void>
  release: PromiseWithResolvers<void>
  done: Promise<unknown>
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

function currentSeat(room: string) {
  const map = presence().get(room)
  if (!map) return undefined
  for (const entry of map.values()) {
    return { room, memberID: entry.member.memberID, secret: entry.secret }
  }
  return undefined
}

export function createLifetimeQueueAdapter(): ItfAdapter<LifetimeQueueState> {
  let server: Awaited<ReturnType<typeof startRoom>> | undefined
  let sweepFn: (() => void) | undefined
  let room = ""
  let memberSeq = 0
  let seenE = 0
  const binder = new LifetimeBinder()
  const pendingJobs: {
    kind: "leave" | "sweep" | "join" | "enqueue"
    pauseAt: "emit" | "locate" | "scan"
    gate: Gate
    chatHold?: PromiseWithResolvers<void>
  }[] = []
  let activeEmitGate: Gate | undefined
  let activeScanGate: Gate | undefined
  let activeLocateGate: Gate | undefined
  let nextChatHold: PromiseWithResolvers<void> | undefined
  const heldJoinSnapshots: PromiseWithResolvers<void>[] = []

  function requireServer() {
    if (!server) throw new Error("LifetimeQueue adapter not initialized")
    return server
  }

  function makeGate(): Gate {
    return {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
      done: Promise.resolve(),
    }
  }

  async function waitForQueueTailChange(prevTail: Promise<void> | undefined) {
    for (let i = 0; i < 64; i++) {
      if (registry().queue.get(room) !== prevTail) return
      await Promise.resolve()
    }
    throw new Error("Timed out waiting for queue tail to advance")
  }

  async function waitForHeadPaused() {
    const head = pendingJobs[0]
    if (!head) return
    await head.gate.entered.promise
    await flushMicrotasks(4)
  }

  function armHeadGate() {
    const head = pendingJobs[0]
    activeEmitGate = undefined
    activeScanGate = undefined
    activeLocateGate = undefined
    if (!head) return
    if (head.pauseAt === "scan") activeScanGate = head.gate
    else if (head.pauseAt === "locate") activeLocateGate = head.gate
    else activeEmitGate = head.gate
  }

  return {
    name: "LifetimeQueue",
    stateVar: "s",

    async init() {
      room = freshRoom()
      const origInterval = globalThis.setInterval
      sweepFn = undefined
      globalThis.setInterval = ((fn: () => void, ms?: number) => {
        if (!sweepFn) sweepFn = fn
        return origInterval(fn, ms)
      }) as typeof setInterval
      try {
        server = await startRoom(0, undefined, `queue-${room}`, undefined, {
          onEmit: async (name) => {
            if (name !== "presence" || !activeEmitGate) return
            const gate = activeEmitGate
            activeEmitGate = undefined
            gate.entered.resolve()
            await gate.release.promise
          },
          onLocate: async () => {
            if (!activeLocateGate) return
            const gate = activeLocateGate
            activeLocateGate = undefined
            gate.entered.resolve()
            await gate.release.promise
          },
        })
      } finally {
        globalThis.setInterval = origInterval
      }
      const origScan = server.storage.scan
      server.storage.scan = async (options) => {
        if (options.prefix.startsWith("chat/") && nextChatHold) {
          const hold = nextChatHold
          nextChatHold = undefined
          await hold.promise
        }
        if (options.prefix.startsWith("summary-v2/") && activeScanGate) {
          const gate = activeScanGate
          activeScanGate = undefined
          gate.entered.resolve()
          await gate.release.promise
        }
        return origScan(options)
      }
      await server.join(room, `M${++memberSeq}`)
      server.events.length = 0
    },

    async step(step: ItfStep<LifetimeQueueState>) {
      const srv = requireServer()
      const { action, model } = step
      switch (action) {
        case "":
          return

        case "Expire": {
          srv.clock.now += EXPIRY_MS
          return
        }

        case "Leave": {
          const seat = currentSeat(room)
          if (!seat) throw new Error("Leave called without active seat")
          const prevTail = registry().queue.get(room)
          const gate = makeGate()
          const pauseAt = pendingJobs.length === 0 ? ("emit" as const) : ("locate" as const)
          const job = { kind: "leave" as const, pauseAt, gate }
          pendingJobs.push(job)
          if (pendingJobs.length === 1) armHeadGate()
          gate.done = srv.leave(seat).catch(() => {})
          if (pendingJobs.length === 1) await waitForHeadPaused()
          else await waitForQueueTailChange(prevTail)
          const tailCur = registry().queue.get(room)
            ? registry().empty.get(registry().queue.get(room)!)?.lifetime
            : undefined
          if (seenE === 0 && tailCur) seenE = binder.bind(tailCur, model.seenE)
          return
        }

        case "Sweep": {
          if (!sweepFn) throw new Error("Missing sweep callback")
          const prevTail = registry().queue.get(room)
          const gate = makeGate()
          const pauseAt = pendingJobs.length === 0 ? ("emit" as const) : ("locate" as const)
          const job = { kind: "sweep" as const, pauseAt, gate }
          pendingJobs.push(job)
          if (pendingJobs.length === 1) armHeadGate()
          sweepFn()
          if (pendingJobs.length === 1) await waitForHeadPaused()
          else await waitForQueueTailChange(prevTail)
          const tailCur = registry().queue.get(room)
            ? registry().empty.get(registry().queue.get(room)!)?.lifetime
            : undefined
          seenE = binder.bind(tailCur, model.seenE)
          return
        }

        case "Join": {
          const prevTail = registry().queue.get(room)
          const gate = makeGate()
          // When q == 0, let join's announce register ownership and pause join's trailing snapshot
          // at storage.scan (after owners.set and before stamp). When q > 0, join's announce queues
          // behind the active head and pauses at locate (before stamp).
          const pauseAt = pendingJobs.length === 0 ? ("scan" as const) : ("locate" as const)
          const job: (typeof pendingJobs)[number] = { kind: "join", pauseAt, gate }
          pendingJobs.push(job)
          if (pendingJobs.length === 1) armHeadGate()
          gate.done = srv.join(room, `M${++memberSeq}`).catch(() => {})
          if (pendingJobs.length === 1) await waitForHeadPaused()
          else await waitForQueueTailChange(prevTail)
          seenE = 0
          return
        }

        case "Enqueue": {
          const prevTail = registry().queue.get(room)
          const gate = makeGate()
          const job = { kind: "enqueue" as const, pauseAt: "scan" as const, gate }
          pendingJobs.push(job)
          if (pendingJobs.length === 1) armHeadGate()
          gate.done = srv.snapshot(room).catch(() => {})
          if (pendingJobs.length === 1) await waitForHeadPaused()
          else await waitForQueueTailChange(prevTail)
          return
        }

        case "Drain": {
          const finished = pendingJobs.shift()
          if (!finished) throw new Error("Drain called with empty queue")
          // If the draining head already stamped on enqueue (q=0 Leave/Sweep paused at emit),
          // let the promoted Join/Leave/Sweep head stamp before pausing at emit so Drain crosses one stamp.
          if (!model.live && finished.pauseAt === "emit" && pendingJobs[0] && pendingJobs[0].kind !== "enqueue") {
            pendingJobs[0].pauseAt = "emit"
          }
          // Arm the next queued job's gate before releasing the current head so it pauses cleanly.
          armHeadGate()
          if (finished.kind === "join" && finished.pauseAt !== "scan" && pendingJobs.length > 0) {
            const hold = Promise.withResolvers<void>()
            nextChatHold = hold
            heldJoinSnapshots.push(hold)
          }
          finished.gate.release.resolve()
          if (finished.kind === "join" && finished.pauseAt !== "scan" && pendingJobs.length > 0) {
            await flushMicrotasks(12)
          } else {
            await finished.gate.done
          }
          if (pendingJobs.length > 0) await waitForHeadPaused()
          else await flushMicrotasks(8)

          if (!model.live) {
            const curMap = presence().get(room)
            const curTail = registry().queue.get(room)
            const mapUuid = curMap ? registry().empty.get(curMap)?.lifetime : undefined
            const tailUuid = curTail ? registry().empty.get(curTail)?.lifetime : undefined
            if (pendingJobs.length === 0 && !curMap) {
              seenE = 0
            } else if (seenE === 0) {
              seenE = binder.bind(mapUuid ?? tailUuid, model.seenE)
            }
          }
          return
        }

        default:
          throw new Error(`Unhandled LifetimeQueue action: ${action}`)
      }
    },

    projectModel(model: LifetimeQueueState) {
      return {
        live: model.live,
        mapOn: model.mapOn,
        q: model.q,
        mapCur: model.mapCur,
        tailCur: model.tailCur,
        seenE: model.seenE,
      }
    },

    projectCode(model: LifetimeQueueState) {
      const srv = requireServer()
      const map = presence().get(room)
      const tail = registry().queue.get(room)
      const live = roster(presence(), room, srv.clock.now).length > 0
      const mapOn = map !== undefined
      const mapUuid = map ? registry().empty.get(map)?.lifetime : undefined
      const tailUuid = tail ? registry().empty.get(tail)?.lifetime : undefined
      const mapCur = binder.bind(mapUuid, model.mapCur)
      const tailCur = binder.bind(tailUuid, model.tailCur)
      if (!live && seenE === 0 && model.seenE !== 0 && (mapCur > 0 || tailCur > 0)) {
        seenE = mapCur > 0 ? mapCur : tailCur
      }
      const q = tail ? pendingJobs.length : 0
      return {
        live,
        mapOn,
        q,
        mapCur,
        tailCur,
        seenE,
      }
    },

    async cleanup() {
      activeEmitGate = undefined
      activeScanGate = undefined
      activeLocateGate = undefined
      nextChatHold = undefined
      for (const hold of heldJoinSnapshots.splice(0)) hold.resolve()
      const jobs = pendingJobs.splice(0)
      for (const job of jobs) job.gate.release.resolve()
      await Promise.allSettled(jobs.map((j) => j.gate.done))
      if (server) {
        const seat = currentSeat(room)
        if (seat) await server.leave(seat)
        await server.stop()
        server = undefined
      }
    },
  }
}
