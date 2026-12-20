import { beat, EXPIRY_MS, type Presence, roster } from "../../../src/presence.ts"
import type { PresenceEvent, SummaryAck, SummaryCatchUp, SummaryEvent } from "../../../src/rpc.ts"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"
import { LifetimeIds } from "./itf-lifetime-ids.ts"
import { freshPlugin, freshRoom, startRoom } from "./room.ts"

export type LifetimeOwnerState = {
  readonly up: Set<string>
  readonly live: number
  readonly phys: number
  readonly map: number
  readonly maps: number
  readonly pos: { readonly map: number; readonly owner: string; readonly life: number; readonly order: number }
  readonly owner: string
  readonly editors: number
  readonly seated: number
  readonly lives: number
  readonly elife: number
  readonly job: string
  readonly clean: string
  readonly held: boolean
  readonly saved: number
  readonly admit: number
  readonly version: number
  readonly cache: string
  readonly cmap: number
  readonly docOps: readonly number[]
  readonly docImpl: number
  readonly impl: number
  readonly out: {
    readonly kind: string
    readonly life: number
    readonly order: number
    readonly occ: boolean
    readonly ops: readonly number[]
    readonly via: string
  }
  readonly oLife: number
  readonly oOrder: number
  readonly oHist: readonly number[]
  readonly seen: number
  readonly old: Set<number>
  readonly owed: string
  readonly told: boolean
  readonly published: boolean
  readonly stopOk: boolean
  readonly steps: number
}

type Out = LifetimeOwnerState["out"]
type Copy = "home" | "other"
type Server = Awaited<ReturnType<typeof startRoom>>
type Gate = { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; hit?: boolean }
type Registry = {
  queue: Map<string, Promise<void>>
  positions: Map<string, { cursor: { lifetime: string; order: number } }>
  editors: Map<string, Set<string>>
}

const presence = () => Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")) as Presence
const registry = () => Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as Registry
const gate = (): Gate => ({ entered: Promise.withResolvers(), release: Promise.withResolvers() })
const NONE: Out = { kind: "none", life: 0, order: 0, occ: false, ops: [], via: "none" }

// Hold the gate's caller until the step that releases it.
async function pass(held: Gate | undefined) {
  if (!held) return
  held.hit = true
  held.entered.resolve()
  await held.release.promise
}

