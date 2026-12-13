import { createHash } from "node:crypto"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Seat } from "./presence.ts"
import type { TextDiff } from "./rpc.ts"

export type TextChange = { update?: string; version?: string; diff?: TextDiff }
type Recovered = Record<`${number}:${number}`, number>
type Merge = { delta?: Uint8Array; recovered?: Recovered }
export type TextUpdate = { version: string; update: string; request?: string; recovered?: Recovered }
type Version = { version: string; state: Uint8Array; text: string }

type ID = { client: number; clock: number }
type Item = {
  id: ID
  length: number
  origin: ID | null
  rightOrigin: ID | null
  parent: unknown
  parentSub: string | null
  content: { str?: string }
  deleted: boolean
}

declare module "../vendor/yjs/yjs.cjs" {
  interface Doc {
    clientID: number
    gc: boolean
    transact(change: () => void): void
    on(event: "update", listener: (delta: Uint8Array) => void): void
    off(event: "update", listener: (delta: Uint8Array) => void): void
  }
  function getState(store: Y.Doc["store"], clientID: number): number
  function decodeUpdate(update: Uint8Array): { structs: Item[] }
  function getItem(store: Y.Doc["store"], id: ID): Item
  function compareIDs(a: ID | null, b: ID | null): boolean
  class ContentDeleted {}
}

