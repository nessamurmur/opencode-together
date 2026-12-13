import { createHash } from "node:crypto"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Seat } from "./presence.ts"
import type { DraftChange, Summary, TextDiff } from "./rpc.ts"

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

// A teammate's insert can split one deletion into two. Keep both ranges from the Yjs delta.
export function rebase(base: Summary, latest: Summary, diff: DraftChange["diff"]) {
  const edits = ranges(diff)
  if (!edits.length || !valid(base.text, edits))
    throw { type: "invalid_update", message: "Invalid ranges on the original draft" }
  const pending = new Y.Doc()
  const current = new Y.Doc()
  try {
    Y.applyUpdate(pending, Buffer.from(base.update, "base64"))
    Y.applyUpdate(current, Buffer.from(latest.update, "base64"))
    pending.transact(() => applyRanges(pending, edits))
    const result: TextDiff[] = []
    current.getText("text").observe(({ delta }) => {
      let start = 0
      for (const part of delta) {
        if ("retain" in part) start += part.retain
        else if ("insert" in part) result.push({ start, remove: 0, insert: part.insert })
        else {
          result.push({ start, remove: part.delete, insert: "" })
          start += part.delete
        }
      }
    })
    Y.applyUpdate(current, Y.encodeStateAsUpdate(pending))
    return result.length ? result : [{ start: 0, remove: 0, insert: "" }]
  } finally {
    pending.destroy()
    current.destroy()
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
    if (change.seq === undefined && log.some((entry) => (entry.request ?? entry.version) === id)) return log

    const previous = this.current
    let base = previous
    if (change.version !== base.version) {
      const end = log.findIndex((entry) => entry.version === change.version) + 1
      if (!end && change.version !== "") return undefined
      if (change.seq !== undefined && end < horizon) return "stale_base"
      base = end ? new SharedText(log.slice(0, end)).current : this.empty
    }
    const result = this.merge(base, change, id, change.expectedVersion)
    if (!result) return undefined
    if (!result.delta) return log
    const last = log.at(-1)
    // Older logs stored the request hash in place of the snapshot version.
    if (last && last.request === undefined && last.version !== previous.version) {
      log = log.with(-1, { update: last.update, request: last.version, version: previous.version })
    }
    const update = Buffer.from(result.delta).toString("base64")
    const entry: TextUpdate = { version: this.current.version, update }
    if (change.seq === undefined) entry.request = id
    return [...log, entry]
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
