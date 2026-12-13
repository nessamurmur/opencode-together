import type { Credentials } from "./presence.ts"
import type { DraftChange, DraftRequest, Member, Summary, SummaryAck, TextDiff } from "./rpc.ts"

/** Disjoint ranges in ascending order on the same input. Apply right to left. */
export type Op = Readonly<TextDiff>[]

// Like SharedText, insert replacements at the end of the deleted range.
class Components {
  private steps: (number | string)[] = []
  private index = 0

  constructor(op: Op) {
    let pos = 0
    for (const { start, remove, insert } of op) {
      if (start > pos) this.steps.push(start - pos)
      if (remove) this.steps.push(-remove)
      if (insert) this.steps.push(insert)
      pos = start + remove
    }
  }

  get current() {
    return this.steps[this.index] ?? Infinity
  }

  get length() {
    const part = this.current
    return typeof part === "string" ? part.length : Math.abs(part)
  }

  take(n = this.length) {
    const part = this.current
    if (n === this.length) this.index++
    else this.steps[this.index] = typeof part === "string" ? part.slice(n) : part - Math.sign(part) * n
    return typeof part === "string" ? part.slice(0, n) : Math.sign(part) * n
  }
}

class Ranges {
  edits: TextDiff[] = []
  private pos = 0

  write(part: number | string) {
    if (typeof part === "number" && part > 0) {
      this.pos += part
      return
    }
    let last = this.edits.at(-1)
    if (!last || last.start + last.remove !== this.pos || (typeof part === "number" && last.insert)) {
      last = { start: this.pos, remove: 0, insert: "" }
      this.edits.push(last)
    }
    if (typeof part === "string") last.insert += part
    else {
      last.remove -= part
      this.pos -= part
    }
  }
}

/** Return [a after b, b after a]. The first argument wins insertion ties. */
export function transform(a: Op, b: Op): [Op, Op] {
  if (!a.length || !b.length) return [a, b]
  const left = new Components(a)
  const right = new Components(b)
  const afterB = new Ranges()
  const afterA = new Ranges()
  while (left.current !== Infinity || right.current !== Infinity) {
    if (typeof left.current === "string") {
      afterA.write(left.length)
      afterB.write(left.take())
    } else if (typeof right.current === "string") {
      afterB.write(right.length)
      afterA.write(right.take())
    } else {
      const n = Math.min(left.length, right.length)
      const x = left.take(n)
      const y = right.take(n)
      if (typeof y === "number" && y > 0) afterB.write(x)
      if (typeof x === "number" && x > 0) afterA.write(y)
    }
  }
  return [afterB.edits, afterA.edits]
}

function compose(a: Op, b: Op): Op {
  if (!a.length || !b.length) return a.length ? a : b
  const first = new Components(a)
  const second = new Components(b)
  const result = new Ranges()
  while (first.current !== Infinity || second.current !== Infinity) {
    if (typeof first.current === "number" && first.current < 0) result.write(first.take())
    else if (typeof second.current === "string") result.write(second.take())
    else {
      const n = Math.min(first.length, second.length)
      const inserted = first.take(n)
      const action = second.take(n)
      if (typeof action === "number" && action > 0) result.write(inserted)
      else if (typeof inserted === "number") result.write(action)
    }
  }
  return result.edits
}

type View = Summary | SummaryAck
export type SummaryCredentials = Credentials & Partial<Record<keyof (DraftRequest & DraftChange), never>>
type Input = Readonly<Credentials & Remote & { draftID: string; expectedVersion: string; seq: number }>
export type Selection = { anchor: number; head: number }
type Remote = { diff: Op; version: string }

function member(m: Member) {
  if (!m || Object.keys(m).length !== 5 || !m.colour || Object.keys(m.colour).length !== 2) return false
  return [m.memberID, m.name, m.initial, m.icon, m.colour.dark, m.colour.light].every((v) => typeof v === "string")
}

