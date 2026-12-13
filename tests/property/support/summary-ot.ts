import type { Summary, SummaryAck } from "../../../src/rpc.ts"
import type { SummaryOT } from "../../../src/summary-ot.ts"

export type Write = NonNullable<ReturnType<SummaryOT["resend"]>>
type Edit = Write["input"]
export const seat = (id: number) => ({ room: "draft", memberID: String(id), secret: String(id) })

type Event = { writer: number; request: Edit; version: string }
type Failure = { type: "request_expired" | "request_id_conflict" | "stale_base" }

/** Conditional v2 writes. Build the result left to right on the unchanged base. */
export class DraftServer {
  readonly log: Event[] = []
  private readonly versions = new Map<string, Summary & { count: number }>()
  private readonly highest = new Map<number, number>()
  private readonly recent: { key: string; ack: SummaryAck }[] = []
  private horizon = 0
  snapshot: Summary

  constructor(text: string, draftID = "draft") {
    this.snapshot = { text, draftID, version: text ? "initial" : "", editors: [], update: "AA==" }
    this.versions.set(this.snapshot.version, { ...this.snapshot, count: Number(!!text) })
  }

  submit(writer: number, request: Edit): SummaryAck | Failure {
    const { draftID, version, seq, diff } = request
    if (draftID !== this.snapshot.draftID) throw new Error("draft_sent")
    if (request.expectedVersion !== version) throw new Error("Missing write condition")
    if (!Number.isSafeInteger(seq) || seq < 0 || !diff.length) throw new Error("invalid_update")
    const { memberID } = request
    if (memberID !== String(writer) || request.secret !== seat(writer).secret) throw new Error("Wrong seat")
    const key = JSON.stringify([version, diff])
    if (seq <= (this.highest.get(writer) ?? -1)) {
      const saved = this.recent.find(({ ack }) => ack.memberID === memberID && ack.seq === seq)
      if (!saved) return { type: "request_expired" }
      if (saved.key !== key) return { type: "request_id_conflict" }
      return { ...saved.ack, replayed: true }
    }

    const base = this.versions.get(version)
    if (!base) throw new Error("invalid_update")
    if (base.count < this.horizon) return { type: "stale_base" }
    let text = ""
    let end = 0
    let inserted = 0
    for (const { start, remove, insert } of diff) {
      inserted += [...insert].length
      if (
        start < end ||
        remove < 0 ||
        start + remove > base.text.length ||
        !Number.isInteger(start) ||
        !Number.isInteger(remove) ||
        !base.text.slice(0, start).isWellFormed() ||
        !base.text.slice(start + remove).isWellFormed() ||
        !insert.isWellFormed() ||
        inserted > 65_536
      )
        throw new Error("invalid_update")
      text += base.text.slice(end, start) + insert
      end = start + remove
    }
    const stale = version !== this.snapshot.version
    if (!stale && diff.some((part) => part.remove || part.insert)) {
      const committedVersion = base.count + 1
      const next = `v${committedVersion}`
      this.snapshot = { ...this.snapshot, text: text + base.text.slice(end), version: next }
      this.versions.set(next, { ...this.snapshot, count: committedVersion })
      this.log.push({ writer, request, version: next })
    }
    const ack = {
      ...this.snapshot,
      committedVersion: stale ? null : (this.versions.get(this.snapshot.version)?.count ?? 0),
      memberID,
      seq,
      replayed: false,
    }
    this.highest.set(writer, seq)
    this.recent.push({ key, ack })
    if (this.recent.length > 64) {
      this.recent.shift()
      this.horizon = this.versions.get(this.recent[0].ack.version)?.count ?? 0
    }
    return ack
  }
}

/** Advance the reply horizon without changing the draft. */
export function evict(server: DraftServer) {
  for (let seq = 1; seq <= 65; seq++)
    peer(server, [{ start: 0, remove: 0, insert: "" }], server.log.length * 65 + seq, 2)
}

export function peer(server: DraftServer, diff: Edit["diff"], seq = 1, writer = 1) {
  const { draftID, version } = server.snapshot
  const request = { ...seat(writer), draftID, version, expectedVersion: version, seq, diff }
  const ack = server.submit(writer, request)
  if ("type" in ack || ack.committedVersion === null) throw new Error("Peer write failed")
  return { request, version: ack.version }
}
