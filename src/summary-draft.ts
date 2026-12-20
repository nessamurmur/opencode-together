import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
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
  SummaryCursor,
  SummaryEvent,
  SummaryKey,
  SummaryOp,
  SummaryRead,
  SummaryReplay,
} from "./rpc.ts"
import { decodeSummaryRequestID, summaryRequestID } from "./rpc.ts"
import { fingerprint, SharedText, type TextUpdate } from "./shared-text.ts"
import { forAgent } from "./summary.ts"
import { type Generation, type RetryState, type RoomRecord, summaryStorage } from "./summary-storage.ts"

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
type Method = "open" | "update" | "send" | "catchUp"
type Notify = (event: PresenceEvent) => Promise<void>
type Home = ReturnType<typeof createHome>
type Position = {
  seats: Map<string, Seat>
  cursor: Cursor
  directory: string
  repairFrom?: number
  open?: { draftID: string; editors: Set<Member> }
}
const initialCursor = (): Cursor => ({ lifetime: randomUUID(), order: 0 })

export type DecisionRequest = DraftRequest & {
  room: RoomKey
  memberID: string
} & (
    | ({ protocol: "v1"; method: "update" } & DraftChange)
    | ({ protocol: "v2"; seq: number; requestID: string } & (({ method: "update" } & DraftChange) | { method: "send" }))
  )

type CommitRequest = Credentials & (DecisionRequest | { method: "open"; protocol: "v1" | "v2" })

function cursor({ streamID, offset, order, draftID, version, count, send }: Generation["head"]): SummaryCursor {
  return { streamID, offset, order, draftID, version, count, sendStatus: send?.status ?? null }
}

function replay(read: SummaryRead, records: RoomRecord[], after: SummaryCursor): SummaryReplay {
  const { floor, cursor, members } = read
  const snapshot = (reason: Extract<SummaryReplay, { kind: "snapshot" }>["reason"]) =>
    ({ ...read, kind: "snapshot", reason }) as const
  if (!members.length) return snapshot("empty")
  if (after?.streamID !== cursor.streamID) return snapshot("foreign_stream")
  if (!Number.isSafeInteger(after.offset)) return snapshot("mismatch")
  if (after.offset < floor.offset) return snapshot("expired")
  if (after.offset > cursor.offset) return snapshot("future")
  // Storage already folded and verified every step. Each record carries the state just after it.
  const index = after.offset - floor.offset
  const base = index ? records[index - 1] : floor
  let status: RoomRecord["result"] = null
  if ("sendStatus" in base) status = base.sendStatus
  else if (base.kind === "freeze") status = "frozen"
  else if (base.kind === "attempt") status = "attempted"
  else if (base.kind === "close") status = base.result
  if (
    base.order !== after.order ||
    base.draftID !== after.draftID ||
    base.version !== after.version ||
    base.count !== after.count ||
    status !== after.sendStatus
  )
    return snapshot("mismatch")
  return { ...read, kind: "replay", records: records.slice(index) }
}

function createRecord({ room, head }: Generation, writer: Member, lifetime: string, protocol: "v1" | "v2"): RoomRecord {
  return {
    room,
    streamID: head.streamID,
    offset: head.offset + 1,
    order: head.order,
    lifetime,
    method: "open",
    kind: "create",
    draftID: randomUUID(),
    previousDraftID: head.draftID,
    writer,
    seat: writer.memberID,
    protocol,
    seq: null,
    requestID: null,
    fingerprint: null,
    base: null,
    condition: null,
    previousVersion: head.version,
    version: "",
    count: 0,
    ranges: [],
    delta: null,
    sendID: null,
    result: null,
  }
}

function closeLegacyRecord(
  { room, head }: Generation,
  writer: Member,
  lifetime: string,
  protocol: "v1" | "v2",
): RoomRecord {
  if (!head.draftID || head.version === null) throw new Error("Missing summary draft")
  return {
    room,
    streamID: head.streamID,
    offset: head.offset + 1,
    order: head.order,
    lifetime,
    method: "send",
    kind: "close",
    draftID: head.draftID,
    previousDraftID: null,
    writer,
    seat: writer.memberID,
    protocol,
    seq: null,
    requestID: null,
    fingerprint: null,
    base: null,
    condition: null,
    previousVersion: head.version,
    version: head.version,
    count: head.count,
    ranges: [],
    delta: null,
    sendID: `msg_${head.draftID}`,
    result: "delivery_unknown",
  }
}

function operation({ writer, previousVersion, version, ranges, seq, requestID }: RoomRecord): SummaryOp {
  if (!writer || previousVersion === null) throw new Error("Missing summary edit")
  return {
    writer,
    previousVersion,
    version,
    ranges,
    ...(seq !== null && { seq }),
    ...(requestID !== null && { requestID }),
  }
}

function proof(record: RoomRecord, method: DecisionRequest["method"]) {
  const { room, protocol, count, streamID, offset, order, kind, fingerprint, result, sendID } = record
  return { room, protocol, count, streamID, offset, order, method, kind, fingerprint, result, sendID }
}

type DecisionReply = Reply & { proof?: ReturnType<typeof proof>; sendStatus?: SendStatus }

type DecisionState = Pick<Generation, "room" | "head"> & {
  suffix: (RoomRecord & { freeze?: RoomRecord })[]
  retry: Evidence
}
type SendStatus = NonNullable<Generation["head"]["send"]>["status"]
type SendPin = { freeze: RoomRecord; status: SendStatus }
type Evidence = RetryState & { pin?: SendPin }
type Original = Extract<DecisionRequest, { protocol: "v2" }>
type Inquiry = { key: SummaryKey | string } | { request: Original }