// LifetimeOwner.qnt replayed through two plugin copies, home and other, that share one room. Home serves every
// request. A join, leave or sweep queues its announcement synchronously; a gate at the session lookup holds it until
// Announce, and a gate at the draft read holds editor cleanup until Cleanup. A held storage write spans AdmitEdit to
// ReleaseSave. Every step takes every event both copies emit, so a missing or extra event is a mismatch.
// The model's owner and its oracle fields are not compared. The code's owner entry outlives the model's, as
// quint/LifetimeReplay.qnt explains, and the events show the rest.
export function createLifetimeOwnerAdapter(): ItfAdapter<LifetimeOwnerState> {
  const servers = new Map<Copy, Server>()
  const sweeps = new Map<Copy, () => void>()
  const seats: { seat: { room: string; memberID: string; secret: string } }[] = []
  const versions = [""]
  const ids = new LifetimeIds()
  let room = ""
  let draftID = ""
  let seq = 0
  let out = NONE
  // The job a join, leave or sweep queued, and the RPC that queued it.
  let job: { locate: Gate; tail?: Promise<void>; call?: Promise<unknown> } | undefined
  let cleanup: Gate | undefined
  let save: Gate | undefined
  let saving: Promise<unknown> | undefined
  // Snapshots taken during a held save. They wait in the room queue ahead of any later job.
  const snapshots: Promise<unknown>[] = []
  let ahead = 0

  const server = (c: Copy) => {
    const found = servers.get(c)
    if (!found) throw new Error(`LifetimeOwner adapter has no ${c} copy`)
    return found
  }
  const home = () => server("home")
  const now = () => home().clock.now
  const setNow = (time: number) => {
    for (const s of servers.values()) s.clock.now = time
  }
  const index = (version: string) => {
    if (!versions.includes(version)) versions.push(version)
    return versions.indexOf(version)
  }
  const live = () => {
    const map = presence().get(room)
    return seats.filter(({ seat }) => {
      const entry = map?.get(seat.memberID)
      return entry !== undefined && now() - entry.lastSeen < EXPIRY_MS
    })
  }
  const editor = (memberID: string) => registry().editors.get(room)?.has(memberID) ?? false

  async function start(c: Copy, run: () => Promise<unknown>) {
    sweeps.delete(c)
    const original = globalThis.setInterval
    globalThis.setInterval = ((callback: () => void, ms?: number) => {
      if (!sweeps.has(c)) sweeps.set(c, callback)
      return original(callback, ms)
    }) as typeof setInterval
    try {
      await run()
    } finally {
      globalThis.setInterval = original
    }
  }

  // Arm a gate for the job that run() queues, then start it. The job pauses whenever it reaches the gate.
  function queue(run: () => Promise<unknown> | undefined) {
    const before = registry().queue.get(room)
    const locate = gate()
    job = { locate }
    const call = run()?.catch(() => {})
    const tail = registry().queue.get(room)
    // Nothing queued, so nothing to hold.
    job = tail === before ? undefined : { locate, tail, call }
  }

  async function finished() {
    await Promise.allSettled([job?.tail, job?.call])
  }

  // Each emitted event, as the model's out. A step that emits more than one shows all their kinds.
  function events(model: LifetimeOwnerState, reply?: Out): Out {
    const found: Out[] = []
    for (const [via, s] of servers) {
      for (const { name, data } of s.events.splice(0)) {
        const event = data as PresenceEvent | SummaryEvent
        if ((name !== "presence" && name !== "summary") || event.room !== room) continue
        const occ = "members" in event ? event.members.length > 0 : roster(presence(), room, now()).length > 0
        const life = ids.bind(event.lifetime, model.out.life, !model.out.occ)
        found.push({ kind: name, life, order: event.order, occ, ops: [], via })
      }
    }
    if (reply) found.push(reply)
    if (found.length > 1) return { ...NONE, kind: found.map((e) => `${e.kind} via ${e.via}`).join(", ") }
    return found[0] ?? NONE
  }

  async function catchUp(model: LifetimeOwnerState): Promise<Out> {
    const [seat] = live()
    if (!seat) {
      const snap = await home().snapshot(room)
      const life = ids.bind(snap.lifetime, model.out.life, !model.out.occ)
      return { kind: "catchUp", life, order: snap.order, occ: snap.members.length > 0, ops: [], via: "home" }
    }
    // The model reports every retained operation, so catch up from the version before the first one.
    const [first] = model.out.ops
    const reply = (await home().call("catchUp", {
      ...seat.seat,
      draftID,
      version: first ? (versions[first - 1] ?? "") : "",
    })) as SummaryCatchUp
    const life = ids.bind(reply.lifetime, model.out.life, !model.out.occ)
    const ops = "ops" in reply ? reply.ops.map((op) => index(op.version)) : []
    return { kind: "catchUp", life, order: reply.order, occ: reply.members.length > 0, ops, via: "home" }
  }

  // Expire keeps l live seats, n of them editors. A beat picks the survivors; the model has no step for it.
  function expire(step: ItfStep<LifetimeOwnerState>) {
    const l = step.picks.l as number
    const n = step.picks.n as number
    if (l === 0) return setNow(now() + EXPIRY_MS)
    const current = live()
    const keep = [
      ...current.filter(({ seat }) => editor(seat.memberID)).slice(0, n),
      ...current.filter(({ seat }) => !editor(seat.memberID)).slice(0, l - n),
    ]
    if (keep.length !== l) throw new Error(`Cannot keep ${l} seats with ${n} editors`)
    const kept = new Set(keep.map(({ seat }) => seat.memberID))
    let dropped = -1
    for (const entry of presence().get(room)?.values() ?? []) {
      if (!kept.has(entry.member.memberID)) dropped = Math.max(dropped, entry.lastSeen)
    }
    const refresh = () => {
      for (const { seat } of keep) if (!beat(presence(), seat, now())) throw new Error("A kept seat expired early")
    }
    refresh()
    if (dropped >= now()) {
      setNow(dropped + 1)
      refresh()
    }
    if (dropped >= 0) setNow(Math.max(now(), dropped + EXPIRY_MS))
  }

  const actions: Record<string, (step: ItfStep<LifetimeOwnerState>) => Promise<Out | undefined> | Out | undefined> = {
    Expire: (step) => void expire(step),
    Join() {
      queue(() => home().join(room, `M${seats.length}`))
      // The handler adds the seat before it queues the announcement, so take its credentials from the seat map.
      for (const entry of presence().get(room)?.values() ?? []) {
        const { memberID } = entry.member
        if (!seats.some(({ seat }) => seat.memberID === memberID))
          seats.push({ seat: { room, memberID, secret: entry.secret } })
      }
      return undefined
    },
    Leave(step) {
      const drop = (step.picks.n as number) < (step.prevModel as LifetimeOwnerState).seated
      const chosen = live().find(({ seat }) => editor(seat.memberID) === drop)
      if (!chosen) throw new Error(`No live seat to leave with editor=${drop}`)
      queue(() => home().leave(chosen.seat))
      return undefined
    },
    async Sweep(step) {
      const run = sweeps.get(step.picks.c as Copy)
      if (!run) throw new Error(`No sweep timer for ${step.picks.c}`)
      queue(() => void run())
      // A sweep the model leaves silent must not hold the queue. Let it run and show what it emits.
      if (step.model.job === "none") {
        job?.locate.release.resolve()
        await finished()
      }
      return undefined
    },
    async Announce(step) {
      if (step.model.clean !== "none") cleanup = gate()
      job?.locate.release.resolve()
      if (cleanup) await Promise.race([cleanup.entered.promise, finished()])
      else await finished()
      if (!cleanup?.hit) cleanup = undefined
      return undefined
    },
    async Cleanup() {
      cleanup?.release.resolve()
      cleanup = undefined
      await finished()
      job = undefined
      return undefined
    },
    async AdmitEdit(step) {
      const [seat] = live()
      if (!seat) throw new Error("AdmitEdit without a live seat")
      save = gate()
      const prev = step.prevModel as LifetimeOwnerState
      saving = home()
        .call("update", {
          ...seat.seat,
          draftID,
          version: versions[prev.version],
          seq: ++seq,
          diff: { start: prev.version, remove: 0, insert: "Y" },
        })
        .catch(() => {})
      await Promise.race([save.entered.promise, saving])
      if (!save.hit) save = undefined
      return undefined
    },
    async ReleaseSave() {
      save?.release.resolve()
      save = undefined
      const ack = (await saving) as SummaryAck | undefined
      if (ack?.version) index(ack.version)
      await Promise.allSettled(snapshots.splice(0))
      return undefined
    },
    CatchUp: (step) => catchUp(step.model),
    async Snapshot(step) {
      if (!step.prevModel?.held) {
        await home().snapshot(room)
        return undefined
      }
      // The handler reads chat history first. Wait until the snapshot is the queue tail, ahead of later jobs.
      const tail = registry().queue.get(room)
      ahead++
      snapshots.push(
        home()
          .snapshot(room)
          .catch(() => {}),
      )
      for (let i = 0; registry().queue.get(room) === tail; i++) {
        if (i > 64) throw new Error("Snapshot never reached the room queue")
        await Promise.resolve()
      }
      return undefined
    },
    async Stop(step) {
      const c = step.picks.c as Copy
      sweeps.delete(c)
      await server(c).stop()
      return undefined
    },
    async Setup(step) {
      const c = step.picks.c as Copy
      await start(c, () => server(c).start(Boolean(step.picks.fresh)))
      return undefined
    },
  }

  return {
    name: "LifetimeOwner",
    stateVar: "s",

    async init() {
      room = freshRoom()
      const locate = async () => {
        if (ahead > 0) {
          ahead--
          return
        }
        await pass(job?.locate)
      }
      for (const c of ["home", "other"] as const) {
        await start(c, async () => {
          servers.set(c, await startRoom(0, undefined, `${c}-${room}`, await freshPlugin(), { onLocate: locate }))
        })
      }
      const { scan, set } = home().storage
      home().storage.scan = async (options) => {
        if (options.prefix.startsWith("summary-v2/")) await pass(cleanup)
        return scan(options)
      }
      home().storage.set = async (key, value) => {
        await set(key, value)
        if (key.startsWith("summary/")) await pass(save)
      }
      for (const name of ["A", "B"]) {
        const joined = await home().join(room, name)
        const seat = { room, memberID: joined.memberID, secret: joined.secret }
        seats.push({ seat })
        draftID = ((await home().call("open", seat)) as { draftID: string }).draftID
      }
      const first = (await home().call("update", {
        ...seats[0].seat,
        draftID,
        version: "",
        seq: ++seq,
        diff: { start: 0, remove: 0, insert: "X" },
      })) as SummaryAck
      index(first.version)
      await registry().queue.get(room)
      for (const s of servers.values()) s.events.length = 0
      const position = registry().positions.get(room)
      if (position?.cursor.order !== 5) throw new Error(`Setup reached order ${position?.cursor.order}, not 5`)
      ids.bind(position.cursor.lifetime, 1)
    },

    async step(step) {
      if (step.action === "") return
      const run = actions[step.action]
      if (!run) throw new Error(`Unmapped LifetimeOwner action ${step.action}`)
      out = events(step.model, await run(step))
    },

    projectModel: (model) => ({ live: model.live, phys: model.phys, out: model.out }),
    projectCode: () => ({
      live: roster(presence(), room, now()).length,
      phys: presence().get(room)?.size ?? 0,
      out,
    }),

    async cleanup() {
      for (const held of [job?.locate, cleanup, save]) held?.release.resolve()
      await Promise.allSettled([job?.tail, job?.call, saving, ...snapshots])
      for (const s of servers.values()) await s.stop()
    },
  }
}