const nonempty = (s: unknown) => typeof s === "string" && !!s
function valid(a: Partial<SummaryAck>) {
  if (!a || !nonempty(a.draftID) || typeof a.version !== "string" || typeof a.text !== "string") return false
  if (!nonempty(a.update) || !Array.isArray(a.editors) || !a.editors.every(member)) return false
  if ("sentBy" in a && (!a.sentBy || !member(a.sentBy))) return false
  const fields = Object.keys(a).length - Number("sentBy" in a)
  if (!("committedVersion" in a)) return fields === 5 && (!!a.version || !a.text)
  if ("requestID" in a && typeof a.requestID !== "string") return false
  if (fields !== 9 + Number("requestID" in a) || !nonempty(a.memberID)) return false
  if (!Number.isSafeInteger(a.seq) || typeof a.replayed !== "boolean") return false
  const n = a.committedVersion
  return !!a.version && (n === null || (typeof n === "number" && Number.isInteger(n) && n > 0 && n < 2 ** 32))
}

type Kind = "read" | "rollover" | "step"
export type Stamp = { draftID: string; version: string; order: number; minimum: number; known: boolean }
type Base = Stamp & { text: string; seen: Set<string>; retired: Set<string> }

/** Compare reads in source order, never by UUID or hash. An opaque open supplies
 * only a lower bound. The first accepted count pins every subsequent step. */
export function isNewer(held: Omit<Base, "text"> | undefined, next: Stamp, kind: Kind = "read") {
  if (!held) return true
  if (kind !== "step" && next.order <= held.order) return false
  if (kind === "rollover") return next.draftID !== held.draftID && !held.retired.has(next.draftID)
  if (next.draftID !== held.draftID || next.version === held.version || held.seen.has(next.version)) return false
  return kind === "step" && held.known ? next.minimum === held.minimum + 1 : next.minimum > held.minimum
}

function readBase(view: View, order = 0, held?: Base, kind: Kind = "read") {
  if (!valid(view)) return null
  const { version, text, draftID } = view
  const count = "committedVersion" in view ? view.committedVersion : null
  const prior = kind === "rollover" ? undefined : held
  const minimum = count ?? (version ? (prior?.minimum ?? 0) + 1 : 0)
  const next = { version, text, draftID, order, minimum, known: !version || count !== null }
  if (!isNewer(held, next, kind)) return null
  return { ...next, seen: prior?.seen ?? new Set<string>(), retired: held?.retired ?? new Set<string>() }
}

const limit = 65_536

function apply(text: string, { start, remove, insert }: TextDiff) {
  return text.slice(0, start) + insert + text.slice(start + remove)
}

function move({ anchor, head }: Selection, { start, remove, insert }: TextDiff) {
  function position(offset: number, other: number) {
    if (offset < start) return offset
    if (offset === start && (offset > other || (remove > 0 && offset < other))) return offset
    if (offset >= start + remove) return offset + insert.length - remove
    return start + insert.length
  }
  return { anchor: position(anchor, head), head: position(head, anchor) }
}

/** Keep one instance per seat across temporary disconnects. */
export class SummaryOT {
  private visible: string
  private seq = 0
  private pending: ReturnType<SummaryOT["issue"]> | null = null
  private buffer: Op[] = []
  private late: Op[] | null = null
  private stale = false
  // Keep late results for rollover. Only reconciliation outside this client can resolve expiry.
  private blocked: "unknown" | "expired" | "accepted" | "stale" | null = null
  private readonly waiting = new Map<string, Remote>()
  private order = 0
  private base: Base
  private readonly seat: Credentials

  constructor(view: View, { room, memberID, secret }: SummaryCredentials) {
    const base = readBase(view)
    if (!base) throw new Error("Invalid summary")
    this.seat = { room, memberID, secret }
    this.base = base
    this.visible = base.text
  }

  get text() {
    return this.visible
  }
  get version() {
    return this.base.version
  }

  /** Reserve before dispatching each ordered open or snapshot. Keep the handle with its reply. */
  read() {
    const order = ++this.order
    return {
      reset: (view: View) => {
        if (this.pending || this.late || !this.adopt(readBase(view, order, this.base))) return
        this.visible = view.text
        this.drain(null)
      },
      rollover: (view: View, selection?: Selection) =>
        this.rollover(readBase(view, order, this.base, "rollover"), selection),
    }
  }

