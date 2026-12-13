import type { Summary, TextDiff } from "./rpc.ts"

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

type Snapshot = Pick<Summary, "draftID" | "version" | "text">
export type Edit = Readonly<{ draftID: string; version: string; expectedVersion: string; diff: Readonly<TextDiff> }>
export type Selection = { anchor: number; head: number }
type Remote = { diff: TextDiff; version: string }
type Pending = { request: Edit; buffer: Op }

const limit = 65_536

// RPC maxLength counts code points. All positions, including the cut, are UTF-16 offsets.
function cut(text: string) {
  if (text.length <= limit) return text.length
  let length = 0
  let count = 0
  for (const point of text) {
    if (++count > limit) break
    length += point.length
  }
  return length
}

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

/** One instance per open draft. Send only the returned request. Apply the
 * returned changes in order to the editor, or replace its value with text. */
export class SummaryOT {
  private base: Snapshot
  private visible: string
  private pending: Pending | null = null
  private readonly waiting = new Map<string, Remote>()
  private readonly seen = new Set<string>()

  constructor(snapshot: Snapshot) {
    this.base = snapshot
    this.visible = snapshot.text
  }

  get text() {
    return this.visible
  }

  get version() {
    return this.base.version
  }

  /** Discard all pending work. Keep the instance across temporary disconnects. */
  reset(snapshot: Snapshot) {
    this.base = snapshot
    this.visible = snapshot.text
    this.pending = null
    this.waiting.clear()
    this.seen.clear()
  }

  resend() {
    return this.pending?.request ?? null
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
      cut(insert) < insert.length
    )
      throw new RangeError("Invalid summary range")
    if (!remove && !insert) return null
    this.visible = apply(this.text, diff)
    if (!this.pending) return this.schedule([diff])
    this.pending.buffer = compose(this.pending.buffer, [{ start, remove, insert }])
    return null
  }

  // Commit replacements left to right so deleting the second range cannot
  // collapse an interior insertion onto the first replacement's end.
  private schedule(op: Op, buffer: Op = []): Edit | null {
    if (!op.length) {
      this.pending = null
      return buffer.length ? this.schedule(buffer) : null
    }
    const { draftID, version } = this.base
    const index = Math.max(
      0,
      op.findIndex((part) => part.insert),
    )
    const { start, remove, insert } = op[index]
    const length = cut(insert)
    const diff = { start, remove, insert: insert.slice(0, length) }
    const request = { draftID, version, expectedVersion: version, diff }
    const rest = op.slice(0, index)
    if (length < insert.length) rest.push({ start: start + length, remove: 0, insert: insert.slice(length) })
    for (const part of op.slice(index + 1)) rest.push({ ...part, start: part.start + length - remove })
    this.pending = { request, buffer: compose(rest, buffer) }
    return request
  }

  /** Pass the original request and its committed version, even after a retry. */
  onAck(request: Edit, version: string, selection?: Selection) {
    if (request !== this.pending?.request || version === this.version) return this.render([], null, selection)
    this.advance(request.diff, version)
    return this.drain(this.schedule(this.pending.buffer), selection)
  }

  /** A committed range from another writer. Its base can arrive after this event. */
  onRemote(request: Pick<Edit, "draftID" | "version" | "diff">, version: string, selection?: Selection) {
    if (request.draftID === this.base.draftID && request.version !== version && !this.seen.has(request.version))
      this.waiting.set(request.version, { diff: request.diff, version })
    return this.drain(null, selection)
  }

  private advance(diff: TextDiff, version: string) {
    this.seen.add(this.version)
    this.base = { draftID: this.base.draftID, version, text: apply(this.base.text, diff) }
  }

  private drain(send: Edit | null, selection?: Selection) {
    const changes: TextDiff[] = []
    while (true) {
      const next = this.waiting.get(this.version)
      if (!next) break
      this.waiting.delete(this.version)
      this.advance(next.diff, next.version)
      let remote = [next.diff]
      if (this.pending) {
        const { request, buffer } = this.pending
        const [afterRequest, outstanding] = transform(remote, [request.diff])
        const [afterBuffer, queued] = transform(afterRequest, buffer)
        remote = afterBuffer
        // The conditional request on this base can no longer commit.
        send = this.schedule(outstanding, queued)
      }
      changes.push(...remote.toReversed())
    }
    return this.render(changes, send, selection)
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
    if (request !== this.pending?.request) return this.render([], null, selection)
    const { start, remove, insert } = request.diff
    const inverse = { start, remove: insert.length, insert: this.base.text.slice(start, start + remove) }
    const [rollback, buffer] = transform([inverse], this.pending.buffer)
    return this.render(rollback.toReversed(), this.schedule(buffer), selection)
  }

  /** Pass the last confirmed request, or "unsaved" for a known failure.
   * If the sent draft and reply are both unavailable, "unknown" returns
   * the unresolved request for review without automatically replaying it. */
  rollover(next: Snapshot, outcome: Edit | "unsaved" | "unknown", selection?: Selection) {
    const unresolved = outcome === "unknown" ? this.resend() : null
    let late: Op = []
    let length = this.base.text.length
    if (this.pending) {
      const { request, buffer } = this.pending
      const { diff } = request
      if (outcome === request || unresolved) {
        length += diff.insert.length - diff.remove
        late = buffer
      } else late = compose([diff], buffer)
    }
    const [clear] = transform([{ start: 0, remove: length, insert: "" }], late)
    const insert = late.map((part) => part.insert).join("")
    const changes = clear.toReversed()
    if (next.text) changes.push({ start: 0, remove: 0, insert: next.text })
    this.reset(next)
    this.visible += insert
    const send = insert ? this.schedule([{ start: next.text.length, remove: 0, insert }]) : null
    return { changes, send, unresolved, selection: selection && changes.reduce(move, selection) }
  }
}
