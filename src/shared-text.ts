import { createHash } from "node:crypto"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Seat } from "./presence.ts"
import type { DraftChange, TextDiff } from "./rpc.ts"

export type TextChange = { version: string; diff: TextDiff }
export type TextUpdate = {
  version: string
  update: string
  request?: string
  op?: { previousVersion: string; version: string; ranges: TextDiff[] }
}
type Version = { version: string; state: Uint8Array; text: string }

declare module "../vendor/yjs/yjs.cjs" {
  interface Doc {
    clientID: number
    transact(change: () => void): void
    on(event: "update", listener: (delta: Uint8Array) => void): void
    off(event: "update", listener: (delta: Uint8Array) => void): void
  }
  function getState(store: Y.Doc["store"], clientID: number): number
}

function ranges(diff: DraftChange["diff"]) {
  return Array.isArray(diff) ? diff : [diff]
}

export function fingerprint(seat: Seat, change: DraftChange) {
  if ("update" in change || !change.diff) return undefined
  const { version, seq, expectedVersion } = change
  const edits = ranges(change.diff)
  if (!edits.length || edits.some((edit) => !edit)) return undefined
  const tuples = edits.map(({ start, remove, insert }) => [start, remove, insert])
  // Keep the trailing null so retries match single ranges in older logs.
  const request =
    seq === undefined && tuples.length === 1
      ? [seat.member.memberID, version, ...tuples[0], null]
      : [seat.member.memberID, version, seq, expectedVersion, tuples]
  return createHash("sha256").update(JSON.stringify(request)).digest("hex")
}

function snapshot(doc: Y.Doc): Version {
  const state = Y.encodeStateAsUpdate(doc)
  const version = createHash("sha256").update(state).digest("hex")
  return { version, state, text: doc.getText("text").toString() }
}

function* revisions(log: TextUpdate[], from = 0) {
  const doc = new Y.Doc()
  try {
    for (let i = 0; i < from; i++) Y.applyUpdate(doc, Buffer.from(log[i].update, "base64"))
    let previous = snapshot(doc)
    for (let i = from; i < log.length; i++) {
      Y.applyUpdate(doc, Buffer.from(log[i].update, "base64"))
      const current = snapshot(doc)
      yield { i, previous, current }
      previous = current
    }
  } finally {
    doc.destroy()
  }
}

// A state vector filters insertions but Yjs still includes every past deletion.
// The update event contains only the insertions and deletions in this transaction.
function transaction(doc: Y.Doc, change: () => void) {
  const result: { delta?: Uint8Array } = {}
  const capture = (delta: Uint8Array) => {
    result.delta = delta
  }
  doc.on("update", capture)
  try {
    doc.transact(change)
    return result
  } finally {
    doc.off("update", capture)
  }
}

function boundary(text: string, offset: number) {
  return (text.codePointAt(offset - 1) ?? 0) <= 0xffff
}

function valid(text: string, edits: TextDiff[]) {
  let end = 0
  let inserted = 0
  for (const { start, remove, insert } of edits) {
    if (!Number.isInteger(start) || !Number.isInteger(remove) || start < end || remove < 0) return false
    end = start + remove
    if (end > text.length || !boundary(text, start) || !boundary(text, end)) return false
    if (typeof insert !== "string" || !insert.isWellFormed()) return false
    inserted += [...insert].length
    if (inserted > 65_536) return false
  }
  return true
}

function replays(before: string, edits: TextDiff[], after: string) {
  if (!Array.isArray(edits) || !edits.length || edits.some((edit) => !edit) || !valid(before, edits)) return false
  let text = ""
  let offset = 0
  for (const { start, remove, insert } of edits) {
    text += before.slice(offset, start) + insert
    offset = start + remove
  }
  return text + before.slice(offset) === after
}

function applyRanges(doc: Y.Doc, edits: TextDiff[]) {
  const text = doc.getText("text")
  for (const { start, remove, insert } of edits.toReversed()) {
    if (insert) text.insert(start + remove, insert)
    if (remove) text.delete(start, remove)
  }
}

