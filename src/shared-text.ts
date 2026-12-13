import { createHash } from "node:crypto"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Seat } from "./presence.ts"
import type { DraftChange, TextDiff } from "./rpc.ts"

export type TextChange = { version: string; diff: TextDiff }
export type TextUpdate = { version: string; update: string; request?: string }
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
  const request = [seat.member.memberID, version, seq, expectedVersion, tuples]
  return createHash("sha256").update(JSON.stringify(request)).digest("hex")
}

// A draft rebuilds its Yjs document from plain text on reload.
export function draftVersion(position: number, text: string) {
  return position ? createHash("sha256").update(String(position)).update(":").update(text).digest("hex") : ""
}

function snapshot(doc: Y.Doc, position?: number): Version {
  const state = Y.encodeStateAsUpdate(doc)
  const text = doc.getText("text").toString()
  const version =
    position === undefined ? createHash("sha256").update(state).digest("hex") : draftVersion(position, text)
  return { version, state, text }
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

  constructor(
    log: TextUpdate[] = [],
    private readonly start?: { snapshot: string; version: number },
  ) {
    if (start?.snapshot) {
      this.doc.clientID = 1
      this.doc.getText("text").insert(0, start.snapshot)
    }
    for (const { update } of log) Y.applyUpdate(this.doc, Buffer.from(update, "base64"))
    if (log.length || start?.version) this.current = snapshot(this.doc, start && start.version + log.length)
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
      const end = log.findIndex((entry) => entry.version === change.version) + 1
      const origin = this.start?.version ?? 0
      if (!end && change.version !== draftVersion(origin, this.start?.snapshot ?? "")) {
        if (origin && (!change.version || /^[0-9a-f]{64}$/.test(change.version))) return "stale_base"
        return undefined
      }
      if (change.seq !== undefined && end + origin < horizon) return "stale_base"
      base = new SharedText(log.slice(0, end), this.start).current
    }
    const position = this.start && this.start.version + log.length + 1
    const result = this.merge(base, change, id, change.expectedVersion, position)
    if (!result) return undefined
    if (!result.delta) return log
    const update = Buffer.from(result.delta).toString("base64")
    const entry: TextUpdate = { version: this.current.version, update }
    if (change.seq === undefined) entry.request = id
    return [...log, entry]
  }

  private merge(
    base: Version,
    { version, diff }: DraftChange,
    id: string,
    expectedVersion = this.current.version,
    position?: number,
  ) {
    const edits = ranges(diff)
    if (version !== base.version || !valid(base.text, edits)) return undefined
    if (expectedVersion !== this.current.version) return {}
    // Yjs generates 32-bit client IDs. Use 52 hash bits above that range.
    const client = 2 ** 52 + Number.parseInt(id.slice(0, 13), 16)
    if (edits.some((edit) => edit.insert) && Y.getState(this.doc.store, client)) return undefined
    const result = transaction(this.doc, () => this.edit(base, edits, client))
    if (result.delta) this.current = snapshot(this.doc, position)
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
