import { createHash } from "node:crypto"
import type { Credentials } from "./presence.ts"
import type { SummaryCursor, SummaryRead, TextDiff } from "./rpc.ts"

type Check<T> = (value: unknown) => value is T
type Value<C> = C extends Check<infer T> ? T : never
type Fields = Record<string, Check<unknown>>
type Shape<F extends Fields> = {
  [K in keyof F as undefined extends Value<F[K]> ? never : K]: Value<F[K]>
} & { [K in keyof F as undefined extends Value<F[K]> ? K : never]?: Value<F[K]> }

function shape<F extends Fields>(fields: F, valid?: (v: Shape<F>) => boolean): Check<Shape<F>> {
  return (v): v is Shape<F> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false
    if (Object.keys(v).some((k) => !Object.hasOwn(fields, k))) return false
    for (const key in fields) if (!fields[key](Reflect.get(v, key))) return false
    return !valid || valid(v as Shape<F>)
  }
}
function either<C extends Check<unknown>[]>(...checks: C): Check<Value<C[number]>> {
  return (v): v is Value<C[number]> => checks.some((check) => check(v))
}
function one<const T>(...values: T[]): Check<T> {
  return (v): v is T => values.some((x) => v === x)
}
function list<T>(check: Check<T>): Check<T[]> {
  return (v): v is T[] => Array.isArray(v) && Array.from(v).every(check)
}
const optional = <T>(check: Check<T>) => either(one(undefined), check)
const nullable = <T>(check: Check<T>) => either(one(null), check)
const unicode = (v: unknown): v is string => typeof v === "string" && v.isWellFormed()
const id = (v: unknown): v is string => unicode(v) && v.length > 0
const nat = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const count = (v: unknown): v is number => nat(v) && v <= 0xffffffff
const label = (v: unknown): v is string => id(v) && [...v].length <= 128
const hex = (v: unknown): v is string => id(v) && /^#[0-9a-f]{6}$/i.test(v)
const colour = shape({ dark: hex, light: hex })
const member = shape({ memberID: id, name: id, initial: id, icon: id, colour })
const members = list(member)
const message = shape({ id, at: nat, from: member, text: unicode, reportTitle: optional(id) })
const content = { draftID: id, version: unicode, text: unicode, update: id }
const draft = { ...content, editors: members, sentBy: optional(member) }
const summary = shape(draft)
const range = shape({ start: nat, remove: nat, insert: unicode })
function ranges(v: unknown): v is Value<typeof range>[] {
  if (!list(range)(v)) return false
  let end = 0
  let size = 0
  for (const { start, remove, insert } of v) {
    if (start < end) return false
    end = start + remove
    size += [...insert].length
    if (!nat(end) || size > 65_536) return false
  }
  return true
}
const legacy = { seq: optional(nat), requestID: optional(label) }
const op = shape(
  { writer: member, ...legacy, previousVersion: unicode, version: id, ranges },
  (v) => v.requestID === undefined || v.seq !== undefined,
)
const status = one("frozen", "attempted", "delivered", "delivery_unknown")
const position = { streamID: id, offset: nat, order: nat }
const cursor = shape(
  { ...position, draftID: nullable(id), version: nullable(unicode), count, sendStatus: nullable(status) },
  (v) =>
    v.order <= v.offset && (v.draftID === null ? v.version === null && !v.count && !v.sendStatus : v.version !== null),
)
const committedVersion = nullable(count)
const result = either(shape({ committedVersion }), one("invalid_update", "empty_draft", "stale_base", "fenced"))
const v2 = one("v2")
const ack = { ...draft, memberID: id, seq: nat, replayed: one(true, false), committedVersion }
const delta = shape({ version: id, update: id, request: optional(id) })
const decision = one("edit", "noop", "reject", "condition", "fence", "freeze")

function canonical(v: { draftID: string; seq: number | null; requestID: string | null }, seat: string) {
  return v.seq !== null && v.requestID === JSON.stringify(["v2", v.draftID, seat, v.seq])
}
const action = { method: one("update", "send"), kind: decision, fingerprint: id, result }
const delivery = { sendID: nullable(id), sendStatus: optional(status) }
const state = { draftID: id, version: unicode, count }
const decisionFields = { ...action, ...delivery, ...state }
function matches({ kind, result: value, count, method, sendID, sendStatus, draftID }: Shape<typeof decisionFields>) {
  if (kind !== "freeze" && (sendID !== null || sendStatus !== undefined)) return false
  if (kind === "freeze" && (method !== "send" || sendID !== `msg_${draftID}`)) return false
  if ((kind === "edit" || kind === "noop") && method !== "update") return false
  if (kind === "fence") return value === "fenced"
  if (kind === "reject")
    return method === "send" ? value === "empty_draft" : value === "invalid_update" || value === "stale_base"
  return typeof value === "object" && value.committedVersion === (kind === "condition" ? null : count)
}

