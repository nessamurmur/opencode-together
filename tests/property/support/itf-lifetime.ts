import {
  authenticate,
  EXPIRY_MS,
  expire,
  join,
  leave,
  type Presence,
  roster,
  type Seat,
} from "../../../src/presence.ts"
import type { Joined, PresenceEvent, SummaryAck, SummaryCatchUp, SummaryEvent, SummaryOp } from "../../../src/rpc.ts"
import { serial } from "../../../src/summary-draft.ts"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"
import { LifetimeIds } from "./itf-lifetime-ids.ts"
import { freshPlugin, freshRoom, startRoom } from "./room.ts"

type Op = { readonly version: number; readonly previousVersion: number; readonly source: number }

export type LifetimeState = {
  readonly seats: Set<string>
  readonly fresh: Set<string>
  readonly life: number
  readonly order: number
  readonly issued: number
  readonly history: readonly Op[]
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
    readonly ops: readonly Op[]
    readonly version: number
  }
  readonly changes: number
  readonly implementation: number
  readonly document: number
  readonly recorded: number
  readonly cache: string
  readonly preserved: boolean
}

type Server = Awaited<ReturnType<typeof startRoom>>
type Stamp = { lifetime: number; order: number }
type Versions = { previousVersion: number; version: number }[]

// What a client sees of an output. Acks and refusals carry no cursor or roster, and operations carry no lifetime.
type Observed = {
  kind: string
  status: string
  at?: Stamp
  members?: string[]
  ops?: Versions
  version?: number
}

export function observe(output: LifetimeState["output"]): Observed {
  const { kind, status, at, version } = output
  const members = [...output.members].sort()
  const ops = output.ops.map((op) => ({ previousVersion: op.previousVersion, version: op.version }))
  if (kind === "presence") return { kind, status, at, members }
  if (kind === "join" || (kind === "catchUp" && status === "snapshot")) return { kind, status, at, members, version }
  if (kind === "catchUp" && status === "ops") return { kind, status, at, members, ops, version }
  if (kind === "summary") return { kind, status, at, ops, version }
  if (kind === "ack") return { kind, status, version }
  return { kind, status }
}

const NOTHING: Observed = { kind: "none", status: "none" }

type Registry = {
  queue: Map<string, Promise<void>>
  positions: Map<string, { cursor: { lifetime: string; order: number } }>
  setups: Map<string, { act(method: "catchUp" | "update", request: unknown, seat: Seat): Promise<unknown> }>
  sweeps: Map<string, (room: string) => Promise<void>>
}

const presence = () => Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")) as Presence
const registry = () => Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as Registry

async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