  private adopt(next: Base | null) {
    if (!next) return false
    next.seen.add(this.version)
    this.base = next
    return true
  }

  get unresolved() {
    return this.blocked === "unknown" || this.blocked === "expired" ? this.pending : null
  }

  resend() {
    return this.blocked ? null : this.pending
  }

  /** Keep typing visible but out of the draft until rollover. Send only when submission is ready. */
  markSubmitBoundary() {
    this.late ??= []
  }

  /** Release held typing after Send returns empty_draft. */
  cancelSubmitBoundary() {
    if (this.late) this.buffer.push(...this.late)
    this.late = null
    return this.pending ? null : this.schedule()
  }

  get submission() {
    if (!this.late || this.pending) return null
    return { ...this.seat, draftID: this.base.draftID, expectedVersion: this.version }
  }

  /** Throws RangeError before changing the editor state for an invalid range or oversized paste. */
  applyLocal(diff: TextDiff) {
    const { start, remove, insert } = diff
    const end = start + remove
    const range =
      Number.isInteger(start) && Number.isInteger(remove) && start >= 0 && remove >= 0 && end <= this.text.length
    const boundary = (i: number) => (this.text.codePointAt(i - 1) ?? 0) <= 0xffff
    if (!range || !boundary(start) || !boundary(end) || !insert.isWellFormed() || [...insert].length > limit)
      throw new RangeError("Invalid summary range")
    if (!remove && !insert) return null
    this.visible = apply(this.text, diff)
    const op = [{ start, remove, insert }]
    const queue = this.late ?? this.buffer
    const last = queue.at(-1)
    const merged = last && compose(last, op)
    if (merged?.length === 0) queue.pop()
    else if (merged && merged.reduce((n, r) => n + [...r.insert].length, 0) <= limit) queue[queue.length - 1] = merged
    else queue.push(op)
    return this.late || this.pending ? null : this.schedule()
  }

  private issue(diff: Op) {
    this.stale = false
    const { draftID, version } = this.base
    const input: Input = { ...this.seat, draftID, version, expectedVersion: version, seq: ++this.seq, diff }
    Object.freeze(diff).forEach(Object.freeze)
    return Object.freeze({
      input: Object.freeze(input),
      onAck: (reply: unknown, selection?: Selection) => this.onAck(input, reply, selection),
      onReject: (selection?: Selection) => this.onReject(input, selection),
      rebase: (snapshot: View, ranges: Op, selection?: Selection) => this.rebase(input, snapshot, ranges, selection),
    })
  }

  private schedule(): Write | null {
    const diff = this.buffer.shift()
    this.pending = diff ? this.issue(diff) : null
    return this.pending
  }

  private onAck(request: Input, raw: unknown, selection?: Selection) {
    const idle = { replayed: undefined, ...this.render([], null, selection) }
    if (this.pending?.input !== request || (this.blocked && this.blocked !== "unknown"))
      return { status: "ignored" as const, ...idle }
    if (raw && typeof raw === "object" && "type" in raw && raw.type === "request_expired") {
      this.blocked = "expired"
      return { status: "unresolved" as const, ...idle }
    }
    const ack = raw as SummaryAck
    const next = readBase(ack, this.base.order, this.base, "step")
    const matches = next && ack.memberID === request.memberID && ack.seq === request.seq
    if (!matches || (ack.committedVersion !== null && ack.text !== request.diff.reduceRight(apply, this.base.text)))
      return { status: "invalid_ack" as const, ...idle }
    const { replayed, version, committedVersion } = ack
    this.stale = committedVersion === null
    if (this.blocked) this.blocked = this.stale ? "stale" : "accepted"
    if (this.stale) return { ...idle, status: "stale" as const, replayed }
    this.adopt(next)
    const result = this.blocked ? idle : this.drain(this.schedule(), selection)
    return { ...result, status: "accepted" as const, replayed, version, committedVersion }
  }

