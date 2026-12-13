import type { Edit } from "../../../src/summary-ot.ts"

type Event = { writer: number; request: Edit; version: string }

/** Conditional range writes with an in-memory log for the test transport. */
export class DraftServer {
  readonly log: Event[] = []
  snapshot: { text: string; draftID: string; version: string }

  constructor(text: string, draftID = "draft") {
    this.snapshot = { text, draftID, version: text ? "initial" : "" }
  }

  submit(writer: number, request: Edit) {
    const { text, version, draftID } = this.snapshot
    const { start, remove, insert } = request.diff
    if (request.draftID !== draftID) throw new Error("draft_sent")
    if (request.expectedVersion !== request.version) throw new Error("Missing write condition")
    if (
      this.log.some(
        (event) =>
          event.writer === writer &&
          event.request.version === request.version &&
          event.request.diff.start === start &&
          event.request.diff.remove === remove &&
          event.request.diff.insert === insert,
      )
    )
      return "duplicate"
    if (request.version !== version) return "stale"
    const prefix = text.slice(0, start)
    const suffix = text.slice(start + remove)
    if (
      start < 0 ||
      remove < 0 ||
      start + remove > text.length ||
      !Number.isInteger(start) ||
      !Number.isInteger(remove) ||
      !prefix.isWellFormed() ||
      !suffix.isWellFormed() ||
      !insert.isWellFormed() ||
      [...insert].length > 65_536
    )
      throw new Error("invalid_update")
    const next = `v${this.log.length + 1}`
    this.snapshot = { text: prefix + insert + suffix, draftID, version: next }
    this.log.push({ writer, request, version: next })
    return "accepted"
  }
}