function identity(key: SummaryKey | string) {
  if (typeof key === "string") {
    const tuple = decodeSummaryRequestID(key)
    if (tuple) return { ...tuple, requestID: key }
    return
  }
  if (key?.protocol !== "v2") return
  const { draftID, memberID, seq } = key
  try {
    const requestID = summaryRequestID(draftID, memberID, seq)
    if ("requestID" in key && requestID !== key.requestID) return
    return { draftID, memberID, seq, requestID }
  } catch {
    return
  }
}

function lookup({ room, head, suffix, retry }: DecisionState, key: NonNullable<ReturnType<typeof identity>>) {
  const { draftID, memberID, seq, requestID } = key
  const matches = (r: RoomRecord) => r.protocol === "v2" && r.requestID === requestID
  const record = suffix.find((r) => matches(r) && r.kind !== "attempt" && r.kind !== "close")
  const saved =
    draftID === head.draftID
      ? (retry.recent as DecisionReply[]).find(
          (r) => r.proof?.protocol === "v2" && r.memberID === memberID && r.seq === seq,
        )
      : undefined
  const send = head.send && "freeze" in head.send ? head.send : retry.pin
  const pin = send && matches(send.freeze) ? send : undefined
  const close = suffix.findLast((r) => r.kind === "close" && r.freeze && matches(r.freeze))
  const freeze = pin?.freeze ?? close?.freeze
  const original = record ?? freeze
  const status = close?.result === "delivered" || close?.result === "delivery_unknown" ? close.result : pin?.status
  const delivery = status ? { sendStatus: status } : {}

  if (
    (record && freeze && !isDeepStrictEqual(record, freeze)) ||
    (pin && close && (pin.status !== close.result || !isDeepStrictEqual(pin.freeze, close.freeze)))
  )
    throw new Error("Conflicting Send proof")
  if (original && (original.draftID !== draftID || original.seat !== memberID || original.seq !== seq))
    throw new Error("Conflicting summary identity")
  if (saved?.proof) {
    const version = saved.logLength ? head.log[saved.logLength - 1].version : ""
    const expected = original && proof(original, original.base === null ? "send" : "update")
    if (
      saved.requestID !== requestID ||
      saved.hash !== saved.proof.fingerprint ||
      saved.proof.room !== room ||
      saved.proof.count !== saved.logLength ||
      (saved.sendStatus && saved.sendStatus !== status) ||
      (original && (original.version !== version || !isDeepStrictEqual(saved.proof, expected)))
    )
      throw new Error("Conflicting summary proof")
    if (!record) {
      const historical = { ...saved.proof, draftID, seat: memberID, seq, requestID, version, ...delivery }
      return { saved, outcome: { status: "historical", proof: historical } as const }
    }
  }
  if (record) return { saved, outcome: { status: "record", proof: { ...record, ...delivery } } as const }
  if (freeze) return { outcome: { status: "historical", proof: { ...freeze, ...delivery } } as const }
  return { outcome: { status: "unknown" } as const }
}

function decisionHash(request: DecisionRequest) {
  const { protocol, room, method, draftID, memberID, seq, expectedVersion } = request
  const base = method === "update" ? request.version : null
  const ranges = method === "update" ? (Array.isArray(request.diff) ? request.diff : [request.diff]) : []
  if (method === "update" && (typeof base !== "string" || "update" in request)) return
  if (method === "send" && ("version" in request || "diff" in request || "update" in request)) return
  if (expectedVersion !== undefined && typeof expectedVersion !== "string") return
  if (ranges.some((r) => !r || !Number.isFinite(r.start) || !Number.isFinite(r.remove) || typeof r.insert !== "string"))
    return
  const edits = ranges.map(({ start, remove, insert }) => [start, remove, insert])
  const tuple = [protocol, room, method, draftID, memberID, seq, base, expectedVersion, edits]
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex")
}

function decisionReply(draftID: string, { view }: SharedText, reply: DecisionReply, replayed: boolean) {
  const { hash, logLength, proof, ...ack } = reply
  return { ...view, draftID, ...ack, ...proof, replayed }
}

