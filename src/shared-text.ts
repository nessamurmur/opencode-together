import { createHash, randomUUID } from "node:crypto"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Seat } from "./presence.ts"
import type { TextDiff } from "./rpc.ts"

export type TextChange = { update?: string; version?: string; diff?: TextDiff }
export type TextUpdate = { version: string; update: string }
type Version = { version: string; state: Uint8Array; text: string }

declare module "../vendor/yjs/yjs.cjs" {
  function encodeStateVector(doc: Y.Doc): Uint8Array
  function encodeStateAsUpdate(doc: Y.Doc, vector: Uint8Array): Uint8Array
  interface RelativePosition {
    readonly assoc: number
  }
  function createRelativePositionFromTypeIndex(text: ReturnType<Y.Doc["getText"]>, index: number): RelativePosition
  function createAbsolutePositionFromRelativePosition(position: RelativePosition, doc: Y.Doc): { index: number } | null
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
    const result = this.merge(this.views.get(seat) ?? this.empty, change)
    if (result && change.diff) this.views.set(seat, this.current)
    return result
  }

  append(log: TextUpdate[], seat: Seat, change: TextChange) {
    const { version, diff, update } = change
    const request = [seat.member.memberID, version, diff?.start, diff?.remove, diff?.insert, update]
    const requestID = createHash("sha256").update(JSON.stringify(request)).digest("hex")
    if (log.some((entry) => entry.version === requestID)) return log

    let base = this.current
    if (diff && version !== base.version) {
      const end = log.findIndex((entry) => entry.version === version) + 1
      base = end ? new SharedText(log.slice(0, end)).current : this.empty
    }
    const previous = this.current
    const vector = Y.encodeStateVector(this.doc)
    if (!this.merge(base, change, requestID)) return undefined
    if (Buffer.from(previous.state).equals(this.current.state)) {
      this.current = previous
      return log
    }
    const delta = Y.encodeStateAsUpdate(this.doc, vector)
    return [...log, { version: requestID, update: Buffer.from(delta).toString("base64") }]
  }

  private merge(base: Version, { update, version, diff }: TextChange, id: string = randomUUID()) {
    if (update !== undefined) {
      if (version !== undefined || diff !== undefined) return undefined
      return this.desktop(update, id)
    }

    if (!diff || version !== base.version || !valid(base.text, diff)) return undefined
    if (diff.remove || diff.insert) {
      this.edit(base, diff)
      this.current = snapshot(this.doc, id)
    }
    return { text: this.current.text, version: this.current.version }
  }

  private edit(base: Version, { start, remove, insert }: TextDiff) {
    const text = this.doc.getText("text")
    let at = start
    if (base === this.current) {
      if (remove) text.delete(start, remove)
    } else {
      const previous = new Y.Doc()
      Y.applyUpdate(previous, base.state)
      const seen = previous.getText("text")
      // Anchor to the next character or the end. Competing Yjs inserts otherwise sort by random client ID.
      if (insert) {
        const anchor = Y.createRelativePositionFromTypeIndex(seen, start)
        const position = Y.createAbsolutePositionFromRelativePosition(anchor, this.doc)
        if (!position) throw new Error("Missing draft position")
        at = position.index
      }
      // Delete only characters the writer saw, preserving concurrent insertions within the range.
      if (remove) {
        seen.delete(start, remove)
        Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(previous))
      }
      previous.destroy()
    }
    if (insert) text.insert(at, insert)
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