function methods(expected: string) {
  const room = one(expected)
  const live = { room, lifetime: id, order: nat }
  const read = { room, protocol: v2, lifetime: id, members, summary: nullable(summary), cursor, floor: cursor }
  const snapshot = { ...read, messages: list(message) }
  const botGrant = shape({ room, memberID: id, botKey: id })
  function consistent({ cursor, floor, summary }: Shape<typeof read>) {
    if (floor.streamID !== cursor.streamID || floor.offset > cursor.offset || floor.order > cursor.order) return false
    return summary ? summary.draftID === cursor.draftID && summary.version === cursor.version : cursor.draftID === null
  }
  const proof = { ...position, room, protocol: v2, ...decisionFields }
  const key = { seq: nat, requestID: id }
  const evidence = { ...proof, ...key, seat: id }
  const prior = { previousDraftID: nullable(id), previousVersion: nullable(unicode) }
  const input = { base: nullable(unicode), condition: nullable(unicode), fingerprint: nullable(id) }
  const author = { lifetime: id, seat: id, writer: member, protocol: one("v1", "v2") }
  const change = { seq: nullable(nat), requestID: nullable(id), delta: nullable(delta), ranges }
  const fields = { ...position, room, ...state, ...delivery, ...author, ...prior, ...input, ...change }
  const recordFields = {
    ...fields,
    method: one("open", "update", "send", "resolve"),
    kind: either(decision, one("create", "attempt", "close")),
    result: either(result, one(null, "delivered", "delivery_unknown")),
  }
  function valid(v: Shape<typeof recordFields>) {
    const { kind, method, seq, requestID, fingerprint, base, delta, version } = v
    if (!v.offset || v.order > v.offset) return false
    if (kind !== "fence" && v.writer.memberID !== v.seat) return false
    if (kind !== "edit" && (delta || v.ranges.length)) return false
    if (kind === "create") {
      if (seq !== null || requestID || v.result || fingerprint || base !== null || v.condition !== null) return false
      return method === "open" && !v.sendID && !v.sendStatus && !version && !v.count
    }
    if (!fingerprint || v.previousVersion === null || v.previousDraftID !== null) return false
    if (v.protocol === "v2") {
      if (!canonical(v, v.seat)) return false
    } else if (method !== "update" || (requestID && (!label(requestID) || seq === null))) return false
    if (kind === "edit") {
      if (delta?.version !== version || version === v.previousVersion || !v.count) return false
    } else if (v.previousVersion !== version) return false
    if ((kind === "fence") !== (method === "resolve") || method === "open") return false
    if (method !== "resolve" && (method === "send") !== (base === null)) return false
    if ((kind === "attempt" || kind === "close") && v.sendID !== `msg_${v.draftID}`) return false
    if (kind === "attempt") return method === "send" && v.result === null
    if (kind === "close") return method === "send" && (v.result === "delivered" || v.result === "delivery_unknown")
    return (
      result(v.result) &&
      matches({ ...v, kind, method: base === null ? "send" : "update", fingerprint, result: v.result })
    )
  }
  const original = shape(recordFields, valid)
  const record = shape(
    { ...recordFields, freeze: optional(original) },
    (v) =>
      valid(v) && (!v.freeze || (v.kind === "close" && v.freeze.kind === "freeze" && v.freeze.sendID === v.sendID)),
  )
  const known = shape(evidence, (v) => canonical(v, v.seat) && matches(v))
  const full = (v: unknown): v is Value<typeof original> => original(v) && v.protocol === "v2" && decision(v.kind)
  const found = either(
    shape({ status: one("record"), proof: full }),
    shape({ status: one("historical"), proof: either(known, full) }),
  )
  function mutation(method: "update" | "send") {
    const reply = shape(
      { ...ack, ...proof, ...key },
      (v) =>
        v.method === method &&
        canonical(v, v.memberID) &&
        matches(v) &&
        v.committedVersion === (typeof v.result === "object" ? v.result.committedVersion : null),
    )
    return either(
      reply,
      shape(
        { historical: full },
        ({ historical: v }) => v.method === method || (v.kind === "fence" && (v.base === null) === (method === "send")),
      ),
    )
  }
  const reason = one("expired", "future", "foreign_stream", "mismatch", "empty")
  const replay = shape(
    { ...read, kind: one("replay"), records: list(record) },
    (v) => consistent(v) && v.records.every((r) => r.streamID === v.cursor.streamID),
  )
  return {
    join: shape({ ...snapshot, memberID: id, secret: id }, (v) => consistent(v)),
    snapshot: shape(
      { ...snapshot, botGrant: optional(botGrant) },
      (v) => consistent(v) && (!v.botGrant || v.members.some((m) => m.memberID === v.botGrant?.memberID)),
    ),
    open: shape({ ...read, summary, nextSeq: nullable(nat) }, (v) => consistent(v)),
    catchUp: either(
      replay,
      shape({ ...read, kind: one("snapshot"), reason }, (v) => consistent(v)),
    ),
    presence: shape({ ...live, members }),
    chat: shape({ room, message }),
    summary: shape({ ...live, summary, op: optional(op) }, (v) => !v.op || v.op.version === v.summary.version),
    record,
    update: either(mutation("update"), shape({ ...ack, requestID: optional(label) })),
    send: mutation("send"),
    outcome: either(found, shape({ status: one("unknown") })),
    resolve: either(found, shape({ status: one("unknown"), admission: one("impossible"), barrier: shape(position) })),
  }
}