// The caller holds the room queue and supplies the authenticated seat. Only a fresh
// decision returns a record and retry state to append in the same generation.
export function stageDecision(
  state: DecisionState,
  seat: Seat,
  lifetime: string,
  request: DecisionRequest,
  editors: Member[],
  mode: "submit" | "fence" = "submit",
  maxReplies = MAX_REPLIES,
) {
  const { head, retry } = state
  const { protocol, room, method, draftID, memberID, seq, requestID, expectedVersion } = request
  if (room !== state.room || (mode === "submit" && memberID !== seat.member.memberID)) return "invalid_update" as const
  if (method !== "update" && method !== "send") return "invalid_update" as const
  if (protocol === "v2") {
    const key = decodeSummaryRequestID(requestID)
    if (!key || key.draftID !== draftID || key.memberID !== memberID || key.seq !== seq)
      return "invalid_update" as const
  } else if (
    protocol !== "v1" ||
    method !== "update" ||
    mode === "fence" ||
    (requestID !== undefined && (typeof requestID !== "string" || !requestID || [...requestID].length > 128)) ||
    (seq === undefined ? requestID !== undefined : !Number.isSafeInteger(seq) || seq < 0)
  )
    return "invalid_update" as const

  const hash = decisionHash(request)
  if (!hash) return "invalid_update" as const
  const id = protocol === "v1" ? fingerprint(seat, request) : hash
  const recent = retry.recent as DecisionReply[]
  const ceiling = protocol === "v1" ? "highest" : "highestV2"
  if (seq !== undefined) {
    const prior = protocol === "v2" ? lookup(state, request) : undefined
    if (prior && prior.outcome.status !== "unknown" && prior.outcome.proof.fingerprint !== hash)
      return "request_id_conflict" as const
    const saved =
      protocol === "v1" && draftID === head.draftID
        ? recent.find((r) => !r.proof && r.memberID === memberID && r.seq === seq)
        : prior?.saved
    if (saved) {
      if (saved.hash !== id) return "request_id_conflict" as const
      const original = new SharedText(head.log.slice(0, saved.logLength))
      return { reply: decisionReply(draftID, original, saved, true) }
    }
    if (prior && prior.outcome.status !== "unknown") return { historical: prior.outcome.proof }
    if (draftID === head.draftID && seq <= (retry[ceiling]?.[memberID] ?? -1)) return "request_expired" as const
  }
  if (draftID !== head.draftID || head.send || head.version === null) return "draft_sent" as const
  if (!id) return "invalid_update" as const

  const doc = new SharedText(head.log)
  if (seq === undefined && head.log.some((entry) => entry.request === id))
    return { reply: { draftID, ...doc.view, editors } }

  const record: RoomRecord = {
    room,
    streamID: head.streamID,
    offset: head.offset + 1,
    order: head.order,
    lifetime,
    method: mode === "fence" ? "resolve" : method,
    kind: "noop",
    draftID,
    previousDraftID: null,
    writer: seat.member,
    seat: memberID,
    protocol,
    seq: seq ?? null,
    requestID: requestID ?? null,
    fingerprint: hash,
    base: method === "update" ? request.version : null,
    condition: expectedVersion ?? null,
    previousVersion: head.version,
    version: head.version,
    count: head.count,
    ranges: [],
    delta: null,
    sendID: null,
    result: null,
  }
  if (mode === "fence") {
    record.kind = "fence"
    record.result = "fenced"
  } else if (method === "send") {
    if (expectedVersion !== undefined && expectedVersion !== head.version) record.kind = "condition"
    else if (!doc.view.text.trim()) {
      record.kind = "reject"
      record.result = "empty_draft"
    } else {
      record.kind = "freeze"
      record.sendID = `msg_${draftID}`
    }
  } else {
    const empty = Array.isArray(request.diff) && !request.diff.length
    const log = empty ? undefined : doc.append(head.log, seat, request, id, retry.horizon)
    if (!log || log === "stale_base") {
      const reason = log ?? "invalid_update"
      if (protocol === "v1") return reason
      record.kind = "reject"
      record.result = reason
    } else if (log !== head.log) {
      record.kind = "edit"
      record.order++
      record.version = doc.view.version
      record.count = log.length
      record.ranges = doc.ops[0].ranges
      record.delta = log[log.length - 1]
    } else if (expectedVersion !== undefined && expectedVersion !== head.version) record.kind = "condition"
  }
  const committedVersion = record.kind === "condition" || record.result !== null ? null : record.count
  record.result ??= { committedVersion }
  if (seq === undefined) return { record, retry, reply: { draftID, ...doc.view, editors } }

  const saved: DecisionReply = {
    memberID,
    seq,
    ...(requestID !== undefined && { requestID }),
    hash: id,
    logLength: record.count,
    editors: [...editors],
    committedVersion,
    ...(protocol === "v2" && { proof: proof(record, method) }),
  }
  const next = [...recent, saved].slice(-maxReplies)
  const updated: Evidence = {
    ...retry,
    [ceiling]: { ...retry[ceiling], [memberID]: seq },
    recent: next,
    horizon: recent.length === maxReplies ? next[0].logLength : retry.horizon,
  }
  if (record.kind === "freeze") delete updated.pin
  return { record, retry: updated, reply: decisionReply(draftID, doc, saved, false) }
}

// Plugin copies share a queue per room, even if the last seat leaves during a write.
const key = Symbol.for("opencode-together/summary@1")
type Rooms = {
  queue: Map<RoomKey, Promise<void>>
  empty?: WeakMap<Map<string, Seat> | Promise<void>, Cursor>
  implementation: typeof SharedText
  live: WeakMap<Map<string, Seat>, Draft>
  liveV2?: WeakMap<Map<string, Seat>, unknown>
  legacy?: { drain?: Promise<void>; activating?: boolean }
  positions?: Map<RoomKey, Position>
  editors?: Map<RoomKey, Set<string>>
  owners?: Map<RoomKey, string>
  imports?: Map<RoomKey, Promise<Generation>>
  setups?: Map<string, Home>
  sweeps?: Map<string, (room: RoomKey) => Promise<void>>
}
const shared = globalThis as typeof globalThis & { [key]?: Rooms }
shared[key] ??= { queue: new Map(), live: new WeakMap(), implementation: SharedText }
const rooms = shared[key]
rooms.liveV2 ??= new WeakMap()
rooms.editors ??= new Map()
rooms.positions ??= new Map()
rooms.empty ??= new WeakMap()
rooms.owners ??= new Map()
rooms.imports ??= new Map()
rooms.setups ??= new Map()
rooms.sweeps ??= new Map()
const { queue, live, editors, positions, empty, owners, imports, setups, sweeps } = rooms

function releaseOwner(room: RoomKey, presence: Presence) {
  if (!queue.has(room) && !presence.has(room) && !imports.has(room)) owners.delete(room)
}

function legacyGeneration() {
  rooms.legacy ??= {}
  return rooms.legacy
}

