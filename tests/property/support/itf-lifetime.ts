import { authenticate, EXPIRY_MS, expire, join, leave, type Presence, roster, type Seat } from "../../../src/presence.ts"
import type {
  Cursor,
  PresenceEvent,
  SummaryAck,
  SummaryCatchUp,
  SummaryEvent,
  SummaryOp,
} from "../../../src/rpc.ts"
import { serial } from "../../../src/summary-draft.ts"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"
import { freshPlugin, freshRoom, startRoom } from "./room.ts"

type LifetimeOpModel = {
  readonly version: number
  readonly previousVersion: number
  readonly source: number
}

export type LifetimeState = {
  readonly seats: Set<string>
  readonly fresh: Set<string>
  readonly life: number
  readonly order: number
  readonly issued: number
  readonly history: readonly LifetimeOpModel[]
  readonly pending: boolean
  readonly joining: { readonly stage: string; readonly expected: number; readonly sent: number }
  readonly method: string
  readonly phase: string
  readonly saving: number
  readonly version: number
  readonly output: {
    readonly kind: string
    readonly at: { readonly lifetime: number; readonly order: number }
    readonly members: Set<string>
    readonly source: number
    readonly status: string
    readonly ops: readonly LifetimeOpModel[]
    readonly version: number
  }
  readonly changes: number
  readonly implementation: number
  readonly document: number
  readonly recorded: number
  readonly cache: string
  readonly preserved: boolean
}

type SummaryRegistry = {
  queue: Map<string, Promise<void>>
  positions: Map<string, { cursor: Cursor }>
  setups: Map<
    string,
    {
      act(method: "open" | "update" | "send" | "catchUp", request: unknown, seat: Seat): Promise<unknown>
    }
  >
  sweeps: Map<string, (room: string) => Promise<void>>
}

type Gate = {
  entered: PromiseWithResolvers<void>
  release: PromiseWithResolvers<void>
}

const presence = () => Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")) as Presence
const registry = () => Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as SummaryRegistry

