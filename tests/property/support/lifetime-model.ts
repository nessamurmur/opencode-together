import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Member, SummaryCursor, TextDiff } from "../../../src/rpc.ts"
import type { Generation, RoomRecord } from "../../../src/summary-storage.ts"
import * as Y from "../../../vendor/yjs/yjs.cjs"

// Reference lifetime model (quint/Lifetime.qnt), with a concrete clock instead of fresh and one character per commit.
// Start before Init so the setup events count too. A queue of continuations in
// the driver lets several instances of the spec's single request overlap.
export type Method = "catchUp" | "edit" | "send"
export type Stamp = { life: number; order: number }
export type Op = { source: number; previousVersion: number; version: number; seq: number; writer: string }
export type Draft = { version: number; text: string; editors: string[]; sentBy?: string }
type Event = Stamp & ({ kind: "presence"; members: string[] } | { kind: "summary"; draft: Draft; op?: Op })

export class Lifetime {
  now = 0
  seats = new Map<string, number>()
  life = 0
  order = 0
  history: Op[] = []
  events: Event[] = []
  editors = new Set<string>()
  text = ""
  sent = false
  draft = false
  project = Symbol()
  implementation = this.project
  document: symbol | undefined = this.project
  saving?: { life: number; document: symbol; editors: string[] }

  // ChangeSeats, Reset and Clear
  changeSeats(next: Map<string, number>, reload = false) {
    if (reload || (next.size === 0) !== (this.seats.size === 0)) {
      this.life++
      this.order = 0
      this.history = []
    }
    this.seats = next
  }

  // Join
  join(name: string) {
    if (this.document) this.document = this.implementation
    this.changeSeats(new Map(this.seats).set(name, this.now))
  }

  // Leave
  leave(name: string) {
    const next = new Map(this.seats)
    next.delete(name)
    this.changeSeats(next)
  }

  // Heartbeat
  heartbeat(name: string) {
    if (!this.seats.has(name)) return "not_member"
    this.seats.set(name, this.now)
    return "ok"
  }

  // Expire, without a sweep notification
  expire(ms: number) {
    this.now += ms
    this.changeSeats(new Map([...this.seats].filter(([, seen]) => this.now - seen < 15_000)))
  }

  // Reload tears down the original project. LoadCopy leaves its room running.
  reload(fresh: boolean) {
    if (fresh) this.project = Symbol()
    this.implementation = this.project
    this.changeSeats(this.seats, true)
  }

  // ForgetIdle, only after the driver drains the queue of an empty room
  forgetIdle() {
    if (this.seats.size || this.saving) throw new Error("Room still active")
    this.changeSeats(this.seats, true)
  }

  // Emit and Stamp. Replies observe the event count.
  stamp(event = false) {
    if (event && this.seats.size) this.order++
    return { life: this.life, order: this.order }
  }

  // EmitPresence, followed by editor cleanup if needed
  emitPresence() {
    this.events.push({ kind: "presence", ...this.stamp(true), members: [...this.seats.keys()] })
    const before = this.editors.size
    for (const name of this.editors) if (!this.seats.has(name)) this.editors.delete(name)
    return before !== this.editors.size
  }

  view(): Draft {
    const editors = [...this.seats.keys()].filter((name) => this.editors.has(name))
    return { version: this.text.length, text: this.text, editors, sentBy: this.sent ? "A" : undefined }
  }

  // Emit for ReleaseSave. Open, editor cleanup and Send also emit snapshots.
  summary(op?: Op) {
    this.events.push({ kind: "summary", ...this.stamp(true), draft: this.view(), op })
  }

  // JoinReply, plus the same read for ordinary snapshots and catch-up.
  snapshot() {
    return { ...this.stamp(), members: [...this.seats.keys()], draft: this.draft ? this.view() : undefined }
  }

  // LoadCopy changes the single process-wide implementation.
  loadCopy() {
    this.implementation = Symbol()
  }

  // DelaySave for a preceding edit, or the accepted branch of EmitReply.
  delaySave() {
    this.document = this.implementation
    this.saving = { life: this.life, document: this.document, editors: this.view().editors }
  }

  // Uncache during the storage write.
  uncache() {
    this.document = undefined
  }

  // Restore the saved document only for its original room lifetime.
  restore() {
    if (!this.saving || this.document) throw new Error("No uncached save")
    if (this.saving.life === this.life) this.document = this.saving.document
    return this.saving.editors
  }

  // Publish includes ReleaseSave. A stale write still commits without an event.
  releaseSave(writer: string, seq: number, insert: string) {
    const previousVersion = this.text.length
    this.text += insert
    if (this.document) {
      this.document = this.implementation
      const op = { source: this.life, previousVersion, version: this.text.length, seq, writer }
      this.history.push(op)
      this.summary(op)
    }
    this.saving = undefined
  }

  // Request and Authenticate happen together before queuing.
  request(name: string) {
    return this.seats.has(name)
  }

  // The driver resumes at Dequeue after the preceding save, and at ReadRoster
  // after a held load. EmitReply uses that roster. Send and missing drafts
  // extend LiveStatus. The driver calls delaySave for an accepted edit.
  reply(method: Method, name: string) {
    if (!this.seats.has(name) && (method !== "catchUp" || this.seats.size)) return "not_member"
    if (!this.draft) return "draft_sent"
    if (method === "catchUp") return this.history[0]?.previousVersion === 0 && !this.sent ? "ops" : "snapshot"
    if (this.sent) return "draft_sent"
    if (method === "send") {
      if (!this.text) return "empty_draft"
      this.sent = true
      this.editors.clear()
      this.summary()
      return "sent"
    }
    return "accepted"
  }