// Stop admission across all plugin copies before taking a snapshot of the queue
// tails. Each tail includes its predecessors, prompt, receipt and publication.
export function drainLegacySummaries(presence: Presence) {
  const generation = legacyGeneration()
  generation.drain ??= Promise.all(queue.values()).then(() => {
    // Older modules hold this very WeakMap, even after their positions disappear.
    for (const seats of presence.values()) live.delete(seats)
    rooms.legacy = {}
    // An in-place import can resume compatible homes. Old closures stay on the stopped generation.
    if (generation.activating) {
      for (const home of setups.values()) {
        if (home.generation === generation) home.generation = rooms.legacy
        else home.stop()
      }
      return
    }
    positions.clear()
    editors.clear()
    owners.clear()
    setups.clear()
    sweeps.clear()
  })
  return generation.drain
}

export async function serial<T>(room: RoomKey, run: () => Promise<T>) {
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

function createHome(
  ctx: Plugin.Context,
  presence: Presence,
  now: () => number,
  emit: (event: SummaryEvent) => Promise<void>,
  summaryLog?: (room: RoomKey) => boolean,
  maxReplies = MAX_REPLIES,
  window?: number,
) {
  const { directory } = ctx.location
  // The server registers its event sink after creating the draft handlers.
  const ready = "rpc" in ctx ? Promise.withResolvers<void>() : undefined
  const installed = (): boolean => setups.get(directory) === home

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
  function stamp(room: RoomKey, event = false, draft?: Draft, op?: SummaryEvent["op"]) {
    const members = roster(presence, room, now())
    const current = presence.get(room)
    const seats = members.length ? current : undefined
    const cached = current && draft && live.get(current)
    // A reload may have evicted the document between load and the roster read.
    if (draft && !cached) draft.doc.ops = []
    const pending = queue.get(room)
    let cursor: Cursor
    if (seats) {
      if (pending) empty.delete(pending)
      let position = positions.get(room)
      const retained = cached?.doc.ops
      if (cached && !(cached.doc instanceof SharedText)) {
        const doc = new SharedText(cached.stored.log)
        if (position?.seats === seats && retained) doc.ops = retained
        cached.doc = doc
      }
      if (position?.seats !== seats) {
        position = { seats, directory, cursor: initialCursor() }
        positions.set(room, position)
      }
      cursor = position.cursor
    } else {
      positions.delete(room)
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
    summary: Summary,
    { draftID, version }: Request,
    at: ReturnType<typeof stamp>["at"],
    ops?: readonly SummaryOp[],
  ): SummaryCatchUp {
    if (summary.sentBy || draftID !== summary.draftID || !ops?.length) return { ...at, summary }
    const start = version === summary.version ? ops.length : ops.findIndex((op) => op.previousVersion === version)
    if (start < 0) return { ...at, summary }
    return { ...at, draftID, version: summary.version, editors: summary.editors, ops: ops.slice(start) }
  }

  async function announce(room: RoomKey, draft: Draft, op?: SummaryEvent["op"]) {
    const {
      at: { members, ...cursor },
      send,
    } = stamp(room, true, draft, op)
    const summary = view(room, draft, members)
    if (send) await emit({ room, ...cursor, summary, ...(op && { op }) })
    return summary
  }

  // A missing receipt cannot distinguish a lost prompt from a lost acknowledgement.
  // Only the original Send may attempt delivery.
  async function deliver(room: RoomKey, sent: Sent) {
    const text = forAgent({ kind: "summarized", from: sent.sentBy.name, edited: sent.text })
    if (text !== undefined) await ctx.session.prompt({ sessionID: room, id: `msg_${sent.draftID}`, text })
    await ctx.storage.set(receipt(room, sent), { sentBy: sent.sentBy, text: sent.text })
  }

  // The room queue holds this check through the last write, including the receipt.
  async function load(room: RoomKey) {
    const seats = presence.get(room)
    const position = positions.get(room)
    try {
      const prefix = `summary-v2/${encodeURIComponent(room)}/`
      const staged = await ctx.storage.scan({ prefix, limit: 1 })
      if (!installed()) return
      if (staged.entries[0]?.key?.startsWith(prefix)) throw new Error("Summary migration in progress")
      const key = current(room)
      const value =
        seats && live.has(seats) && ctx.storage.get
          ? await ctx.storage.get(key)
          : (await ctx.storage.scan({ prefix: key, limit: 1 })).entries[0]?.value
      const stored = value as Stored | undefined
      if (stored !== undefined && !Array.isArray(stored?.log)) throw new Error("Summary migration requires an upgrade")
      const cached = seats && live.get(seats)
      if (cached) return cached
      if (!stored) return
      const draft = { stored, doc: new SharedText(stored.log) }
      if (seats && installed() && presence.get(room) === seats && positions.get(room) === position)
        live.set(seats, draft)
      return draft
    } catch (error) {
      if (seats) live.delete(seats)
      throw error
    }
  }

  async function save(room: RoomKey, draft: Draft, opener?: string, op?: SummaryEvent["op"] | null) {
    const seats = presence.get(room)
    const saving = positions.get(room)
    if (seats) live.delete(seats)
    await ctx.storage.set(current(room), draft.stored)
    if (opener) editors.set(room, new Set([opener]))
    if (draft.stored.sent) {
      editors.delete(room)
      await deliver(room, draft.stored.sent)
    }
    // A completed write still belongs to storage when its live audience has changed.
    const members = roster(presence, room, now())
    if (
      !installed() ||
      !saving ||
      saving !== positions.get(room) ||
      saving.seats !== presence.get(room) ||
      !members.length
    )
      return view(room, draft, members)
    live.set(saving.seats, draft)
    return op === null ? view(room, draft, members) : announce(room, draft, op)
  }

  function saveEdit(room: RoomKey, draft: Draft, previous: SharedText["ops"]) {
    const { ops } = draft.doc
    return save(room, draft, undefined, ops === previous ? null : ops.at(-1))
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

  const storage = (room: RoomKey) => summaryStorage(ctx.storage, room, directory, window)

  function requireLog(room: RoomKey) {
    if (!summaryLog?.(room)) throw new Error("Summary log disabled")
  }

  function importRoom(room: RoomKey) {
    // Migration releases our queue tail while the other rooms drain. The setup can change in that gap.
    async function verifyHome() {
      if (!installed() || (await home.locate(room)) !== directory || !installed())
        throw new HomeError("Summary home changed")
      requireLog(room)
    }
    const guarded = summaryStorage(
      {
        async get(key) {
          await verifyHome()
          return ctx.storage.get(key)
        },
        async set(key, value) {
          await verifyHome()
          return ctx.storage.set(key, value)
        },
      },
      room,
      directory,
      window,
    )
    home.generation.activating = true
    editors.delete(room)
    const pending = guarded.migrate(randomUUID(), presence).finally(() => {
      imports.delete(room)
      releaseOwner(room, presence)
    })
    imports.set(room, pending)
    return { pending }
  }

  async function activate(room: RoomKey) {
    requireLog(room)
    const pending = imports.get(room)
    if (pending) return { pending }
    const source = (await ctx.storage.get(current(room))) as { log?: { streamID?: string } } | undefined
    if (!installed()) throw replaced
    if (source !== undefined) {
      if (source?.log?.streamID && "format" in source.log && "sourceDigest" in source.log) return
      return importRoom(room)
    }
    const prefix = `summary-v2/${encodeURIComponent(room)}/`
    const staged = await ctx.storage.scan({ prefix, limit: 1 })
    if (!installed()) throw replaced
    if (!staged.entries.length) await storage(room).initialize(randomUUID())
  }

  async function begin(room: RoomKey) {
    const transaction = await storage(room).begin()
    if (!installed()) throw replaced
    const position = positions.get(room)
    if (position?.repairFrom !== undefined && transaction.current.head.offset < position.repairFrom)
      delete position.repairFrom
    return transaction
  }

  async function append(room: RoomKey, records: RoomRecord[], retry: RetryState) {
    if (!records.some((r) => r.kind === "close")) return storage(room).append(records, retry)
    const { current, commit } = await begin(room)
    const { send } = current.head
    let freeze = send && "freeze" in send ? send.freeze : undefined
    let recent = retry.recent as DecisionReply[]
    const linked = records.map((record) => {
      if (record.kind === "freeze") freeze = record
      if (record.kind !== "close" || !freeze) return record
      const { result, sendID } = record
      if (result !== "delivered" && result !== "delivery_unknown") throw new Error("Invalid Send status")
      recent = recent.map((r) => (r.proof?.sendID === sendID ? { ...r, sendStatus: result } : r))
      return { ...record, freeze }
    })
    const next = { ...retry, recent }
    return linked.length === 1 ? commit(linked[0], next) : storage(room).append(linked, next)
  }

  function admission(room: RoomKey, seat: Seat, transaction: Awaited<ReturnType<typeof begin>>) {
    const { current, commit: persist } = transaction
    if (!installed()) throw replaced
    const { members, lifetime } = stamp(room).at
    if (!installed()) throw replaced
    const position = positions.get(room)
    if (!position || !members.includes(seat.member)) return "not_member" as const

    const saveRecord = async (record: RoomRecord, retry: RetryState) => {
      try {
        return await persist(record, retry)
      } catch (error) {
        live.delete(position.seats)
        rooms.liveV2?.delete(position.seats)
        position.repairFrom ??= record.offset
        throw error
      }
    }

    return { current, members, lifetime, position, saveRecord }
  }

  async function inspect(room: RoomKey, seat: Seat, input: Inquiry) {
    const request = "request" in input ? input.request : undefined
    const key = identity("key" in input ? input.key : input.request)
    if (!key) return "invalid_update" as const
    if (
      request &&
      (request.room !== room ||
        request.requestID !== key.requestID ||
        (request.method !== "update" && request.method !== "send"))
    )
      return "invalid_update" as const
    const tx = admission(room, seat, await begin(room))
    if (typeof tx === "string") return tx
    const { current, members, lifetime, saveRecord } = tx
    const { outcome } = lookup(current, key)
    if (!request) return outcome
    const hash = decisionHash(request)
    if (!hash) return "invalid_update" as const
    if (outcome.status !== "unknown")
      return outcome.proof.fingerprint === hash ? outcome : ("request_id_conflict" as const)
    const { streamID, offset, order, draftID, send } = current.head
    if (draftID !== key.draftID || send || key.seq <= (current.retry.highestV2?.[key.memberID] ?? -1))
      return { status: "unknown", admission: "impossible", barrier: { streamID, offset, order } } as const
    if (members.some((m) => m !== seat.member && m.memberID === key.memberID)) return "invalid_update" as const
    const staged = stageDecision(current, seat, lifetime, request, [], "fence", maxReplies)
    if (typeof staged === "string" || !staged.record) throw new Error("Expected a fresh fence")
    await saveRecord(staged.record, staged.retry)
    if (!installed()) throw replaced
    if (!stamp(room).at.members.includes(seat.member)) return "not_member" as const
    return { status: "record", proof: staged.record } as const
  }

  function read({ room, head, checkpoint }: Generation, { lifetime, members } = stamp(room).at): SummaryRead {
    if (!installed()) throw replaced
    const open = positions.get(room)?.open
    const editors = !head.send && open?.draftID === head.draftID ? members.filter((m) => open.editors.has(m)) : []
    const summary = head.draftID ? { draftID: head.draftID, ...new SharedText(head.log).view, editors } : null
    return { protocol: "v2", room, lifetime, members, summary, cursor: cursor(head), floor: cursor(checkpoint) }
  }

  function loggedSummary(summary: Summary, { send }: Generation["head"]): Summary {
    if (send?.status === "attempted" || send?.status === "delivery_unknown")
      return { ...summary, logged: true, sendUncertain: true }
    const delivered = send?.status === "delivered" && "legacy" in send
    return { ...summary, logged: true, ...(delivered && { sentBy: send.legacy.sentBy }) }
  }

  async function publish(room: RoomKey, position: Position, draft: Summary, op?: SummaryOp) {
    if (
      !installed() ||
      !summaryLog?.(room) ||
      positions.get(room) !== position ||
      presence.get(room) !== position.seats
    )
      return
    const { members, ...at } = stamp(room, true).at
    if (!members.length || !installed()) return
    const { draftID, version, text, update } = draft
    const editors = members.filter((member) => position.open?.editors.has(member))
    const summary = { draftID, version, text, update, editors }
    await emit({ room, ...at, summary, ...(op && { op }) })
  }

  function loggedCatchUp(
    current: Generation,
    state: SummaryRead,
    request: Request,
    at: ReturnType<typeof stamp>["at"],
  ) {
    if (!state.summary) return "draft_sent" as const
    const { draftID } = state.summary
    const boundary = current.suffix.findLastIndex((r) => r.lifetime !== at.lifetime || r.draftID !== draftID)
    const ops = current.suffix
      .slice(boundary + 1)
      .filter((r) => r.kind === "edit")
      .slice(-64)
      .map(operation)
    return catchUp(loggedSummary(state.summary, current.head), request, at, current.head.send ? undefined : ops)
  }

  function loggedReply(reply: Summary, room: RoomKey, seat: Seat, request: Request, protocol: "v1" | "v2") {
    if (!installed()) throw replaced
    const { members } = stamp(room).at
    if (!members.includes(seat.member)) return "not_member" as const
    if (protocol === "v2") return reply
    return v1Reply(reply, request, members)
  }

  function v1Reply(reply: Summary, request: Request, members: readonly Member[]) {
    const editors = request.seq === undefined ? reply.editors.filter((m) => members.includes(m)) : reply.editors
    return { ...reply, editors, logged: true as const }
  }

  async function logged(
    method: Method,
    request: Request & { after?: SummaryCursor },
    seat: Seat,
    protocol: "v1" | "v2" = "v2",
  ) {
    const { room } = request
    requireLog(room)
    if (method === "send")
      return stamp(room).at.members.includes(seat.member) ? ("send_disabled" as const) : ("not_member" as const)
    if (method === "catchUp") {
      const { current } = await begin(room)
      const { at } = stamp(room)
      const state = read(current, at)
      if (state.members.length && !state.members.includes(seat.member)) return "not_member" as const
      if (!state.members.length && !state.summary) return "draft_sent" as const
      if (protocol === "v1") return loggedCatchUp(current, state, request, at)
      if (!request.after) throw new Error("Missing replay cursor")
      return replay(state, current.suffix, request.after)
    }
    const result = await commit({ ...request, method, protocol } as CommitRequest, seat)
    if (typeof result === "string") return result
    if ("read" in result) return protocol === "v2" ? result.read : loggedSummary(result.reply, result.head)
    if (result.historical) return result
    return loggedReply(result.reply, room, seat, request, protocol)
  }

  type SaveRecord = (record: RoomRecord, retry: RetryState) => Promise<Generation>

  // Opening closes an imported Send without a receipt as delivery_unknown, or starts a new draft after a closed Send.
  async function prepareOpen(
    request: CommitRequest,
    current: Generation,
    seat: Seat,
    lifetime: string,
    saveRecord: SaveRecord,
  ) {
    const { head } = current
    const { send } = head
    if (request.method !== "open") return current
    if (send && "legacy" in send && send.status === "attempted") {
      const state = await saveRecord(closeLegacyRecord(current, seat.member, lifetime, request.protocol), current.retry)
      if (!installed()) throw replaced
      return state
    }
    if (
      !head.draftID ||
      send?.status === "delivered" ||
      (send?.status === "delivery_unknown" && request.protocol === "v2" && !("legacy" in send))
    ) {
      const record = createRecord(current, seat.member, lifetime, request.protocol)
      const retry: Evidence = { highest: {}, recent: [], horizon: 0 }
      if (send && "freeze" in send) retry.pin = { freeze: send.freeze, status: send.status }
      const state = await saveRecord(record, retry)
      if (!installed()) throw replaced
      return state
    }
    return current
  }

  async function openReply(room: RoomKey, position: Position, state: Generation, seat: Seat, opened: Set<Member>) {
    let snapshot = read(state)
    if (!state.head.send) {
      const joined = !opened.has(seat.member)
      opened.add(seat.member)
      snapshot = read(state)
      if (joined && snapshot.summary && snapshot.members.includes(seat.member)) {
        await publish(room, position, snapshot.summary)
        snapshot = read(state)
      }
    }
    if (!snapshot.summary || !snapshot.members.includes(seat.member)) return "not_member" as const
    const last = state.retry.highestV2?.[seat.member.memberID] ?? -1
    const nextSeq = last === Number.MAX_SAFE_INTEGER ? null : last + 1
    return { reply: snapshot.summary, head: state.head, record: undefined, read: { ...snapshot, nextSeq } }
  }

  async function commit(request: CommitRequest, seat: Seat) {
    const { room } = request
    const tx = admission(room, seat, await begin(room))
    if (typeof tx === "string") return tx
    const { current, members, lifetime, position, saveRecord } = tx
    const state = await prepareOpen(request, current, seat, lifetime, saveRecord)
    const { draftID } = state.head
    if (!draftID) return "draft_sent" as const
    if (position.open?.draftID !== draftID) {
      const editors = new Set<Member>()
      const last = current.suffix.at(-1)
      if (last?.kind === "create" && last.draftID === draftID && last.lifetime === lifetime && last.seat) {
        const opener = position.seats.get(last.seat)
        if (opener) editors.add(opener.member)
      }
      position.open = { draftID, editors }
    }
    const opened = position.open.editors
    const active = (member: Member) => opened.has(member)
    if (request.method === "open") return openReply(room, position, state, seat, opened)

    const staged = stageDecision(current, seat, lifetime, request, members.filter(active), "submit", maxReplies)
    if (typeof staged !== "string" && staged.record) {
      await saveRecord(staged.record, staged.retry)
      if (staged.record.kind === "edit") await publish(room, position, staged.reply, operation(staged.record))
    }
    return staged
  }

  async function act(method: Method, request: Request, seat: Seat) {
    const { room, draftID } = request
    if (method === "update" && "update" in request) return "version_mismatch" as const
    const draft = await load(room)
    if (!installed()) throw replaced
    const position = stamp(room, false, draft)
    if (!installed()) throw replaced
    const { members } = position.at
    if (!members.includes(seat.member) && (method !== "catchUp" || members.length)) return "not_member" as const
    if (method === "open") {
      const id = seat.member.memberID
      if (!draft || draft.stored.sent) {
        return save(room, { stored: { draftID: randomUUID(), log: [] }, doc: new SharedText() }, id)
      }
      const ids = editors.get(room) ?? new Set<string>()
      if (ids.has(id)) return view(room, draft, members)
      ids.add(id)
      editors.set(room, ids)
      return announce(room, draft)
    }
    if (method === "catchUp" && draft) return catchUp(view(room, draft, members), request, position.at, position.ops)
    if (!draft || draft.stored.draftID !== draftID) return "draft_sent" as const
    if (method === "update") return update(draft, seat, request, members)
    const { stored, doc } = draft
    if (stored.sent) return "draft_sent" as const
    if (request.expectedVersion !== undefined && request.expectedVersion !== doc.view.version)
      return view(room, draft, members)
    const sent = { draftID, ...doc.view, sentBy: seat.member }
    if (!sent.text.trim()) return "empty_draft" as const
    return save(room, { stored: { ...stored, sent }, doc })
  }

  async function prune(room: RoomKey, notify?: Notify) {
    const { at } = stamp(room, !!notify)
    const position = positions.get(room)
    if (notify) await notify({ room, ...at })
    if (!installed() || positions.get(room) !== position) return
    if (summaryLog?.(room)) {
      if (!position?.open) return
      const opened = position.open.editors
      const remaining = at.members.filter((member) => opened.has(member))
      if (remaining.length === opened.size) return
      position.open.editors = new Set(remaining)
      const { current } = await begin(room)
      const { summary } = read(current)
      if (summary) await publish(room, position, summary)
      return
    }
    const ids = editors.get(room)
    if (!ids) return
    const members = active(room, at.members)
    if (members.length === ids.size) return
    if (members.length) editors.set(room, new Set(members.map((member) => member.memberID)))
    else editors.delete(room)
    const draft = await load(room)
    if (!installed() || !draft || draft.stored.sent || stamp(room).at.lifetime !== at.lifetime) return
    await announce(room, draft)
  }

  // The registered announcer calls prune synchronously with this setup's presence sink.
  // A forwarded announcement already holds the room queue.
  let forwarding: RoomKey | undefined
  const home = {
    forwarding: (room: RoomKey) => forwarding === room,
    forward(room: RoomKey) {
      const announce = sweeps.get(directory)
      if (!announce) throw new HomeError("Summary home unavailable")
      forwarding = room
      try {
        return announce(room)
      } finally {
        forwarding = undefined
      }
    },
    directory,
    generation: legacyGeneration(),
    installed,
    activate,
    summaryLog,
    requireLog,
    logged,
    async snapshotLog(room: RoomKey) {
      requireLog(room)
      return read((await begin(room)).current)
    },
    ready,
    act,
    prune,
    stamp,
    storage,
    append,
    commit,
    inspect,
    async recover(room: RoomKey) {
      return (await begin(room)).current
    },
    async locate(room: RoomKey) {
      return (await ctx.session.get({ sessionID: room })).location.directory
    },
    async snapshot(room: RoomKey) {
      if (summaryLog?.(room)) {
        const { current } = await begin(room)
        const { at } = stamp(room)
        const { summary } = read(current, at)
        return { ...at, ...(summary && { summary: loggedSummary(summary, current.head) }) }
      }
      const draft = await load(room)
      if (!installed()) throw replaced
      const { at } = stamp(room)
      return { ...at, ...(draft && { summary: view(room, draft, at.members) }) }
    },
    stop() {
      if (!installed()) return
      ready?.resolve()
      setups.delete(directory)
      sweeps.delete(directory)
      for (const [room, position] of positions) {
        if (owners.get(room) !== directory) continue
        positions.delete(room)
        live.delete(position.seats)
      }
    },
  }
  return home
}

class HomeError extends Error {}
const replaced = Symbol.for("opencode-together/summary-replaced")

export function summaryDrafts(
  ctx: Plugin.Context,
  presence: Presence,
  now: () => number,
  emit: (event: SummaryEvent) => Promise<void>,
  summaryLog?: (room: RoomKey) => boolean,
  maxReplies = MAX_REPLIES,
  window?: number,
) {
  const generation = legacyGeneration()
  if (generation.drain) throw new Error("Summary service stopped")
  const setup = createHome(ctx, presence, now, emit, summaryLog, maxReplies, window)
  const { directory } = setup
  setups.get(directory)?.stop()
  setups.set(directory, setup)

  async function route<T>(room: RoomKey, run: (home: Home) => Promise<T>, caller: string = directory) {
    if (setup.generation.drain) throw new Error("Summary service stopped")
    try {
      return await serial(room, async () => {
        for (;;) {
          const source = setups.get(caller) ?? setup
          const location = await source.locate(room)
          const owner = owners.get(room)
          if (owner !== undefined && owner !== location) throw new HomeError("Summary location mismatch")
          const home = setups.get(location)
          if (!home) throw new HomeError("Summary home unavailable")
          if (home !== source && (await home.locate(room)) !== location)
            throw new HomeError("Summary location mismatch")
          await home.ready?.promise
          if (!home.installed()) continue
          owners.set(room, location)
          try {
            return await run(home)
          } catch (error) {
            if (error !== replaced) throw error
          }
        }
      })
    } finally {
      releaseOwner(room, presence)
    }
  }

  async function activate(room: RoomKey) {
    const activation = await route(room, (home) => home.activate(room))
    if (activation) await activation.pending
  }

  async function project<T>(room: RoomKey, run: (home: Home) => Promise<T>) {
    const result = await route(room, async (home) => {
      if (home.summaryLog?.(room)) {
        const activation = await home.activate(room)
        if (activation) return activation
      }
      return { value: await run(home) }
    })
    if ("value" in result) return result.value
    await result.pending
    return route(room, run)
  }

  async function inspect(caller: Credentials, input: Inquiry, logged = false) {
    const seat = authenticate(presence, caller, now())
    if (!seat) return "not_member" as const
    if (!setup.installed()) throw new Error("Summary service stopped")
    const { room } = caller
    const query = structuredClone(input)
    return route(room, (home) => {
      if (logged) home.requireLog(room)
      return home.inspect(room, seat, query)
    })
  }

  return {
    activate,
    snapshotLog: (room: RoomKey) => route(room, (home) => home.snapshotLog(room)),
    query(method: "resolve" | "outcome", input: unknown) {
      const caller = input as Credentials & { protocol: string; key: SummaryKey | string; request: Original }
      if (caller.protocol !== "v2") return "invalid_update" as const
      return inspect(caller, method === "resolve" ? { request: caller.request } : { key: caller.key }, true)
    },
    outcome: (caller: Credentials, key: SummaryKey | string) => inspect(caller, { key }),
    resolve: (caller: Credentials, request: Original) => inspect(caller, { request }),
    async act(method: Method, input: unknown) {
      const request = input as Request
      const seat = authenticate(presence, request, now())
      if (!seat) return "not_member" as const
      if (!setup.installed()) throw new Error("Summary service stopped")
      if ("protocol" in request && request.protocol === "v2") {
        const copy = structuredClone(request)
        if (method === "open") await activate(request.room)
        return route(request.room, (home) => home.logged(method, copy, seat))
      }
      if (summaryLog?.(request.room))
        return project(request.room, (home) => home.logged(method, structuredClone(request), seat, "v1"))
      return project(request.room, (home) => home.act(method, request, seat))
    },
    async commit(input: CommitRequest) {
      const seat = authenticate(presence, input, now())
      if (!seat) return "not_member" as const
      if (!setup.installed()) throw new Error("Summary service stopped")
      const request = structuredClone(input)
      return route(request.room, (home) => home.commit(request, seat))
    },
    initialize(room: RoomKey, streamID: string) {
      return route(room, (home) => home.storage(room).initialize(streamID))
    },
    recover(room: RoomKey) {
      return route(room, (home) => home.recover(room))
    },
    append(room: RoomKey, records: RoomRecord[], retry: RetryState) {
      return route(room, (home) => home.append(room, records, retry))
    },
    async migrate(room: RoomKey, streamID: string) {
      // Start the drain under the queue, then release our own tail before waiting for it.
      const { pending } = await route(room, async (home) => ({
        pending: home.storage(room).migrate(streamID, presence),
      }))
      return pending
    },
    stop: setup.stop,
    async prune(room: RoomKey, notify?: Notify) {
      if (setup.forwarding(room)) return setup.prune(room, notify)
      if (setup.generation.drain) return
      const owner = owners.get(room)
      if (owner) setups.get(owner)?.stamp(room)
      return route(room, (home) => (notify && home !== setup ? home.forward(room) : home.prune(room, notify)))
    },
    own(announce: (room: RoomKey) => Promise<void>) {
      setup.ready?.resolve()
      if (!setup.installed()) return
      sweeps.set(directory, announce)
    },
    sweep(room: RoomKey) {
      if (setup.generation.drain || !setup.installed()) return
      const owner = owners.get(room)
      if (owner && !setups.has(owner)) {
        releaseOwner(room, presence)
        return
      }
      if (owner) setups.get(owner)?.stamp(room)
      // A timer has no caller to retry a move. Leave the new location to the next join.
      return route(room, (home) => home.forward(room), owner).catch((error) => {
        if (!(error instanceof HomeError)) throw error
      })
    },
    snapshot(room: RoomKey) {
      return project(room, (home) => home.snapshot(room))
    },
  }
}