export class SharedText {
  private readonly doc = new Y.Doc()
  private readonly empty: Version = { text: "", version: "", state: Y.encodeStateAsUpdate(this.doc) }
  private current = this.empty
  private readonly views = new WeakMap<Seat, Version>()

  constructor(log: TextUpdate[] = []) {
    for (const { update } of log) Y.applyUpdate(this.doc, Buffer.from(update, "base64"))
    if (log.length) this.current = snapshot(this.doc)
  }

  static validHistory(log: TextUpdate[], start: number, snapshotLength: number): boolean {
    let replaying = false
    for (const { i, previous, current } of revisions(log, snapshotLength)) {
      const { version, op } = log[i]
      if (version !== current.version || current.version === previous.version) return false
      if (op === undefined) {
        if (replaying) return false
        continue
      }
      if (!op || i < start || op.previousVersion !== (i ? previous.version : "") || op.version !== version) return false
      if (!replays(previous.text, op.ranges, current.text)) return false
      replaying = true
    }
    return true
  }

  get view() {
    const { text, version, state } = this.current
    return { text, version, update: Buffer.from(state).toString("base64") }
  }

  apply(seat: Seat, change: TextChange) {
    const id = fingerprint(seat, change)
    if (!id || !this.merge(this.views.get(seat) ?? this.empty, change, id)) return undefined
    const { text, version } = this.current
    this.views.set(seat, this.current)
    return { text, version }
  }

  append(log: TextUpdate[], seat: Seat, change: DraftChange): TextUpdate[] | undefined
  append(
    log: TextUpdate[],
    seat: Seat,
    change: DraftChange,
    id: string,
    horizon?: number,
  ): TextUpdate[] | undefined | "stale_base"
  append(log: TextUpdate[], seat: Seat, change: DraftChange, id = fingerprint(seat, change), horizon = 0) {
    if (!id) return undefined
    if (change.seq === undefined && log.some((entry) => entry.request === id)) return log

    let base = this.current
    if (change.version !== base.version) {
      const found = this.base(log, change.version)
      if (!found) return undefined
      if (change.seq !== undefined && found.position < horizon) return "stale_base"
      base = found.base
    }
    const result = this.merge(base, change, id, change.expectedVersion)
    if (!result) return undefined
    if (!result.delta) return log
    const update = Buffer.from(result.delta).toString("base64")
    const entry: TextUpdate = { version: this.current.version, update }
    if (change.seq === undefined) entry.request = id
    return [...log, entry]
  }

  private base(log: TextUpdate[], version: string) {
    if (!version) return { base: this.empty, position: 0 }
    // A discarded history can contain repeated or incorrect version labels.
    let found: { base: Version; position: number } | undefined
    for (const { i, current: base } of revisions(log)) {
      if (base.version === version) found = { base, position: i + 1 }
    }
    return found
  }

  private merge(base: Version, { version, diff }: DraftChange, id: string, expectedVersion = this.current.version) {
    const edits = ranges(diff)
    if (version !== base.version || !valid(base.text, edits)) return undefined
    if (expectedVersion !== this.current.version) return {}
    // Yjs generates 32-bit client IDs. Use 52 hash bits above that range.
    const client = 2 ** 52 + Number.parseInt(id.slice(0, 13), 16)
    if (edits.some((edit) => edit.insert) && Y.getState(this.doc.store, client)) return undefined
    const result = transaction(this.doc, () => this.edit(base, edits, client))
    if (result.delta) this.current = snapshot(this.doc)
    return result
  }

  private edit(base: Version, edits: TextDiff[], client: number) {
    const target = base === this.current ? this.doc : new Y.Doc()
    if (target !== this.doc) Y.applyUpdate(target, base.state)
    target.clientID = client
    applyRanges(target, edits)
    if (target !== this.doc) {
      Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(target))
      target.destroy()
    }
  }
}