type Methods = ReturnType<typeof methods>
export function decodeSummary<M extends keyof Methods>(
  method: M,
  room: string,
  value: unknown,
): Value<Methods[M]> | undefined {
  if (!label(room)) return
  const checks = methods(room)
  if (Object.hasOwn(checks, method) && checks[method](value)) return structuredClone(value) as Value<Methods[M]>
}

type Diff = TextDiff | readonly TextDiff[]
type Call = (method: "update" | "send" | "outcome" | "resolve", input: object) => Promise<unknown>

function prepare({ room, memberID }: Credentials, at: SummaryCursor, seq: number, diff?: Diff) {
  if (!cursor(at) || !at.draftID || at.version === null || at.sendStatus || !nat(seq))
    throw new Error("Invalid summary request")
  const { draftID, version } = at
  const protocol = "v2"
  const requestID = JSON.stringify([protocol, draftID, memberID, seq])
  const key = { protocol, room, draftID, memberID, seq, requestID, expectedVersion: version } as const
  const changes = diff === undefined ? [] : Array.isArray(diff) ? diff : [diff]
  if (!ranges(changes) || (diff !== undefined && !changes.length)) throw new Error("Invalid summary ranges")
  const request =
    diff === undefined
      ? Object.freeze({ ...key, method: "send" } as const)
      : Object.freeze({
          ...key,
          method: "update" as const,
          version,
          diff: Object.freeze(changes.map((range) => Object.freeze({ ...range }))),
        })
  const base = request.method === "update" ? version : null
  const edits = changes.map(({ start, remove, insert }) => [start, remove, insert])
  const tuple = [protocol, room, request.method, draftID, memberID, seq, base, version, edits]
  const fingerprint = createHash("sha256").update(JSON.stringify(tuple)).digest("hex")
  return { request, cursor: Object.freeze({ ...at }), fingerprint } as const
}

type Pending = ReturnType<typeof prepare>
type Proof = Exclude<Value<Methods["outcome"]>, { status: "unknown" }>["proof"]
type Ack = Extract<Value<Methods["send"]>, { memberID: string }>

function belongs({ request, cursor, fingerprint }: Pending, proof: Proof | Ack) {
  const seat = "seat" in proof ? proof.seat : proof.memberID
  if ("base" in proof) {
    const base = request.method === "update" ? request.version : null
    if (proof.base !== base || proof.condition !== request.expectedVersion) return false
  }
  return (
    proof.streamID === cursor.streamID &&
    proof.draftID === request.draftID &&
    seat === request.memberID &&
    proof.seq === request.seq &&
    proof.requestID === request.requestID &&
    proof.fingerprint === fingerprint &&
    (proof.method === request.method || (proof.kind === "fence" && proof.method === "resolve"))
  )
}

function summarySeat({ room, memberID, secret }: Credentials) {
  if (!label(room) || !id(memberID) || !id(secret)) throw new Error("Invalid summary credentials")
  return { room, memberID, secret, protocol: "v2" } as const
}

