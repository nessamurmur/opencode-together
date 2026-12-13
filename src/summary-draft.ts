import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { authenticate, type Credentials, type Presence, roster, type Seat } from "./presence.ts"
import type {
  Cursor,
  DraftChange,
  DraftRequest,
  Member,
  PresenceEvent,
  RoomKey,
  Summary,
  SummaryAck,
  SummaryCatchUp,
  SummaryEvent,
} from "./rpc.ts"
import { fingerprint, SharedText, type TextUpdate } from "./shared-text.ts"
import { forAgent } from "./summary.ts"

type Sent = Omit<Summary, "editors"> & { sentBy: Member }
type Reply = Pick<SummaryAck, "memberID" | "seq" | "requestID" | "editors" | "committedVersion"> & {
  hash: string
  logLength: number
}
const MAX_REPLIES = 64
type Stored = {
  draftID: string
  log: TextUpdate[]
  sent?: Sent
  recent?: Reply[]
  horizon?: number
  highest?: Record<string, number>
}
type Draft = { stored: Stored; doc: SharedText }
type Request = Credentials & DraftRequest & DraftChange
type Position = { seats: Map<string, Seat>; cursor: Cursor; directory: string }
const initialCursor = (): Cursor => ({ lifetime: randomUUID(), order: 0 })

// Plugin copies share a queue per room, even if the last seat leaves during a write.
const key = Symbol.for("opencode-together/summary@1")
type Rooms = {
  queue: Map<RoomKey, Promise<void>>
  empty?: WeakMap<Map<string, Seat> | Promise<void>, Cursor>
  implementation: typeof SharedText
  live: WeakMap<Map<string, Seat>, Draft>
  positions?: Map<RoomKey, Position>
  editors?: Map<RoomKey, Set<string>>
  owners?: Map<RoomKey, string>
  sweeps?: Map<string, (room: RoomKey) => Promise<void>>
}
const shared = globalThis as typeof globalThis & { [key]?: Rooms }
shared[key] ??= { queue: new Map(), live: new WeakMap(), implementation: SharedText }
const rooms = shared[key]
rooms.editors ??= new Map()
rooms.positions ??= new Map()
rooms.empty ??= new WeakMap()
rooms.owners ??= new Map()
rooms.sweeps ??= new Map()
const { queue, live, editors, positions, empty, owners, sweeps } = rooms

async function serial<T>(room: RoomKey, run: () => Promise<T>) {
  const previous = queue.get(room)
  const { promise, resolve } = Promise.withResolvers<void>()
  const cursor = previous && empty.get(previous)
  if (cursor) empty.set(promise, cursor)
  queue.set(room, promise)
  try {
    await previous
    return await run()
  } finally {
    resolve()
    if (queue.get(room) === promise) queue.delete(room)
  }
}

const current = (room: RoomKey) => `summary/${encodeURIComponent(room)}/`
const receipt = (room: RoomKey, sent: Sent) => `sent/${encodeURIComponent(room)}/${sent.draftID}`