// Lifetime.qnt replayed through one room server. Join, Leave, Heartbeat and Expire change the seat map the way the
// join, leave and beat handlers do. EmitPresence runs the announcement those handlers queue, and JoinReply reads
// the snapshot the join handler returns. A storage write that waits until Publish holds each save.
export function createLifetimeAdapter(): ItfAdapter<LifetimeState, { seats: string[]; output: Observed }> {
  let server: Server | undefined
  let room = ""
  let directory = ""
  let draftID = ""
  let seq = 0
  // Start fixes order 5 for lifetime 1. Setup reaches a smaller order, so lifetime 1 orders shift by the difference.
  let offset = 0
  const seats = new Map<string, { room: string; memberID: string; secret: string }>()
  const copies: Server[] = []
  const versions = [""]
  const ids = new LifetimeIds()
  let output = NOTHING
  let save: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined
  let saving: Promise<unknown> | undefined
  let admitted: Seat | undefined
  let ack: SummaryAck | undefined
  let reloads = 0

  const srv = () => {
    if (!server) throw new Error("Lifetime adapter not initialized")
    return server
  }
  const seat = (name: string) => {
    const found = seats.get(name)
    if (!found) throw new Error(`No seat ${name}`)
    return found
  }
  const index = (version: string) => {
    if (!versions.includes(version)) versions.push(version)
    return versions.indexOf(version)
  }
  const names = (members: readonly { name: string }[]) => members.map((m) => m.name).sort()
  const live = () => names(roster(presence(), room, srv().clock.now))
  // Without a seat map or a queue tail the code holds no cursor for the room, so a fresh lifetime is correct.
  const unanchored = (model: LifetimeState) =>
    model.seats.size === 0 && !presence().has(room) && !registry().queue.has(room)
  const stamp = (lifetime: string, order: number, model: LifetimeState): Stamp => {
    const life = ids.bind(lifetime, model.output.at.lifetime, unanchored(model))
    return { lifetime: life, order: life === 1 ? order + offset : order }
  }
  const ops = (list: readonly SummaryOp[]) =>
    list.map((op) => ({ previousVersion: index(op.previousVersion), version: index(op.version) }))

  // A seat that joins or beats must outlast every seat that has not, so Expire can keep exactly the fresh ones.
  function outlast(model: LifetimeState) {
    let stale = -1
    for (const entry of presence().get(room)?.values() ?? []) {
      if (!model.fresh.has(entry.member.name)) stale = Math.max(stale, entry.lastSeen)
    }
    if (stale >= srv().clock.now) srv().clock.now = stale + 1_000
  }

  // Start an edit and wait until its storage write has completed and is held.
  async function edit(version: number) {
    save = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    const held = save
    saving = srv().call("update", {
      ...seat("A"),
      draftID,
      version: versions[version],
      seq: ++seq,
      diff: { start: version, remove: 0, insert: "Y" },
    })
    await held.entered.promise
  }

  // A request admitted at Request still runs if its seat has gone since, as it does behind the room queue.
  async function request(method: "catchUp" | "update", input: object) {
    const credentials = seat("A")
    if (authenticate(presence(), credentials, srv().clock.now)) return srv().call(method, { ...credentials, ...input })
    const home = registry().setups.get(directory)
    if (!home || !admitted) throw new Error("No admitted request")
    const by = admitted
    // The handlers turn a refusal string into an error reply.
    const result = await serial(room, () => home.act(method, { ...credentials, ...input }, by))
    return typeof result === "string" ? { type: result } : result
  }

  async function reply(model: LifetimeState, prev: LifetimeState): Promise<Observed> {
    const kind = prev.method
    if (kind === "edit") {
      if (model.phase === "saving") {
        await edit(prev.version)
        return { kind, status: "accepted" }
      }
      const refused = await request("update", {
        draftID,
        version: versions.at(-1),
        seq: ++seq,
        diff: { start: prev.version, remove: 0, insert: "Y" },
      })
      return { kind, status: (refused as { type?: string }).type ?? "accepted" }
    }
    const result = (await request("catchUp", { draftID, version: "" })) as SummaryCatchUp | { type: string }
    if ("type" in result) return { kind, status: result.type }
    const at = stamp(result.lifetime, result.order, model)
    const members = names(result.members)
    if ("ops" in result)
      return { kind, status: "ops", at, members, ops: ops(result.ops), version: index(result.version) }
    return { kind, status: "snapshot", at, members, version: result.summary ? index(result.summary.version) : 0 }
  }

  async function publish(model: LifetimeState, prev: LifetimeState): Promise<Observed> {
    save?.release.resolve()
    save = undefined
    const done = (await saving) as SummaryAck
    saving = undefined
    index(done.version)
    if (prev.phase === "saving") ack = done
    const event = srv()
      .events.splice(0)
      .find((e) => e.name === "summary")
    if (!event) return NOTHING
    const data = event.data as SummaryEvent
    return {
      kind: "summary",
      status: "event",
      at: stamp(data.lifetime, data.order, model),
      ops: data.op ? ops([data.op]) : [],
      version: index(data.summary.version),
    }
  }

  const actions: Record<string, (model: LifetimeState, prev: LifetimeState, step: ItfStep<LifetimeState>) => unknown> =
    {
      Join(model) {
        outlast(model)
        const joined = join(presence(), room, "C", srv().clock.now)
        seats.set("C", { room, memberID: joined.member.memberID, secret: joined.secret })
      },
      Leave(_model, _prev, step) {
        leave(presence(), seat(step.picks.m as string))
      },
      async Heartbeat(model) {
        outlast(model)
        const beat = await srv().beat(seat("A"))
        if ("type" in (beat as object)) throw new Error(`Heartbeat refused: ${JSON.stringify(beat)}`)
      },
      Expire(_model, prev, step) {
        const remaining = step.picks.remaining as Set<string>
        let dropped = srv().clock.now - EXPIRY_MS
        for (const entry of presence().get(room)?.values() ?? []) {
          if (!remaining.has(entry.member.name)) dropped = Math.max(dropped, entry.lastSeen)
        }
        if (remaining.size < prev.seats.size) srv().clock.now = Math.max(srv().clock.now, dropped + EXPIRY_MS)
      },
      // The model does not say whether the reload evaluates a fresh module, so alternate.
      Reload: () => srv().reload(reloads++ % 2 === 0),
      async ForgetIdle() {
        expire(presence(), srv().clock.now)
        await registry().queue.get(room)
        await settle()
      },
      async EmitPresence(model) {
        const announce = registry().sweeps.get(directory)
        if (!announce) throw new Error("No registered announcer")
        await announce(room)
        const event = srv()
          .events.splice(0)
          .find((e) => e.name === "presence")
        if (!event) return NOTHING
        const data = event.data as PresenceEvent
        return {
          kind: "presence",
          status: "event",
          at: stamp(data.lifetime, data.order, model),
          members: names(data.members),
        }
      },
      async JoinReply(model) {
        const snap = await srv().snapshot(room)
        const at = stamp(snap.lifetime, snap.order, model)
        const version = snap.summary ? index(snap.summary.version) : 0
        return { kind: "join", status: "snapshot", at, members: names(snap.members), version }
      },
      DelaySave: (_model, prev) => edit(prev.version),
      async LoadCopy() {
        copies.push(await startRoom(srv().clock.now, undefined, `copy-${copies.length}-${room}`, await freshPlugin()))
      },
      // Uncache and Publish. The held write has already removed the live document, so Uncache needs no action.
      Step: (model, prev) => (prev.cache === "restored" ? publish(model, prev) : undefined),
      Request() {
        admitted = authenticate(presence(), seat("A"), srv().clock.now)
        if (!admitted) throw new Error("Request without a live seat A")
        ack = undefined
      },
      // The request holds the room queue from its load to its reply, and announcements wait behind it. The adapter
      // runs it whole at EmitReply, where the model checks the live roster.
      Authenticate() {},
      Dequeue() {},
      ReadRoster() {},
      EmitReply: (model, prev) => reply(model, prev),
      EditReply() {
        if (!ack) throw new Error("EditReply without a committed edit")
        return { kind: "ack", status: "saved", version: ack.committedVersion ?? -1 }
      },
    }

  return {
    name: "Lifetime",
    stateVar: "s",

    async init(step) {
      room = freshRoom()
      directory = `life-${room}`
      server = await startRoom(0, undefined, directory, await freshPlugin())
      const { set } = server.storage
      server.storage.set = async (key, value) => {
        await set(key, value)
        const held = save
        if (!key.startsWith("summary/") || !held) return
        held.entered.resolve()
        await held.release.promise
      }
      // Lifetime.qnt has no editor cleanup, so the draft starts with no editors: its opener leaves first.
      const opener = await server.join(room, "Opener")
      draftID = ((await server.call("open", opener)) as { draftID: string }).draftID
      await server.leave(opener)
      for (const name of [...step.model.seats].sort()) {
        const joined: Joined = await server.join(room, name)
        seats.set(name, { room, memberID: joined.memberID, secret: joined.secret })
      }
      const first = (await server.call("update", {
        ...seat("A"),
        draftID,
        version: "",
        seq: ++seq,
        diff: { start: 0, remove: 0, insert: "X" },
      })) as SummaryAck
      index(first.version)
      await registry().queue.get(room)
      server.events.length = 0
      const position = registry().positions.get(room)
      if (!position) throw new Error("Setup left no room position")
      ids.bind(position.cursor.lifetime, 1)
      offset = step.model.order - position.cursor.order
    },

    async step(step) {
      const { action, prevModel, model } = step
      if (!prevModel) throw new Error("Missing previous state")
      if (action === "" || action === "Restore") return
      const run = actions[action]
      if (!run) throw new Error(`Unmapped Lifetime action ${action}`)
      const seen = (await run(model, prevModel, step)) as Observed | undefined
      // Uncache, like Restore and the stutter step, keeps the previous output.
      if (action !== "Step" || prevModel.cache !== "live") output = seen ?? NOTHING
    },

    projectModel: (model) => ({ seats: [...model.seats].sort(), output: observe(model.output) }),
    projectCode: () => ({ seats: live(), output }),

    async cleanup() {
      save?.release.resolve()
      await Promise.allSettled([saving])
      await server?.stop()
      for (const copy of copies.splice(0)) await copy.stop()
      server = undefined
    },
  }
}