export function bindSummary(credentials: Credentials, call: Call) {
  const seat = summarySeat(credentials)
  const { room, secret } = seat

  async function submit(pending: Pending) {
    const { method, ...input } = structuredClone(pending.request)
    const value = decodeSummary(method, room, await call(method, { ...input, secret }))
    if (!value) return
    if ("historical" in value) return belongs(pending, value.historical) ? value : undefined
    if ("protocol" in value && belongs(pending, value)) return value
  }

  return {
    dispatch(at: SummaryCursor, seq: number, diff?: Diff) {
      const pending = prepare(seat, at, seq, diff)
      return Object.freeze({ ...pending, reply: submit(pending) })
    },
    async outcome(pending: Pending) {
      if (pending.request.room !== room) return
      const value = decodeSummary("outcome", room, await call("outcome", { ...seat, key: pending.request.requestID }))
      if (value && (value.status === "unknown" || belongs(pending, value.proof))) return value
    },
    async resolve(pending: Pending) {
      if (pending.request.room !== room) return
      const request = structuredClone(pending.request)
      const value = decodeSummary("resolve", room, await call("resolve", { ...seat, request }))
      if (!value) return
      if (value.status !== "unknown") return belongs(pending, value.proof) ? value : undefined
      const { streamID, offset, order } = pending.cursor
      const barrier = value.barrier
      if (
        barrier.streamID === streamID &&
        barrier.offset >= offset &&
        barrier.order >= order &&
        barrier.order <= barrier.offset
      )
        return value
    },
  }
}

type ReadMethod = "open" | "snapshot" | "catchUp"
type Transport = {
  call(method: ReadMethod | Parameters<Call>[0], input: object): Promise<unknown>
  subscribe(receive: (name: "record" | "presence" | "summary", data: unknown) => void): () => void
  connected(reconnect: () => void): () => void
  schedule?(ms: number, run: () => void): () => void
}

function schedule(ms: number, run: () => void) {
  const timer = setTimeout(run, ms)
  return () => clearTimeout(timer)
}

type LogRecord = Value<Methods["record"]>

function afterRecord({ streamID, offset, order, draftID, version, count, kind, result }: LogRecord): SummaryCursor {
  let sendStatus: SummaryCursor["sendStatus"] = null
  if (kind === "freeze") sendStatus = "frozen"
  if (kind === "attempt") sendStatus = "attempted"
  if (kind === "close" && (result === "delivered" || result === "delivery_unknown")) sendStatus = result
  return { streamID, offset, order, draftID, version, count, sendStatus }
}

function sameCursor(a: SummaryCursor, b: SummaryCursor) {
  return (
    a.streamID === b.streamID &&
    a.offset === b.offset &&
    a.order === b.order &&
    a.draftID === b.draftID &&
    a.version === b.version &&
    a.count === b.count &&
    a.sendStatus === b.sendStatus
  )
}

function closed(at: SummaryCursor) {
  return at.sendStatus === "delivered" || at.sendStatus === "delivery_unknown"
}

function follows(at: SummaryCursor, r: LogRecord) {
  if (r.offset !== at.offset + 1 || r.previousVersion !== at.version) return false
  const edits = r.kind === "edit" ? 1 : 0
  if (r.order !== at.order + edits) return false
  if (r.kind === "create")
    return (!at.draftID || closed(at)) && r.previousDraftID === at.draftID && r.draftID !== at.draftID
  if (r.draftID !== at.draftID || r.count !== at.count + edits) return false
  if (r.kind === "attempt") return at.sendStatus === "frozen"
  if (r.kind === "close") return at.sendStatus === "attempted"
  return at.sendStatus === null
}

function applyRanges(text: string, edits: readonly TextDiff[]) {
  let end = 0
  let result = ""
  for (const { start, remove, insert } of edits) {
    if (start + remove > text.length) return
    if ((text.codePointAt(start - 1) ?? 0) > 0xffff || (text.codePointAt(start + remove - 1) ?? 0) > 0xffff) return
    result += text.slice(end, start) + insert
    end = start + remove
  }
  return result + text.slice(end)
}

function transform(edits: readonly TextDiff[], over: readonly TextDiff[], afterTies: boolean) {
  const result: TextDiff[] = []
  let index = 0
  let shift = 0
  let removedThrough = 0

  // Positions arrive in order. All positions inside a deletion map to the same point.
  function project(position: number, includeTies: boolean) {
    while (index < over.length) {
      const { start, remove, insert } = over[index]
      if (start > position || (start === position && !includeTies)) break
      shift += insert.length - remove
      removedThrough = start + remove
      index++
    }
    return Math.max(position, removedThrough) + shift
  }

  for (const { start, remove, insert } of edits) {
    if (insert) result.push({ start: project(start, afterTies), remove: 0, insert })
    // Delete only original text, stopping before and resuming after each concurrent insertion.
    const end = start + remove
    let position = start
    while (position < end) {
      const from = project(position, true)
      position = Math.min(end, over[index]?.start ?? end)
      const to = project(position, false)
      if (to > from) result.push({ start: from, remove: to - from, insert: "" })
    }
  }
  return result
}

