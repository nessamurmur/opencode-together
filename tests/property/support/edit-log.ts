import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Member, SummaryCursor, TextDiff } from "../../../src/rpc.ts"
import type { Generation, RoomRecord } from "../../../src/summary-storage.ts"
import * as Y from "../../../vendor/yjs/yjs.cjs"

// The edit-log records and stored generations that the summary conformance traces expect, built byte for byte.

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