function makeGate(): Gate {
  return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

class LifetimeBinder {
  private readonly ids = new Map<string, number>()
  private readonly used = new Map<number, string>()

  bind(uuid: string | undefined, expected: number, allowFreshDrainedEmpty = false): number {
    if (!uuid) return 0
    const known = this.ids.get(uuid)
    if (known !== undefined) return known
    if (expected > 0 && (!this.used.has(expected) || allowFreshDrainedEmpty)) {
      this.ids.set(uuid, expected)
      if (!this.used.has(expected)) this.used.set(expected, uuid)
      return expected
    }
    return -1
  }
}

type ObservedOutput = {
  kind: string
  at: { lifetime: number; order: number }
  members: string[]
  status: string
  ops: { version: number; previousVersion: number; source: number }[]
  version: number
}

const NO_OUTPUT: ObservedOutput = {
  kind: "none",
  at: { lifetime: 0, order: 0 },
  members: [],
  status: "none",
  ops: [],
  version: 0,
}

export function createLifetimeAdapter(): ItfAdapter<LifetimeState> {
  let server: Awaited<ReturnType<typeof startRoom>> | undefined
  let room = ""
  let directory = ""
  let draftID = ""
  const seats = new Map<string, { room: string; memberID: string; secret: string }>()
  const copies: Awaited<ReturnType<typeof startRoom>>[] = []
  const versions: string[] = [""]
  const binder = new LifetimeBinder()
  let seq = 0
  let initialOrderOffset = 0
  let lastOutput: ObservedOutput = NO_OUTPUT

  let saveSetWait: Gate | undefined
  let activeSaveGate: Gate | undefined
  let saveDone: Promise<unknown> | undefined
  let reqSeat: Seat | undefined
  let reqAck: SummaryAck | undefined

  function requireServer() {
    if (!server) throw new Error("Lifetime adapter not initialized")
    return server
  }

  function isDrainedEmpty(model: LifetimeState): boolean {
    return model.seats.size === 0 && !presence().has(room) && !registry().queue.has(room)
  }

  function orderForModel(actualOrder: number, modelLife: number): number {
    return modelLife === 1 ? actualOrder + initialOrderOffset : actualOrder
  }

  function versionIndex(ver: string): number {
    const idx = versions.indexOf(ver)
    return idx >= 0 ? idx : -1
  }

  function recordVersion(ver: string): number {
    const existing = versions.indexOf(ver)
    if (existing >= 0) return existing
    versions.push(ver)
    return versions.length - 1
  }

  function mapOps(ops: readonly SummaryOp[] | undefined, sourceLife: number) {
    if (!ops) return []
    return ops.map((op) => ({
      version: recordVersion(op.version),
      previousVersion: versionIndex(op.previousVersion),
      source: sourceLife,
    }))
  }

  function installStorageHooks(srv: Awaited<ReturnType<typeof startRoom>>) {
    const origSet = srv.storage.set
    srv.storage.set = async (key, value) => {
      await origSet(key, value)
      if (key.startsWith("summary/") && saveSetWait) {
        const gate = saveSetWait
        saveSetWait = undefined
        gate.entered.resolve()
        await gate.release.promise
      }
    }
  }

  function currentRosterNames(srv: Awaited<ReturnType<typeof startRoom>>): string[] {
    return roster(presence(), room, srv.clock.now)
      .map((m) => m.name)
      .sort()
  }

  async function drainQueue() {
    await registry().queue.get(room)
    await flushMicrotasks(6)
  }

  function armSaveGate(): Gate {
    const gate = makeGate()
    saveSetWait = gate
    activeSaveGate = gate
    return gate
  }

  function startEditCall(srv: Awaited<ReturnType<typeof startRoom>>, textLen: number) {
    const seatA = seats.get("A")
    if (!seatA) throw new Error("Missing seat A for edit")
    return srv.call("update", {
      ...seatA,
      draftID,
      version: versions.at(-1),
      seq: ++seq,
      diff: { start: textLen, remove: 0, insert: "Y" },
    })
  }

  return {
    name: "Lifetime",
    stateVar: "s",

    async init(step: ItfStep<LifetimeState>) {
      room = freshRoom()
      directory = `life-${room}`
      const initialMembers = [...step.model.seats].sort()
      server = await startRoom(0, undefined, directory, await freshPlugin())
      installStorageHooks(server)

      // Seed an empty draft with zero editors so Lifetime.qnt (which omits editor cleanup)
      // starts with an open draft and empty editors set.
      const seeder = await server.join(room, "Seed")
      const opened = (await server.call("open", seeder)) as { draftID: string; version: string }
      draftID = opened.draftID
      await server.leave(seeder)
      await drainQueue()

      // Build life = 1 with version 1 ("X") and matching order.
      // With editors = {} and 1 edit, {A, B} reaches order 5 directly; {A} has even parity (order 4),
      // so initialOrderOffset = 1 aligns life 1 and resets to 0 on any turnover.
      const seatA = await server.join(room, "A")
      seats.set("A", { room, memberID: seatA.memberID, secret: seatA.secret })
      if (initialMembers.includes("B")) {
        const seatB = await server.join(room, "B")
        seats.set("B", { room, memberID: seatB.memberID, secret: seatB.secret })
        initialOrderOffset = 0
      } else {
        initialOrderOffset = 1
      }
      const filler = await server.join(room, "Filler")
      await server.leave(filler)
      const edit1 = (await server.call("update", {
        ...seats.get("A")!,
        draftID,
        version: "",
        seq: ++seq,
        diff: { start: 0, remove: 0, insert: "X" },
      })) as SummaryAck
      recordVersion(edit1.version)
      await drainQueue()
      server.events.length = 0

      const pos = registry().positions.get(room)
      if (!pos) throw new Error("Setup left no room position")
      binder.bind(pos.cursor.lifetime, 1)
      lastOutput = NO_OUTPUT
    },

    async step(step: ItfStep<LifetimeState>) {
      const srv = requireServer()
      const { action, picks, prevModel, model } = step
      if (!prevModel) throw new Error("Missing prevModel")
      if (action === "" || action === "Restore") return
      if (action === "Step" && prevModel.cache === "live" && model.cache === "uncached") return
      lastOutput = NO_OUTPUT

      switch (action) {
        case "Join": {
          // Ensure C has a strictly larger lastSeen than any currently non-fresh seat without expiring live seats.
          const map = presence().get(room)
          let maxNonFresh = -1
          for (const entry of map?.values() ?? []) {
            if (!prevModel.fresh.has(entry.member.name)) maxNonFresh = Math.max(maxNonFresh, entry.lastSeen)
          }
          if (maxNonFresh >= srv.clock.now) srv.clock.now = maxNonFresh + 1_000
          const created = join(presence(), room, "C", srv.clock.now)
          seats.set("C", { room, memberID: created.member.memberID, secret: created.secret })
          return
        }

        case "Leave": {
          const m = picks.m as string
          const seat = seats.get(m)
          if (!seat) throw new Error(`Leave called for unknown seat ${m}`)
          leave(presence(), seat)
          return
        }

        case "Heartbeat": {
          const map = presence().get(room)
          let maxNonFresh = -1
          for (const entry of map?.values() ?? []) {
            if (!prevModel.fresh.has(entry.member.name)) maxNonFresh = Math.max(maxNonFresh, entry.lastSeen)
          }
          if (maxNonFresh >= srv.clock.now) srv.clock.now = maxNonFresh + 1_000
          const seatA = seats.get("A")
          if (!seatA) throw new Error("Heartbeat called without seat A")
          const reply = await srv.beat(seatA)
          if ("type" in (reply as object)) throw new Error(`Heartbeat failed: ${JSON.stringify(reply)}`)
          return
        }

        case "Expire": {
          const remaining = picks.remaining as Set<string>
          if (remaining.size === 0) {
            srv.clock.now += EXPIRY_MS
          } else if (remaining.size < prevModel.seats.size) {
            const map = presence().get(room)
            let maxDropped = -1
            for (const entry of map?.values() ?? []) {
              if (!remaining.has(entry.member.name)) maxDropped = Math.max(maxDropped, entry.lastSeen)
            }
            if (maxDropped >= 0) srv.clock.now = Math.max(srv.clock.now, maxDropped + EXPIRY_MS)
          }
          return
        }

        case "Reload": {
          await srv.reload(true)
          return
        }

        case "ForgetIdle": {
          if (presence().has(room)) expire(presence(), srv.clock.now)
          await drainQueue()
          return
        }

        case "EmitPresence": {
          const announce = registry().sweeps.get(directory)
          if (!announce) throw new Error("Missing registered announce callback")
          await announce(room)
          const ev = srv.events.splice(0).find((e) => e.name === "presence")
          if (!ev) throw new Error("Expected presence event on EmitPresence")
          const data = ev.data as PresenceEvent
          const lifeNum = binder.bind(data.lifetime, model.output.at.lifetime, isDrainedEmpty(model))
          lastOutput = {
            kind: "presence",
            at: { lifetime: lifeNum, order: orderForModel(data.order, model.life) },
            members: data.members.map((m) => m.name).sort(),
            status: "event",
            ops: [],
            version: model.version,
          }
          return
        }

        case "JoinReply": {
          const snap = await srv.snapshot(room)
          const lifeNum = binder.bind(snap.lifetime, model.output.at.lifetime, isDrainedEmpty(model))
          lastOutput = {
            kind: "join",
            at: { lifetime: lifeNum, order: orderForModel(snap.order, model.life) },
            members: snap.members.map((m) => m.name).sort(),
            status: "snapshot",
            ops: [],
            version: snap.summary ? versionIndex(snap.summary.version) : 0,
          }
          return
        }

        case "DelaySave": {
          const gate = armSaveGate()
          saveDone = startEditCall(srv, prevModel.version)
          await gate.entered.promise
          return
        }

        case "LoadCopy": {
          const entry = await freshPlugin()
          const copy = await startRoom(srv.clock.now, undefined, `copy-${room}-${copies.length}`, entry)
          copies.push(copy)
          return
        }

        case "Restore":
          return

        case "Step": {
          if (prevModel.cache === "live" && model.cache === "uncached") return
          if (prevModel.cache === "restored" && model.cache === "live") {
            if (activeSaveGate) {
              const g = activeSaveGate
              activeSaveGate = undefined
              saveSetWait = undefined
              g.release.resolve()
            }
            if (saveDone) {
              const ack = (await saveDone) as SummaryAck
              if (ack && "version" in ack) recordVersion(ack.version)
              if (prevModel.phase === "saving") reqAck = ack
              saveDone = undefined
            }
            const ev = srv.events.splice(0).find((e) => e.name === "summary")
            if (ev) {
              const data = ev.data as SummaryEvent
              const lifeNum = binder.bind(data.lifetime, model.output.at.lifetime)
              if (data.summary.version) recordVersion(data.summary.version)
              lastOutput = {
                kind: "summary",
                at: { lifetime: lifeNum, order: orderForModel(data.order, model.life) },
                members: currentRosterNames(srv),
                status: "event",
                ops: data.op ? mapOps([data.op], lifeNum) : [],
                version: versionIndex(data.summary.version),
              }
            }
            return
          }
          throw new Error(`Unexpected Step transition: ${prevModel.cache} -> ${model.cache}`)
        }

        case "Request": {
          // Authenticate seat A while it is live at request admission (matching src/summary-draft.ts:1185).
          const seatA = seats.get("A")
          if (!seatA) throw new Error("Request called without seat A")
          reqSeat = authenticate(presence(), seatA, srv.clock.now)
          if (!reqSeat) throw new Error("Seat A failed admission authentication at Request")
          reqAck = undefined
          return
        }

        case "Authenticate":
        case "Dequeue":
        case "ReadRoster":
          return

        case "EmitReply": {
          const kind = prevModel.method
          const seatA = seats.get("A")
          if (!seatA || !reqSeat) throw new Error("EmitReply without admitted request")
          const liveNow = authenticate(presence(), seatA, srv.clock.now) !== undefined
          if (kind === "edit") {
            if (model.phase === "saving") {
              const gate = armSaveGate()
              saveDone = startEditCall(srv, prevModel.version)
              await gate.entered.promise
              const pos = registry().positions.get(room)
              const lifeNum = binder.bind(pos?.cursor.lifetime, model.output.at.lifetime)
              lastOutput = {
                kind: "edit",
                at: { lifetime: lifeNum, order: orderForModel(pos?.cursor.order ?? 0, model.life) },
                members: currentRosterNames(srv),
                status: "accepted",
                ops: [],
                version: model.version,
              }
              return
            }
            // Rejected edit (A departed or expired after Request admission).
            const home = registry().setups.get(directory)
            if (!home) throw new Error("Missing home setup")
            const reqPayload = {
              ...seatA,
              draftID,
              version: versions.at(-1),
              seq: ++seq,
              diff: { start: prevModel.version, remove: 0, insert: "Y" },
            }
            const res = liveNow
              ? await srv.call("update", reqPayload)
              : await serial(room, () => home.act("update", reqPayload, reqSeat!))
            const status = typeof res === "string" ? res : ((res as { type?: string }).type ?? "unknown")
            const snap = await srv.snapshot(room)
            const lifeNum = binder.bind(snap.lifetime, model.output.at.lifetime, isDrainedEmpty(model))
            lastOutput = {
              kind: "edit",
              at: { lifetime: lifeNum, order: orderForModel(snap.order, model.life) },
              members: snap.members.map((m) => m.name).sort(),
              status,
              ops: [],
              version: snap.summary ? versionIndex(snap.summary.version) : 0,
            }
            return
          }

          // catchUp
          const reqPayload = { ...seatA, draftID, version: "" }
          const home = registry().setups.get(directory)
          if (!home) throw new Error("Missing home setup")
          const res = liveNow
            ? await srv.call("catchUp", reqPayload)
            : await serial(room, () => home.act("catchUp", reqPayload, reqSeat!))
          if (typeof res === "string" || (typeof res === "object" && res !== null && "type" in res)) {
            const status = typeof res === "string" ? res : (res as { type: string }).type
            const snap = await srv.snapshot(room)
            const lifeNum = binder.bind(snap.lifetime, model.output.at.lifetime, isDrainedEmpty(model))
            lastOutput = {
              kind: "catchUp",
              at: { lifetime: lifeNum, order: orderForModel(snap.order, model.life) },
              members: snap.members.map((m) => m.name).sort(),
              status,
              ops: [],
              version: snap.summary ? versionIndex(snap.summary.version) : 0,
            }
            return
          }
          const reply = res as SummaryCatchUp
          const lifeNum = binder.bind(reply.lifetime, model.output.at.lifetime, isDrainedEmpty(model))
          if ("ops" in reply) {
            lastOutput = {
              kind: "catchUp",
              at: { lifetime: lifeNum, order: orderForModel(reply.order, model.life) },
              members: reply.members.map((m) => m.name).sort(),
              status: "ops",
              ops: mapOps(reply.ops, lifeNum),
              version: versionIndex(reply.version),
            }
          } else {
            lastOutput = {
              kind: "catchUp",
              at: { lifetime: lifeNum, order: orderForModel(reply.order, model.life) },
              members: reply.members.map((m) => m.name).sort(),
              status: "snapshot",
              ops: [],
              version: reply.summary ? versionIndex(reply.summary.version) : 0,
            }
          }
          return
        }

        case "EditReply": {
          if (!reqAck || typeof reqAck !== "object" || !("committedVersion" in reqAck)) {
            throw new Error(`Expected SummaryAck on EditReply, got ${JSON.stringify(reqAck)}`)
          }
          recordVersion(reqAck.version)
          const snap = await srv.snapshot(room)
          const lifeNum = binder.bind(snap.lifetime, model.output.at.lifetime)
          lastOutput = {
            kind: "ack",
            at: { lifetime: lifeNum, order: orderForModel(snap.order, model.life) },
            members: snap.members.map((m) => m.name).sort(),
            status: "saved",
            ops: [],
            version: reqAck.committedVersion ?? -1,
          }
          return
        }

        default:
          throw new Error(`Unhandled Lifetime action: ${action}`)
      }
    },

    projectModel(model: LifetimeState) {
      return {
        seats: [...model.seats].sort(),
        output: {
          kind: model.output.kind,
          at: model.output.at,
          members: [...model.output.members].sort(),
          status: model.output.status,
          ops: model.output.ops,
          version: model.output.version,
        },
      }
    },

    projectCode() {
      const srv = requireServer()
      return {
        seats: currentRosterNames(srv),
        output: lastOutput,
      }
    },

    async cleanup() {
      activeSaveGate?.release.resolve()
      activeSaveGate = undefined
      saveSetWait = undefined
      await Promise.allSettled([saveDone].filter(Boolean))
      if (server) {
        for (const s of seats.values()) await server.leave(s).catch(() => {})
        await server.stop()
        server = undefined
      }
      for (const copy of copies.splice(0)) await copy.stop()
    },
  }
}