export function transformSummary(text: string, peer: readonly TextDiff[], local: readonly (readonly TextDiff[])[]) {
  if (!unicode(text) || !ranges(peer) || applyRanges(text, peer) === undefined) return
  let remote = peer.filter((edit) => edit.remove || edit.insert).map((edit) => ({ ...edit }))
  const batches: TextDiff[][] = []
  for (const batch of local) {
    if (!ranges(batch)) return
    const next = applyRanges(text, batch)
    if (next === undefined) return
    batches.push(transform(batch, remote, true))
    remote = transform(remote, batch, false)
    text = next
  }
  return { peer: remote, local: batches }
}

function catchesUp(current: SummaryRead, next: Value<Methods["catchUp"]>) {
  let at = current.cursor
  if (next.kind === "snapshot") {
    if (!next.members.length) return next.reason === "empty"
    return next.reason === (at.offset < next.floor.offset ? "expired" : "mismatch")
  }
  if (at.offset < next.floor.offset || !next.members.length) return false
  let text = current.summary?.text ?? ""
  for (const record of next.records) {
    if (!follows(at, record)) return false
    at = afterRecord(record)
    if (record.kind === "create") text = ""
    if (record.kind !== "edit") continue
    const result = applyRanges(text, record.ranges)
    if (result === undefined) return false
    text = result
  }
  return sameCursor(at, next.cursor) && text === next.summary?.text
}

function advances(current: SummaryRead, next: Value<Methods[ReadMethod]>) {
  const a = current.cursor
  const b = next.cursor
  if (a.streamID !== b.streamID || b.offset < a.offset || b.order < a.order) return false
  const edits = b.order - a.order
  if (edits > b.offset - a.offset || next.floor.offset < current.floor.offset) return false
  if (next.floor.offset === current.floor.offset && !sameCursor(current.floor, next.floor)) return false
  if (next.floor.offset === a.offset && !sameCursor(a, next.floor)) return false
  if (a.offset === b.offset && !sameCursor(a, b)) return false
  if (a.draftID === b.draftID) {
    if (b.count !== a.count + edits || (a.version === b.version) !== (edits === 0)) return false
    if (!edits && current.summary?.text !== next.summary?.text) return false
  }
  return !("kind" in next) || catchesUp(current, next)
}

type CountPoint = Pick<SummaryCursor, "draftID" | "version" | "order" | "count">
type DraftCounts = {
  orderMinusCount: number
  counts: Map<string, number>
  versions: Map<number, string>
}

function verifiedCounts() {
  const drafts = new Map<string, DraftCounts>()
  return (points: CountPoint[]) => {
    const batch = new Map<string, DraftCounts>()
    for (const { draftID, version, order, count } of points) {
      if (draftID === null || version === null) continue
      if ((count === 0) !== (version === "")) return false
      // Imports can start with edits, and replacement drafts keep the room's order.
      const known = drafts.get(draftID)
      let added = batch.get(draftID)
      if (!added) {
        added = { orderMinusCount: known?.orderMinusCount ?? order - count, counts: new Map(), versions: new Map() }
        batch.set(draftID, added)
      }
      if (added.orderMinusCount !== order - count) return false
      const priorCount = known?.counts.get(version) ?? added.counts.get(version)
      const priorVersion = known?.versions.get(count) ?? added.versions.get(count)
      if (priorCount !== undefined && priorCount !== count) return false
      if (priorVersion !== undefined && priorVersion !== version) return false
      added.counts.set(version, count)
      added.versions.set(count, version)
    }
    for (const [id, added] of batch) {
      const known = drafts.get(id)
      if (!known) {
        drafts.set(id, added)
        continue
      }
      for (const [version, count] of added.counts) {
        known.counts.set(version, count)
        known.versions.set(count, version)
      }
    }
    return true
  }
}

// Keep original spans distinct from inserted text, even when a replacement looks identical.
function residual(length: number, batches: TextDiff[][]) {
  type Piece = string | { start: number; length: number }
  let pieces: Piece[] = [{ start: 0, length }]
  for (const batch of batches) {
    const next: Piece[] = []
    let index = 0
    let base = 0
    let position = 0
    const advance = (end: number, keep: boolean) => {
      while (position < end && index < pieces.length) {
        const piece = pieces[index]
        const from = position - base
        const to = Math.min(piece.length, end - base)
        if (keep)
          next.push(
            typeof piece === "string" ? piece.slice(from, to) : { start: piece.start + from, length: to - from },
          )
        position = base + to
        if (to === piece.length) {
          base = position
          index++
        }
      }
    }
    for (const { start, remove, insert } of batch) {
      advance(start, true)
      advance(start + remove, false)
      const last = next.at(-1)
      if (typeof last === "string") next[next.length - 1] = last + insert
      else if (insert) next.push(insert)
    }
    advance(Infinity, true)
    pieces = next
  }
  const edits: TextDiff[] = []
  let start = 0
  let insert = ""
  for (const piece of [...pieces, { start: length, length: 0 }]) {
    if (typeof piece === "string") {
      insert += piece
      continue
    }
    if (insert || piece.start > start) edits.push({ start, remove: piece.start - start, insert })
    start = piece.start + piece.length
    insert = ""
  }
  return edits
}