export function summaryDrafts(
  ctx: Plugin.Context,
  presence: Presence,
  now: () => number,
  emit: (event: SummaryEvent) => Promise<void>,
) {
  const directory = ctx.location?.directory
  rooms.implementation = SharedText

  function active(room: RoomKey, members: Member[]) {
    const ids = editors.get(room)
    return ids ? members.filter((member) => ids.has(member.memberID)) : []
  }

  function view(room: RoomKey, { stored, doc }: Draft, members: Member[]): Summary {
    if (stored.sent) return { ...stored.sent, editors: [] }
    return { draftID: stored.draftID, ...doc.view, editors: active(room, members) }
  }

  // ChangeSeats runs synchronously before prune queues EmitPresence. Stamp again after
  // every wait. The empty cursor belongs only to pending work and unswept seats.
  function stamp(room: RoomKey, event = false, op?: SummaryEvent["op"]) {
    const members = roster(presence, room, now())
    const current = presence.get(room)
    const seats = members.length ? current : undefined
    const cached = current && live.get(current)
    const pending = queue.get(room)
    let cursor: Cursor
    if (seats) {
      if (pending) empty.delete(pending)
      let position = positions.get(room)
      const retained = cached?.doc.ops
      if (cached && !(cached.doc instanceof rooms.implementation)) {
        const doc = new rooms.implementation(cached.stored.log)
        if (position?.seats === seats && retained) doc.ops = retained
        cached.doc = doc
      }
      if (position?.seats !== seats) {
        if (!owners.has(room)) owners.set(room, directory)
        position = { seats, directory: owners.get(room) ?? directory, cursor: initialCursor() }
        positions.set(room, position)
      }
      cursor = position.cursor
    } else {
      positions.delete(room)
      owners.delete(room)
      cursor = (current && empty.get(current)) ?? (pending && empty.get(pending)) ?? initialCursor()
      if (current) empty.set(current, cursor)
      if (pending) empty.set(pending, cursor)
    }
    const ops = seats && cached?.doc.ops
    const send = event && (!op || op === ops?.at(-1))
    if (send && seats) cursor.order++
    return { at: { ...cursor, members }, ops, send }
  }

  function catchUp(
    draft: Draft,
    { room, draftID, version }: Request,
    { at, ops }: ReturnType<typeof stamp>,
  ): SummaryCatchUp {
    const summary = view(room, draft, at.members)
    if (summary.sentBy || draftID !== summary.draftID || !ops?.length) return { ...at, summary }
    const start = version === summary.version ? ops.length : ops.findIndex((op) => op.previousVersion === version)
    if (start < 0) return { ...at, summary }
    return { ...at, draftID, version: summary.version, editors: summary.editors, ops: ops.slice(start) }
  }

  async function announce(room: RoomKey, draft: Draft, op?: SummaryEvent["op"]) {
    const {
      at: { members, ...cursor },
      send,
    } = stamp(room, true, op)
    const summary = view(room, draft, members)
    if (send) await emit({ room, ...cursor, summary, ...(op && { op }) })
    return summary
  }

  // OpenCode deduplicates prompts by message ID, including after a restart between prompt and receipt.
  async function deliver(room: RoomKey, sent: Sent) {
    const text = forAgent({ kind: "summarized", from: sent.sentBy.name, edited: sent.text })
    if (text !== undefined) await ctx.session.prompt({ sessionID: room, id: `msg_${sent.draftID}`, text })
    await ctx.storage.set(receipt(room, sent), { sentBy: sent.sentBy, text: sent.text })
  }

  async function load(room: RoomKey) {
    const seats = presence.get(room)
    const cached = seats && live.get(seats)
    if (cached) return cached
    const { entries } = await ctx.storage.scan({ prefix: current(room), limit: 1 })
    const stored = entries[0]?.value as Stored | undefined
    if (!stored) return
    const draft = { stored, doc: new rooms.implementation(stored.log) }
    if (stored.sent && !(await ctx.storage.get(receipt(room, stored.sent)))) {
      await deliver(room, stored.sent)
      await announce(room, draft)
    }
    if (seats) live.set(seats, draft)
    return draft
  }

  async function persist(room: RoomKey, draft: Draft, opener?: string) {
    const seats = presence.get(room)
    const saving = positions.get(room)
    if (seats) live.delete(seats)
    await ctx.storage.set(current(room), draft.stored)
    if (opener) editors.set(room, new Set([opener]))
    if (draft.stored.sent) {
      editors.delete(room)
      await deliver(room, draft.stored.sent)
    }
    // Only the lifetime that admitted the write can publish its operations.
    if (seats && positions.get(room) === saving) live.set(seats, draft)
  }

  async function save(room: RoomKey, draft: Draft, opener?: string) {
    await persist(room, draft, opener)
    return announce(room, draft)
  }

  async function saveEdit(room: RoomKey, draft: Draft, previous: SharedText["ops"]) {
    const { ops } = draft.doc
    const op = ops === previous ? undefined : ops.at(-1)
    await persist(room, draft)
    return op ? announce(room, draft, op) : view(room, draft, stamp(room).at.members)
  }

  async function update({ stored, doc }: Draft, seat: Seat, request: Request, members: Member[]) {
    const { room, draftID, memberID, seq, requestID, expectedVersion } = request
    if (seq === undefined ? requestID !== undefined : !Number.isSafeInteger(seq) || seq < 0)
      return "invalid_update" as const
    const hash = fingerprint(seat, request)
    const recent = stored.recent ?? []
    if (seq !== undefined && seq <= (stored.highest?.[memberID] ?? -1)) {
      const reply = recent.find((r) => r.memberID === memberID && r.seq === seq)
      if (!reply) return "request_expired" as const
      const { logLength, hash: savedHash, ...ack } = reply
      if (savedHash !== hash) return "request_id_conflict" as const
      const original = new SharedText(stored.log.slice(0, logLength))
      return { ...original.view, draftID, ...ack, replayed: true } satisfies SummaryAck
    }
    if (!hash) return "invalid_update" as const
    if (stored.sent) return "draft_sent" as const
    const previous = doc.ops
    const log = doc.append(stored.log, seat, request, hash, stored.horizon)
    if (log === "stale_base") return log
    if (!log) return "invalid_update" as const
    if (seq === undefined) {
      if (log === stored.log) return view(room, { stored, doc }, members)
      return saveEdit(room, { stored: { ...stored, log }, doc }, previous)
    }
    const summary = view(room, { stored, doc }, members)
    const stale = log === stored.log && expectedVersion !== undefined && expectedVersion !== summary.version
    const committedVersion = stale ? null : log.length
    const ack = { memberID, seq, committedVersion, ...(requestID !== undefined && { requestID }) }
    const reply = { hash, logLength: log.length, editors: summary.editors, ...ack }
    const highest = { ...stored.highest, [memberID]: seq }
    const seats = presence.get(room)
    for (const id of Object.keys(highest)) if (!seats?.has(id)) delete highest[id]
    const next = { ...stored, log, highest, recent: [...recent, reply].slice(-MAX_REPLIES) }
    if (recent.length === MAX_REPLIES) next.horizon = next.recent[0].logLength
    await saveEdit(room, { stored: next, doc }, previous)
    return { ...summary, ...ack, replayed: false } satisfies SummaryAck
  }

  async function act(method: "open" | "update" | "send" | "catchUp", input: unknown) {
    const request = input as Request
    const { room, draftID } = request
    const seat = authenticate(presence, request, now())
    if (!seat) return "not_member" as const
    return serial(room, async () => {
      if (method === "update" && "update" in request) return "version_mismatch" as const
      const draft = await load(room)
      const position = stamp(room)
      const { members } = position.at
      if (!members.includes(seat.member) && (method !== "catchUp" || members.length)) return "not_member" as const
      if (method === "open") {
        const id = seat.member.memberID
        if (!draft || draft.stored.sent) {
          return save(room, { stored: { draftID: randomUUID(), log: [] }, doc: new rooms.implementation() }, id)
        }
        const ids = editors.get(room) ?? new Set<string>()
        if (ids.has(id)) return view(room, draft, members)
        ids.add(id)
        editors.set(room, ids)
        return announce(room, draft)
      }
      if (method === "catchUp" && draft) return catchUp(draft, request, position)
      if (!draft || draft.stored.draftID !== draftID) return "draft_sent" as const
      if (method === "update") return update(draft, seat, request, members)
      const { stored, doc } = draft
      if (stored.sent) return "draft_sent" as const
      if (request.expectedVersion !== undefined && request.expectedVersion !== doc.view.version)
        return view(room, draft, members)
      const sent = { draftID, ...doc.view, sentBy: seat.member }
      if (!sent.text.trim()) return "empty_draft" as const
      return save(room, { stored: { ...stored, sent }, doc })
    })
  }

  return {
    act,
    stop() {
      // The recorded owner stays, so a sweep while this copy is down announces nothing.
      sweeps.delete(directory)
      for (const [room, position] of positions) {
        if (owners.get(room) !== directory) continue
        positions.delete(room)
        const cached = live.get(position.seats)
        // Queued requests can already hold a reference to this document.
        if (cached) cached.doc.ops = []
      }
    },
    prune: (room: RoomKey, notify?: (event: PresenceEvent) => Promise<void>) => {
      stamp(room)
      return serial(room, async () => {
        const { at } = stamp(room, !!notify)
        if (notify) await notify({ room, ...at })
        const ids = editors.get(room)
        if (!ids) return
        const members = active(room, at.members)
        if (members.length === ids.size) return
        if (members.length) editors.set(room, new Set(members.map((member) => member.memberID)))
        else editors.delete(room)
        const draft = await load(room)
        if (draft && !draft.stored.sent) await announce(room, draft)
      })
    },
    own(announce: (room: RoomKey) => Promise<void>) {
      sweeps.set(directory, announce)
    },
    sweep(room: RoomKey) {
      const owner = (owners.has(room) ? owners.get(room) : directory) ?? directory
      return sweeps.get(owner)?.(room)
    },
    snapshot: (room: RoomKey) =>
      serial(room, async () => {
        const draft = await load(room)
        const { at } = stamp(room)
        return { ...at, ...(draft && { summary: view(room, draft, at.members) }) }
      }),
  }
}
