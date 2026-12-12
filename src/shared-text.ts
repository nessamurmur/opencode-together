import { randomUUID } from "node:crypto"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Seat } from "./presence.ts"
import type { TextDiff } from "./rpc.ts"

export type TextChange = { update?: string; version?: string; diff?: TextDiff }
type Version = { version: string; state: Uint8Array; text: string }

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

  apply(seat: Seat, { update, version, diff }: TextChange) {
    if (update !== undefined) {
      if (version !== undefined || diff !== undefined) return undefined
      return this.desktop(update)
    }

    const base = this.views.get(seat) ?? this.empty
    if (!diff || version !== base.version || !valid(base.text, diff)) return undefined
    if (diff.remove || diff.insert) {
      this.edit(base, diff)
      this.current = snapshot(this.doc, randomUUID())
    }
    this.views.set(seat, this.current)
    return { text: this.current.text, version: this.current.version }
  }

  private edit(base: Version, { start, remove, insert }: TextDiff) {
    // Replay a stale edit on the version its author saw. Yjs then merges by character ID, not by offset.
    const target = base === this.current ? this.doc : new Y.Doc()
    if (target !== this.doc) Y.applyUpdate(target, base.state)
    const text = target.getText("text")
    if (remove) text.delete(start, remove)
    if (insert) text.insert(start, insert)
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
      Y.applyUpdate(next, this.current.state)
      Y.applyUpdate(next, bytes)
      if (next.store.pendingStructs || next.store.pendingDs || next.share.size !== 1) return undefined
      if (text.length !== text.toString().length) return undefined
      this.current = snapshot(next, randomUUID())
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