function requestID(seat: Seat, { version, diff, update }: TextChange) {
  const request = [seat.member.memberID, version, diff?.start, diff?.remove, diff?.insert, update]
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
  const result: Merge = {}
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

function valid(text: string, { start, remove, insert }: TextDiff) {
  const end = start + remove
  return (
    Number.isInteger(start) &&
    Number.isInteger(remove) &&
    start >= 0 &&
    remove >= 0 &&
    end <= text.length &&
    text.slice(0, start).isWellFormed() &&
    text.slice(end).isWellFormed() &&
    insert.isWellFormed()
  )
}

function origin(item: Item, clock: number) {
  return item.id.clock === clock ? item.origin : { client: item.id.client, clock: clock - 1 }
}

function characters(item: Item, start: number, end: number) {
  return item.content.str?.slice(start - item.id.clock, end - item.id.clock)
}

// Yjs replaces both halves of a split surrogate with U+FFFD. A deletion can hide either half.
function ambiguousSplit(doc: Y.Doc, items: Item[], known: Recovered) {
  for (let i = 1; i < items.length; i++) {
    const left = items[i - 1]
    const right = items[i]
    const { client, clock } = right.id
    if (left.id.client !== client || left.id.clock + left.length !== clock) continue
    const endsWithReplacement = left.content.str?.endsWith("�")
    const startsWithReplacement = right.content.str?.startsWith("�")
    const split =
      (endsWithReplacement && (startsWithReplacement || right.content instanceof Y.ContentDeleted)) ||
      (startsWithReplacement && left.content instanceof Y.ContentDeleted)
    if (!split) continue
    if (known[`${client}:${clock - 1}`] !== undefined || known[`${client}:${clock}`] !== undefined) continue
    if (clock >= Y.getState(doc.store, client)) continue
    const original = Y.getItem(doc.store, right.id)
    if (original.content instanceof Y.ContentDeleted && original.id.clock < clock) return true
  }
  return false
}

// Yjs may split or coalesce the same run differently on each replica.
// Shared clocks must agree on position and on any characters both copies retain.
function compatible(doc: Y.Doc, items: Item[], known: Recovered, learned: Recovered) {
  for (const item of items) {
    if (item.parentSub !== null || (item.parent !== null && item.parent !== "text")) return false
    const { client, clock } = item.id
    for (let pos = clock; pos < clock + item.length; ) {
      const other = Y.getItem(doc.store, { client, clock: pos })
      if (!Y.compareIDs(origin(item, pos), origin(other, pos))) return false
      if (!Y.compareIDs(item.rightOrigin, other.rightOrigin)) return false
      const end = Math.min(clock + item.length, other.id.clock + other.length)
      if (item.content instanceof Y.ContentDeleted) {
        if (!other.deleted) return false
        if (end < clock + item.length) {
          const unit = known[`${client}:${end}`]
          if (unit >= 0xdc00 && unit <= 0xdfff) return false
        }
      } else if (item.content.str === undefined) {
        return false
      } else if (other.content instanceof Y.ContentDeleted) {
        if (!other.deleted) return false
        // Yjs skips clocks it has already deleted. Remember each UTF-16 unit the first time we see it.
        for (let i = pos; i < end; i++) {
          const key = `${client}:${i}` as const
          const unit = item.content.str.charCodeAt(i - clock)
          const previous = known[key] ?? learned[key]
          if (previous === undefined) learned[key] = unit
          else if (previous !== unit) return false
        }
      } else if (characters(item, pos, end) !== characters(other, pos, end)) {
        return false
      }
      pos = end
    }
  }
  return true
}

export class SharedText {
  private doc = new Y.Doc()
  private readonly recovered: Recovered = {}
  private readonly visible = new Y.Doc()
  private readonly empty: Version = { text: "", version: "", state: Y.encodeStateAsUpdate(this.visible) }
  private current = this.empty
  private readonly views = new WeakMap<Seat, Version>()

  constructor(log: TextUpdate[] = []) {
    // Yjs retains deleted characters for collision checks unless the first snapshot already discarded them.
    // Only the garbage-collected copy goes to clients.
    this.doc.gc = false
    for (const { update, recovered } of log) {
      Object.assign(this.recovered, recovered)
      const bytes = Buffer.from(update, "base64")
      Y.applyUpdate(this.doc, bytes)
      Y.applyUpdate(this.visible, bytes)
    }
    if (log.length) this.current = snapshot(this.visible)
  }

  get view() {
    const { text, version, state } = this.current
    return { text, version, update: Buffer.from(state).toString("base64") }
  }

  apply(seat: Seat, change: TextChange) {
    if (!this.merge(this.views.get(seat) ?? this.empty, change, requestID(seat, change))) return undefined
    const { text, version } = this.current
    if (!change.diff) return { text, update: this.view.update }
    this.views.set(seat, this.current)
    return { text, version }
  }

  append(log: TextUpdate[], seat: Seat, change: TextChange) {
    const { version, diff } = change
    const id = requestID(seat, change)
    if (log.some((entry) => (entry.request ?? entry.version) === id)) return log

    const previous = this.current
    let base = previous
    if (diff && version !== base.version) {
      const end = log.findIndex((entry) => entry.version === version) + 1
      base = end ? new SharedText(log.slice(0, end)).current : this.empty
    }
    const result = this.merge(base, change, id)
    if (!result) return undefined
    if (!result.delta && !result.recovered) return log
    const last = log.at(-1)
    if (last && !last.request) {
      log = log.with(-1, { update: last.update, request: last.version, version: previous.version })
    }
    const update = Buffer.from(result.delta ?? this.empty.state).toString("base64")
    return [...log, { version: this.current.version, request: id, update, recovered: result.recovered }]
  }

  private merge(base: Version, { update, version, diff }: TextChange, id: string) {
    let result: Merge | undefined
    if (update !== undefined) {
      if (version !== undefined || diff !== undefined) return undefined
      result = this.desktop(update)
    } else {
      if (!diff || version !== base.version || !valid(base.text, diff)) return undefined
      // Yjs generates 32-bit client IDs. Use 52 hash bits above that range.
      const client = 2 ** 52 + Number.parseInt(id.slice(0, 13), 16)
      if (diff.insert && Y.getState(this.doc.store, client)) return undefined
      result = transaction(this.doc, () => this.edit(base, diff, client))
    }
    if (result?.delta) {
      Y.applyUpdate(this.visible, result.delta)
      this.current = snapshot(this.visible)
    }
    return result
  }

  private edit(base: Version, { start, remove, insert }: TextDiff, client: number) {
    const target = base === this.current ? this.doc : new Y.Doc()
    if (target !== this.doc) Y.applyUpdate(target, base.state)
    const text = target.getText("text")
    target.clientID = client
    if (insert) text.insert(start + remove, insert)
    if (remove) text.delete(start, remove)
    if (target !== this.doc) {
      Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(target))
      target.destroy()
    }
  }

  private desktop(update: string) {
    const bytes = Buffer.from(update, "base64")
    if (bytes.toString("base64") !== update) return undefined

    // A malformed update can partially apply before Yjs throws. Keep it away from the live document.
    const next = new Y.Doc()
    try {
      const text = next.getText("text")
      next.gc = false
      const before = Y.encodeStateAsUpdate(this.doc)
      Y.applyUpdate(next, before)
      const result = transaction(next, () => Y.applyUpdate(next, bytes))
      if (next.store.pendingStructs || next.store.pendingDs || next.share.size !== 1) return undefined
      if (text.length !== text.toString().length) return undefined
      const learned: Recovered = {}
      const { structs } = Y.decodeUpdate(bytes)
      if (ambiguousSplit(this.doc, structs, this.recovered)) return undefined
      if (!compatible(next, structs, this.recovered, learned)) return undefined
      if (!compatible(next, Y.decodeUpdate(before).structs, this.recovered, learned)) return undefined
      if (Object.keys(learned).length) {
        Object.assign(this.recovered, learned)
        result.recovered = learned
      }
      this.doc.destroy()
      this.doc = next
      return result
    } catch {
      return undefined
    } finally {
      if (next !== this.doc) next.destroy()
    }
  }
}