  onRemote(request: Remote & { draftID: string }, version: string, selection?: Selection) {
    if (this.blocked) return this.render([], null, selection)
    const next = { ...this.base, draftID: request.draftID, version, minimum: this.base.minimum + 1 }
    if (isNewer(this.base, next, "step")) this.waiting.set(request.version, { diff: request.diff, version })
    return this.drain(null, selection)
  }

  private throughBuffer(remote: Op) {
    const through = (queue: Op[]) =>
      queue.flatMap((op) => {
        const [after, queued] = transform(remote, op)
        remote = after
        return queued.length ? [queued] : []
      })
    this.buffer = through(this.buffer)
    if (this.late) this.late = through(this.late)
    return remote.toReversed()
  }

  private drain(send: Write | null, selection?: Selection, changes: Op = []) {
    while (true) {
      const next = this.waiting.get(this.version)
      if (!next) break
      this.waiting.delete(this.version)
      const base = { ...this.base, version: next.version, minimum: this.base.minimum + 1 }
      this.adopt({ ...base, text: next.diff.reduceRight(apply, this.base.text) })
      if (this.pending) this.buffer.unshift(this.pending.input.diff)
      changes.push(...this.throughBuffer(next.diff))
      send = this.schedule()
    }
    return this.render(changes, send, selection)
  }

  /** After stale_base, supply exact peer ranges from the request base to the snapshot. */
  private rebase(request: Input, snapshot: View, ranges: Op, selection?: Selection) {
    if (this.pending?.input !== request || this.blocked || !this.adopt(readBase(snapshot, ++this.order, this.base)))
      return this.render([], null, selection)
    this.buffer.unshift(request.diff)
    const changes = this.throughBuffer(ranges)
    return this.drain(this.schedule(), selection, changes)
  }

  private render(changes: TextDiff[], send: Write | null, selection?: Selection) {
    for (const diff of changes) {
      this.visible = apply(this.text, diff)
      if (selection) selection = move(selection, diff)
    }
    return { changes, send, selection }
  }

  /** Roll back a permanent rejection. For an uncertain write use resend(). */
  private onReject(request: Input, selection?: Selection) {
    if (this.pending?.input !== request || this.blocked) return this.render([], null, selection)
    this.cancelSubmitBoundary()
    let offset = 0
    const inverse = request.diff.map(({ start, remove, insert }) => {
      const part = { start: start + offset, remove: insert.length, insert: this.base.text.slice(start, start + remove) }
      offset += insert.length - remove
      return part
    })
    return this.render(this.throughBuffer(inverse), this.schedule(), selection)
  }

  private rollover(next: Base | null, selection?: Selection) {
    if (!next) return { ...this.render([], null, selection), unresolved: this.unresolved }
    if (this.pending && !this.stale) this.blocked ??= "unknown"
    if (this.unresolved) {
      this.base.order = next.order - 1 // Keep this read eligible when the late reply arrives.
      return { ...this.render([], null, selection), unresolved: this.pending }
    }
    if (this.pending && this.blocked !== "accepted") this.buffer.unshift(this.pending.input.diff)
    const late = this.buffer.concat(this.late ?? []).reduce(compose, [])
    const changes = transform([{ start: 0, remove: this.base.text.length, insert: "" }], late)[0].toReversed()
    if (next.text) changes.push({ start: 0, remove: 0, insert: next.text })
    this.blocked = null
    next.retired.add(this.base.draftID)
    this.seq = 0
    this.base = next
    this.visible = next.text
    this.pending = this.late = null
    this.buffer = []
    this.waiting.clear()
    const points = late.flatMap(({ insert }) => [...insert])
    for (let i = 0; i < points.length; i += limit)
      this.applyLocal({ start: this.text.length, remove: 0, insert: points.slice(i, i + limit).join("") })
    return { changes, send: this.pending, unresolved: null, selection: selection && changes.reduce(move, selection) }
  }
}

type Write = NonNullable<ReturnType<SummaryOT["resend"]>>