function splitBatches(edits: TextDiff[]) {
  const batches: TextDiff[][] = [[]]
  let batch = batches[0]
  let remaining = 65_536
  let shift = 0
  let delta = 0
  for (const edit of edits) {
    const points = [...edit.insert]
    let remove = edit.remove
    let offset = 0
    do {
      if (!remaining) {
        shift += delta
        delta = 0
        remaining = 65_536
        batch = []
        batches.push(batch)
      }
      const insert = points.slice(offset, offset + remaining).join("")
      batch.push({ start: edit.start + shift + edit.remove - remove, remove, insert })
      delta += insert.length - remove
      remove = 0
      const used = Math.min(remaining, points.length - offset)
      offset += used
      remaining -= used
    } while (offset < points.length)
  }
  return batches
}

type Waiting = {
  pending: Pending
  covered: number
  tail: TextDiff[][]
  result?: Value<Methods["resolve"]>
  cancel?: () => void
}

export function followSummary(credentials: Credentials, transport: Transport) {
  const seat = summarySeat(credentials)
  const { room, protocol } = seat
  const remember = verifiedCounts()
  const listeners = new Set<() => void>()
  const hints = new Map<number, { cursor: SummaryCursor; readID: number }>()
  let current: SummaryRead | undefined
  let phase: "reading" | "followUp" | "idle" | "disposed" = "reading"
  let generation = 0
  let readID = 0
  let backoff = 250
  let cancel: (() => void) | undefined
  let unsubscribe: (() => void) | undefined
  let nextSeq = 0
  let waiting: Waiting | undefined
  let gap = false
  let visible: string | undefined
  let local: TextDiff[][] = []
  let outcome: "pending" | "excluded" | Proof["kind"] | undefined

  function writable(): SummaryCursor | undefined {
    if (
      waiting ||
      !nat(nextSeq) ||
      phase !== "idle" ||
      !current?.summary ||
      current.cursor.sendStatus ||
      current.summary.sentBy
    )
      return
    if (current.members.some((m) => m.memberID === seat.memberID)) return { ...current.cursor }
  }

  function type(diff: Diff) {
    const batch = Array.isArray(diff) ? diff : [diff]
    if (phase === "disposed" || visible === undefined || !ranges(batch) || !batch.length) return false
    const next = applyRanges(visible, batch)
    if (next === undefined) return false
    visible = next
    local.push(structuredClone(batch))
    for (const listener of listeners) listener()
    return true
  }

  function update(diff?: Diff) {
    const at = writable()
    if (!at || !current?.summary) return false
    const base = current.summary.text
    const edits = residual(base.length, local)
    const changes = diff === undefined ? edits : Array.isArray(diff) ? diff : [diff]
    if (!changes.length) return false

    if (diff !== undefined) {
      if (!ranges(changes) || applyRanges(base, changes) === undefined) return false
      if (
        edits.length &&
        (edits.length !== changes.length ||
          edits.some(
            ({ start, remove, insert }, i) =>
              start !== changes[i].start || remove !== changes[i].remove || insert !== changes[i].insert,
          ))
      )
        return false
    }
    const batches = diff === undefined ? splitBatches(edits) : [structuredClone(changes)]
    const client = bindSummary(seat, async (method, input) => {
      const value = await transport.call(method, input).catch((error: unknown) => error)
      if (waiting === work && value && typeof value === "object" && "type" in value && value.type === "not_member")
        dispose()
      return value
    })
    const pending = client.dispatch(at, nextSeq++, batches[0])
    // A refused request still needs the original boundaries between adjacent replacements.
    if (!edits.length) {
      local = batches
      visible = applyRanges(base, batches[0])
    }
    const work: Waiting = { pending, covered: local.length, tail: batches.slice(1) }
    waiting = work
    outcome = "pending"
    let delay = 250
    let alarm: () => void

    function after(ms: number, run: () => void) {
      work.cancel?.()
      function fire() {
        if (waiting === work && alarm === fire && !work.result) run()
      }
      alarm = fire
      work.cancel = (transport.schedule ?? schedule)(ms, fire)
      return fire
    }

    async function resolve() {
      const retry = after(10_000, () => {
        after(delay, resolve)
        delay = Math.min(delay * 2, 5_000)
      })
      const result = await client.resolve(pending).catch(() => undefined)
      if (waiting !== work || alarm !== retry) return
      if (!result || (result.status !== "unknown" && !verify(pending, result))) return retry()
      work.cancel?.()
      work.result = result
      if (result.status !== "unknown") outcome = result.proof.kind
      rebase()
      for (const listener of listeners) listener()
    }

    // Even a well-formed acknowledgement can give the wrong decision.
    const check = after(10_000, resolve)
    void pending.reply.then(check, check)
    for (const listener of listeners) listener()
    return true
  }

  function replay(work: Waiting, records: LogRecord[], head: SummaryCursor) {
    const { pending, result } = work
    const matches = records.filter((r) => r.protocol === "v2" && r.requestID === pending.request.requestID)
    const [own] = matches
    const known = result?.status === "unknown" ? undefined : result?.proof
    if (own) {
      if (
        known &&
        (own.offset !== known.offset ||
          own.kind !== known.kind ||
          own.version !== known.version ||
          (typeof own.result === "string" && own.result !== known.result))
      )
        return false
      if (matches.length !== 1 || !compatible(pending, own)) return false
      return own.kind
    }
    if (known) return known.offset <= head.offset ? false : undefined
    if (result?.status === "unknown") {
      const { offset, order } = result.barrier
      if (head.offset < offset) return
      const through = records.find((r) => r.offset === offset) ?? current?.cursor
      return through?.order === order ? "excluded" : false
    }
    // With complete replay, a peer changing the reviewed version or freezing it rules out any later success.
    if (head.order > pending.cursor.order || head.sendStatus || head.draftID !== pending.cursor.draftID)
      return "excluded"
  }

  function arm(ms: number, run: () => void) {
    const attempt = ++readID
    cancel?.()
    cancel = (transport.schedule ?? schedule)(ms, () => {
      if (attempt === readID) run()
    })
    return attempt
  }

  const open = () => void read("open")
  const catchUp = () => void read(current ? "catchUp" : "open")

  function rebase() {
    if (phase === "idle") catchUp()
    else if (phase === "reading") phase = "followUp"
  }

  function retry(method: ReadMethod) {
    arm(backoff, () => void read(method))
    backoff = Math.min(backoff * 2, 5_000)
  }

  function verify(pending: Pending, outcome: unknown) {
    if (phase === "disposed" || pending.request.room !== room) return false
    const value = decodeSummary("outcome", room, outcome)
    if (!value || value.status === "unknown") return false
    return compatible(pending, value.proof) && remember([pending.cursor, value.proof])
  }

  function compatible(pending: Pending, proof: Proof) {
    const head = current?.cursor
    if (!head || proof.streamID !== head.streamID || !belongs(pending, proof)) return false
    const ahead = proof.offset > head.offset
    const orderGap = ahead ? proof.order - head.order : head.order - proof.order
    const offsetGap = Math.abs(proof.offset - head.offset)
    if (orderGap < 0 || orderGap > offsetGap) return false
    if (ahead && (proof.kind === "edit" ? orderGap === 0 : orderGap === offsetGap)) return false
    // A replacement consumes a non-edit offset before the new draft's edits.
    if (proof.draftID !== head.draftID && (ahead || orderGap === offsetGap || orderGap < head.count)) return false
    const { cursor, request } = pending
    const edits = proof.order - cursor.order
    const offsets = proof.offset - cursor.offset
    if (edits < 0 || edits > offsets) return false
    if (proof.kind === "edit") {
      if (edits !== 1 || ("previousVersion" in proof && proof.previousVersion !== request.expectedVersion)) return false
    } else {
      if (edits === offsets) return false
      if ((proof.kind === "noop" || proof.kind === "freeze") && edits !== 0) return false
      if (proof.kind === "condition" && edits === 0) return false
    }
    return true
  }

  function rebaseLocal(records: LogRecord[]) {
    let base = current?.summary?.text ?? ""
    let batches = local
    for (const r of records) {
      if (!batches.length) break
      if (r.kind !== "edit" && r.kind !== "noop") continue
      const next = applyRanges(base, r.ranges)
      if (next === undefined) return
      if (waiting && r.protocol === "v2" && r.requestID === waiting.pending.request.requestID) {
        const { request } = waiting.pending
        if (request.method !== "update" || applyRanges(base, request.diff) !== next) return
        batches = [...waiting.tail, ...batches.slice(waiting.covered)]
      } else if (r.kind === "edit") {
        const merged = transformSummary(base, r.ranges, batches)
        if (!merged) return
        batches = merged.local
      }
      base = next
    }
    return batches
  }

  async function read(method: ReadMethod) {
    if (phase === "disposed") return
    phase = "reading"
    const attempt = arm(10_000, () => retry(method))
    const input = method === "catchUp" ? { ...seat, after: { ...current?.cursor } } : { ...seat }
    let value: unknown
    try {
      value = await transport.call(method, input)
    } catch (error) {
      value = error
    }
    if (attempt !== readID) return
    if (value && typeof value === "object" && "type" in value) {
      if (value.type === "not_member") return dispose()
      if (value.type === "draft_sent" && method !== "open") return open()
    }
    const next = decodeSummary(method, room, value)
    if (!next || (current && !advances(current, next))) return retry(method)
    const { lifetime, members, summary, cursor, floor } = next
    const records = "records" in next ? next.records : []
    const canRebase = records.length > 0 && cursor.draftID === current?.cursor.draftID
    if (!canRebase && !waiting && current?.summary && !residual(current.summary.text.length, local).length) local = []
    if (local.length && cursor.offset !== current?.cursor.offset && !canRebase) {
      if (method !== "catchUp") return catchUp()
      retry(method)
      if (!gap) {
        gap = true
        for (const listener of listeners) listener()
      }
      return
    }
    const decision = waiting && replay(waiting, records, cursor)
    if (decision === false) return retry("catchUp")
    const batches = rebaseLocal(records)
    if (!batches) return retry("catchUp")
    if (!remember([floor, ...records, cursor])) return retry(method)
    if (!summary || closed(cursor)) {
      return method === "open" ? retry(method) : open()
    }
    if (decision) {
      waiting?.cancel?.()
      waiting = undefined
      outcome = decision
    }
    gap = false
    const edits = residual(summary.text.length, batches)
    local = waiting || edits.length ? batches : []
    visible = applyRanges(summary.text, edits)
    if (cursor.draftID !== current?.cursor.draftID) nextSeq = 0
    if ("nextSeq" in next) nextSeq = Math.max(nextSeq, next.nextSeq ?? Infinity)
    for (const r of records) {
      if (r.protocol === "v2" && r.seat === seat.memberID && r.draftID === cursor.draftID && r.seq !== null)
        nextSeq = Math.max(nextSeq, r.seq + 1)
    }
    current = { room, protocol, lifetime, members, summary, cursor, floor }
    backoff = 250
    settled(cursor)
    for (const listener of listeners) listener()
  }

  function settled(head: SummaryCursor) {
    let again = phase === "followUp"
    for (const { cursor, readID: seen } of hints.values()) {
      if (cursor.streamID !== head.streamID || cursor.offset < head.offset || sameCursor(cursor, head))
        hints.delete(cursor.offset)
      else if (seen === readID) again = true
    }
    // Keep disproved targets through a follow-up so duplicates cannot keep the gate closed.
    if (again) return catchUp()
    hints.clear()
    phase = "idle"
    arm(5_000, rebase)
  }

  function watch(method: "open" | "snapshot") {
    if (phase === "disposed") return
    const active = ++generation
    unsubscribe?.()
    hints.clear()
    phase = "reading"
    unsubscribe = transport.subscribe((name, data) => {
      if (active !== generation) return
      const event = decodeSummary(name, room, data)
      if (!event) return
      const at = current?.cursor
      if (!("offset" in event)) return rebase()
      if (at && (event.streamID !== at.streamID || event.offset < at.offset)) return
      const cursor = afterRecord(event)
      if (at && sameCursor(cursor, at)) return
      const previous = hints.get(cursor.offset)
      if (!previous || !sameCursor(previous.cursor, cursor)) hints.set(cursor.offset, { cursor, readID })
      if (phase === "idle") catchUp()
    })
    void read(method)
  }

  function dispose() {
    if (phase === "disposed") return
    phase = "disposed"
    generation++
    readID++
    cancel?.()
    waiting?.cancel?.()
    waiting = undefined
    unsubscribe?.()
    disconnect()
    hints.clear()
    listeners.clear()
  }

  const disconnect = transport.connected(() => watch(current ? "snapshot" : "open"))
  watch("open")
  return {
    state: () => structuredClone(current),
    verify,
    writable,
    type,
    text: () => visible,
    update,
    outcome: () => outcome,
    gap: () => gap,
    subscribe(listener: () => void) {
      if (phase !== "disposed") listeners.add(listener)
      return () => listeners.delete(listener)
    },
    open,
    rebase,
    dispose,
  }
}