  // EditReply
  ack() {
    return { committedVersion: this.text.length, replayed: false }
  }
}

const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

// Select from the captured bytes, without asking the handler which write committed.
export function durable(bytes: string) {
  const slots: [string, Generation & { checksum: string }][] = JSON.parse(bytes)
  const complete = slots.filter(
    ([key, { checksum, ...body }]) =>
      key === `summary-v2/${encodeURIComponent(body.room)}/${body.generation % 2}` &&
      digest(JSON.stringify(body)) === checksum,
  )
  const [latest] = complete.sort((a, b) => b[1].generation - a[1].generation)
  if (!latest) throw new Error("No complete generation")
  return latest[1]
}

export function checkRecords(expected: RoomRecord[], actual: RoomRecord[]) {
  for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
    const want = expected[i]
    const got = actual[i]
    const at = `record ${i + 1}`
    if (!got) throw new Error(`${at} missing`)
    if (!want) throw new Error(`${at} unexpected`)
    for (const field of Object.keys(want) as (keyof RoomRecord)[]) {
      if (!isDeepStrictEqual(want[field], got[field]))
        throw new Error(`${at} ${field} expected ${JSON.stringify(want[field])}, got ${JSON.stringify(got[field])}`)
    }
    if (!isDeepStrictEqual(want, got)) throw new Error(`${at} extra field`)
  }
}

export type TraceEdit = {
  memberID: string
  seq: number
  version: string
  expectedVersion?: string
  diff: TextDiff
}

// These traces use one range against the current version. Compute the text by
// splicing the input and encode its delta directly with Yjs, even for A over A.
export class EditLog {
  readonly records: RoomRecord[]
  readonly doc = new Y.Doc()
  readonly floor: SummaryCursor
  readonly retry: Generation["retry"] = { highest: {}, recent: [], horizon: 0 }
  text = ""

  constructor(room: string, streamID: string, lifetime: string, draftID: string, writer: Member) {
    this.floor = { streamID, offset: 0, order: 0, count: 0, draftID: null, version: null, sendStatus: null }
    this.records = [
      {
        room,
        streamID,
        lifetime,
        draftID,
        offset: 1,
        order: 0,
        count: 0,
        writer,
        version: "",
        method: "open",
        kind: "create",
        previousDraftID: null,
        previousVersion: null,
        seat: writer.memberID,
        protocol: "v2",
        seq: null,
        requestID: null,
        fingerprint: null,
        base: null,
        condition: null,
        ranges: [],
        delta: null,
        sendID: null,
        result: null,
      },
    ]
  }

  get cursor() {
    const { streamID, offset, order, draftID, version, count } = this.records[this.records.length - 1]
    return { streamID, offset, order, draftID, version, count, sendStatus: null }
  }

  get view() {
    const { draftID, version } = this.cursor
    return {
      draftID,
      version,
      text: this.text,
      update: Buffer.from(Y.encodeStateAsUpdate(this.doc)).toString("base64"),
    }
  }

  decide(writer: Member, request: TraceEdit, fence: boolean) {
    const { memberID, seq, version: base, expectedVersion: condition = null, diff } = request
    const { start, remove, insert } = diff
    const { room, protocol, draftID, streamID } = this.records[0]
    const requestID = JSON.stringify([protocol, draftID, memberID, seq])
    const fingerprint = digest(
      JSON.stringify([protocol, room, "update", draftID, memberID, seq, base, condition, [[start, remove, insert]]]),
    )
    const previousVersion = this.cursor.version
    const record: RoomRecord = {
      ...this.records[0],
      version: previousVersion,
      order: this.cursor.order,
      count: this.cursor.count,
      offset: this.records.length + 1,
      previousVersion,
      writer,
      seat: memberID,
      seq,
      requestID,
      fingerprint,
      base,
      condition,
      method: fence ? "resolve" : "update",
      kind: "noop",
    }
    if (fence) {
      record.kind = "fence"
      record.result = "fenced"
    } else if (start + remove > this.text.length) {
      record.kind = "reject"
      record.result = "invalid_update"
    } else if (condition !== null && condition !== previousVersion) record.kind = "condition"
    else if (remove || insert) {
      record.kind = "edit"
      record.order++
      record.count++
      record.ranges = [diff]
      this.text = this.text.slice(0, start) + insert + this.text.slice(start + remove)
      const text = this.doc.getText("text")
      this.doc.clientID = 2 ** 52 + Number.parseInt(fingerprint.slice(0, 13), 16)
      const capture = (update: Uint8Array) => {
        record.version = digest(Y.encodeStateAsUpdate(this.doc))
        record.delta = { version: record.version, update: Buffer.from(update).toString("base64") }
      }
      this.doc.on("update", capture)
      this.doc.transact(() => {
        if (insert) text.insert(start + remove, insert)
        if (remove) text.delete(start, remove)
      })
      this.doc.off("update", capture)
    }
    const committedVersion = record.kind === "edit" || record.kind === "noop" ? record.count : null
    record.result ??= { committedVersion }
    this.records.push(record)
    const { count, offset, order, kind, result } = record
    const proof = {
      room,
      protocol,
      count,
      streamID,
      offset,
      order,
      method: "update",
      kind,
      fingerprint,
      result,
      sendID: null,
    }
    const reply = { memberID, seq, requestID, editors: fence ? [] : [this.records[0].writer], committedVersion }
    this.retry.highestV2 ??= {}
    this.retry.highestV2[memberID] = seq
    this.retry.recent.push({ ...reply, hash: fingerprint, logLength: count, proof })
    return { record, ack: { ...this.view, ...reply, ...proof, replayed: false } }
  }
}
