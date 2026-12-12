import { createHash } from "node:crypto"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Seat } from "./presence.ts"
import type { TextDiff } from "./rpc.ts"

export type TextChange = { update?: string; version?: string; diff?: TextDiff }
export type TextUpdate = { version: string; update: string }
type Version = { version: string; state: Uint8Array; text: string }

declare module "../vendor/yjs/yjs.cjs" {
  interface Doc {
    clientID: number
  }
  function getState(store: Y.Doc["store"], clientID: number): number
  function decodeUpdate(update: Uint8Array): { structs: { id: { client: number } }[] }
  function encodeStateVector(doc: Y.Doc): Uint8Array
  function encodeStateAsUpdate(doc: Y.Doc, vector: Uint8Array): Uint8Array
}

function requestID(seat: Seat, { version, diff, update }: TextChange) {
  const request = [seat.member.memberID, version, diff?.start, diff?.remove, diff?.insert, update]
  return createHash("sha256").update(JSON.stringify(request)).digest("hex")
}

function snapshot(doc: Y.Doc, version: string): Version {
  return { version, state: Y.encodeStateAsUpdate(doc), text: doc.getText("text").toString() }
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

export class SharedText {
  private doc = new Y.Doc()
  private readonly empty = snapshot(this.doc, "")
  private current = this.empty
  private readonly views = new WeakMap<Seat, Version>()

  constructor(log: TextUpdate[] = []) {
    for (const { update } of log) Y.applyUpdate(this.doc, Buffer.from(update, "base64"))
    if (log.length) this.current = snapshot(this.doc, log[log.length - 1].version)
  }

  get view() {
    const { text, version, state } = this.current
    return { text, version, update: Buffer.from(state).toString("base64") }
  }

  apply(seat: Seat, change: TextChange) {
    const result = this.merge(this.views.get(seat) ?? this.empty, change, requestID(seat, change))
    if (result && change.diff) this.views.set(seat, this.current)
    return result
  }

  append(log: TextUpdate[], seat: Seat, change: TextChange) {
    const { version, diff } = change
    const id = requestID(seat, change)
    if (log.some((entry) => entry.version === id)) return log

    let base = this.current
    if (diff && version !== base.version) {
      const end = log.findIndex((entry) => entry.version === version) + 1
      base = end ? new SharedText(log.slice(0, end)).current : this.empty
    }
    const previous = this.current
    const vector = Y.encodeStateVector(this.doc)
    if (!this.merge(base, change, id)) return undefined
    if (Buffer.from(previous.state).equals(this.current.state)) {
      this.current = previous
      return log
    }
    const delta = Y.encodeStateAsUpdate(this.doc, vector)
    return [...log, { version: id, update: Buffer.from(delta).toString("base64") }]
  }

  private merge(base: Version, { update, version, diff }: TextChange, id: string) {
    if (update !== undefined) {
      if (version !== undefined || diff !== undefined) return undefined
      return this.desktop(update, id)
    }

    if (!diff || version !== base.version || !valid(base.text, diff)) return undefined
    if (diff.remove || diff.insert) {
      // Yjs generates 32-bit client IDs. Use 52 hash bits above that range.
      // Yjs would silently discard a second insertion with the same ID and clock.
      const client = 2 ** 52 + Number.parseInt(id.slice(0, 13), 16)
      if (diff.insert && Y.getState(this.doc.store, client)) return undefined
      this.edit(base, diff, client)
      this.current = snapshot(this.doc, id)
    }
    return { text: this.current.text, version: this.current.version }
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

  private desktop(update: string, id: string) {
    const bytes = Buffer.from(update, "base64")
    if (bytes.toString("base64") !== update) return undefined

    // A malformed update can partially apply before Yjs throws. Keep it away from the live document.
    const next = new Y.Doc()
    try {
      const text = next.getText("text")
      Y.applyUpdate(next, this.current.state)
      Y.applyUpdate(next, bytes)
      if (next.store.pendingStructs || next.store.pendingDs || next.share.size !== 1) return undefined
      if (text.length !== text.toString().length) return undefined
      this.current = snapshot(next, id)
      this.doc.destroy()
      this.doc = next
      return { text: this.current.text, update: Buffer.from(this.current.state).toString("base64") }
    } catch {
      return undefined
    } finally {
      if (next !== this.doc) next.destroy()
    }
  }
}
