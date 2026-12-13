import type { Credentials } from "./presence.ts"
import type { Member, Summary, SummaryAck, TextDiff } from "./rpc.ts"

/** Disjoint ranges in ascending order on the same input. Apply right to left. */
export type Op = TextDiff[]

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

  get deleting() {
    return typeof this.current === "number" && this.current < 0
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
  edits: Op = []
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
    if (first.deleting) result.write(first.take())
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

type Snapshot = Pick<Summary, "draftID" | "version" | "text"> & { committedVersion?: number | null }
export type Edit = Readonly<{ draftID: string; version: string; expectedVersion: string; seq: number; diff: Op }>
export type Selection = { anchor: number; head: number }
type Remote = { diff: Op; version: string }

export function updateInput(
  { room, memberID, secret }: Credentials & { seq?: never; diff?: never },
  { draftID, version, expectedVersion, seq, diff }: Edit & { secret?: never },
) {
  return { room, memberID, secret, draftID, version, expectedVersion, seq, diff }
}

function member(m: Member) {
  return (
    m &&
    Object.keys(m).length === 5 &&
    [m.memberID, m.name, m.initial, m.icon, m.colour?.dark, m.colour?.light].every((v) => typeof v === "string") &&
    Object.keys(m.colour).length === 2
  )
}

// Open returns an opaque version. Only the initial snapshot guarantees a known log length.
function nextCommit(base: Snapshot) {
  if (!base.version) return 1
  return base.committedVersion == null ? undefined : base.committedVersion + 1
}

function decodeAck(raw: unknown, memberID: string, request: Edit, base: Snapshot) {
  if (!raw || typeof raw !== "object") return null
  const a = raw as Partial<SummaryAck>
  const n = a.committedVersion
  if (
    Object.keys(a).length !== 9 ||
    a.memberID !== memberID ||
    a.seq !== request.seq ||
    a.draftID !== request.draftID ||
    typeof a.replayed !== "boolean" ||
    typeof a.version !== "string" ||
    !a.version ||
    a.version === base.version ||
    typeof a.text !== "string" ||
    typeof a.update !== "string" ||
    !a.update ||
    !Array.isArray(a.editors) ||
    !a.editors.every(member)
  )
    return null
  if (n === null) return { status: "stale" as const, replayed: a.replayed }
  const expected = nextCommit(base)
  if (
    typeof n !== "number" ||
    !Number.isSafeInteger(n) ||
    (expected === undefined ? n < 2 : n !== expected) ||
    a.text !== request.diff.reduceRight(apply, base.text)
  )
    return null
  return { status: "accepted" as const, replayed: a.replayed, version: a.version, committedVersion: n }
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

/** Keep one instance per seat and draft across temporary disconnects. */
export class SummaryOT {
  private visible: string
  private seq = 0
  private pending: Edit | null = null
  private buffer: Op[] = []
  private late: Op | null = null
  private readonly waiting = new Map<string, Remote>()
  private readonly seen = new Set<string>()

  constructor(
    private base: Snapshot,
    private readonly memberID: string,
  ) {
    this.visible = base.text
  }

  get text() {
    return this.visible
  }

  get version() {
    return this.base.version
  }

  reset(snapshot: Snapshot) {
    if (snapshot.draftID !== this.base.draftID) this.seq = 0
    this.base = snapshot
    this.visible = snapshot.text
    this.pending = this.late = null
    this.buffer = []
    this.waiting.clear()
    this.seen.clear()
  }

  resend() {
    return this.pending
  }

  /** Keep typing visible but out of the draft until rollover. Send only when submission is ready. */
  markSubmitBoundary() {
    this.late ??= []
  }

  get submission() {
    return this.late && !this.pending ? { draftID: this.base.draftID, expectedVersion: this.version } : null
  }

  /** Throws RangeError before changing the editor state for an invalid range or oversized paste. */
  applyLocal(diff: TextDiff) {
    const { start, remove, insert } = diff
    const end = start + remove
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(remove) ||
      start < 0 ||
      remove < 0 ||
      end > this.text.length ||
      !this.text.slice(0, start).isWellFormed() ||
      !this.text.slice(end).isWellFormed() ||
      !insert.isWellFormed() ||
      [...insert].length > limit
    )
      throw new RangeError("Invalid summary range")
    if (!remove && !insert) return null
    this.visible = apply(this.text, diff)
    const op = [{ start, remove, insert }]
    if (this.late) this.late = compose(this.late, op)
    else {
      const last = this.buffer.at(-1)
      const merged = last && compose(last, op)
      if (merged?.length === 0) this.buffer.pop()
      else if (merged && merged.reduce((n, r) => n + [...r.insert].length, 0) <= limit)
        this.buffer[this.buffer.length - 1] = merged
      else this.buffer.push(op)
      if (!this.pending) return this.schedule()
    }
    return null
  }

  private schedule() {
    const { draftID, version } = this.base
    const diff = this.buffer.shift()
    this.pending = diff ? { draftID, version, expectedVersion: version, seq: ++this.seq, diff } : null
    return this.pending
  }

  onAck(request: Edit, raw: unknown, selection?: Selection) {
    if (request !== this.pending)
      return { status: "ignored" as const, replayed: undefined, ...this.render([], null, selection) }
    const ack = decodeAck(raw, this.memberID, request, this.base)
    if (ack?.status !== "accepted")
      return {
        status: ack?.status ?? ("invalid_ack" as const),
        replayed: ack?.replayed,
        ...this.render([], null, selection),
      }
    this.advance(request.diff, ack.version, ack.committedVersion)
    return { ...ack, ...this.drain(this.schedule(), selection) }
  }

  onRemote(request: Pick<Edit, "draftID" | "version" | "diff">, version: string, selection?: Selection) {
    if (request.draftID === this.base.draftID && request.version !== version && !this.seen.has(request.version))
      this.waiting.set(request.version, { diff: request.diff, version })
    return this.drain(null, selection)
  }

  private advance(diff: Op, version: string, committedVersion?: number) {
    this.seen.add(this.version)
    this.base = { draftID: this.base.draftID, version, committedVersion, text: diff.reduceRight(apply, this.base.text) }
  }

  private throughBuffer(remote: Op) {
    this.buffer = this.buffer
      .map((op) => {
        const [after, queued] = transform(remote, op)
        remote = after
        return queued
      })
      .filter((op) => op.length)
    if (this.late) [remote, this.late] = transform(remote, this.late)
    return remote.toReversed()
  }

  private drain(send: Edit | null, selection?: Selection) {
    const changes: Op = []
    while (true) {
      const next = this.waiting.get(this.version)
      if (!next) break
      this.waiting.delete(this.version)
      this.advance(next.diff, next.version, nextCommit(this.base))
      if (this.pending) this.buffer.unshift(this.pending.diff)
      changes.push(...this.throughBuffer(next.diff))
      send = this.schedule()
    }
    return this.render(changes, send, selection)
  }

  /** An evicted reply alone cannot tell whether the write landed. Supply the
   * resolved outcome and the editor's Unicode-aware snapshot diff. */
  rebase(
    request: Edit,
    snapshot: Snapshot,
    reason: "stale_base" | { request_expired: "saved" | "unsaved" },
    compare: (before: string, after: string) => TextDiff,
    selection?: Selection,
  ) {
    if (request !== this.pending || snapshot.draftID !== request.draftID) return this.render([], null, selection)
    let before = this.base.text
    if (reason !== "stale_base" && reason.request_expired === "saved") before = request.diff.reduceRight(apply, before)
    else this.buffer.unshift(request.diff)
    this.seen.add(this.version)
    this.base = snapshot
    const changes = this.throughBuffer(before === snapshot.text ? [] : [compare(before, snapshot.text)])
    return this.render(changes, this.schedule(), selection)
  }

  private render(changes: TextDiff[], send: Edit | null, selection?: Selection) {
    for (const diff of changes) {
      this.visible = apply(this.text, diff)
      if (selection) selection = move(selection, diff)
    }
    return { changes, send, selection }
  }

  /** Roll back a permanent rejection. For an uncertain write use resend(). */
  onReject(request: Edit, selection?: Selection) {
    if (request !== this.pending) return this.render([], null, selection)
    if (this.late) this.buffer.push(this.late)
    this.late = null
    let offset = 0
    const inverse = request.diff.map(({ start, remove, insert }) => {
      const part = { start: start + offset, remove: insert.length, insert: this.base.text.slice(start, start + remove) }
      offset += insert.length - remove
      return part
    })
    return this.render(this.throughBuffer(inverse), this.schedule(), selection)
  }

  rollover(next: Snapshot, outcome: Edit | "unsaved" | "unknown", selection?: Selection) {
    const unresolved = outcome === "unknown" ? this.pending : null
    let length = this.base.text.length
    if (this.pending) {
      if (outcome === this.pending || unresolved) {
        for (const r of this.pending.diff) length += r.insert.length - r.remove
      } else this.buffer.unshift(this.pending.diff)
    }
    if (this.late) this.buffer.push(this.late)
    const late = this.buffer.reduce(compose, [])
    const [clear] = transform([{ start: 0, remove: length, insert: "" }], late)
    const insert = late.map((part) => part.insert).join("")
    const changes = clear.toReversed()
    if (next.text) changes.push({ start: 0, remove: 0, insert: next.text })
    this.reset(next)
    const points = [...insert]
    for (let i = 0; i < points.length; i += limit)
      this.applyLocal({ start: this.text.length, remove: 0, insert: points.slice(i, i + limit).join("") })
    return { changes, send: this.pending, unresolved, selection: selection && changes.reduce(move, selection) }
  }
}
