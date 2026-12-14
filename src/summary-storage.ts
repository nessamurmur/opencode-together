import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Plugin, StorageEntry } from "@opencode/plugin"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Member, RoomKey, TextDiff } from "./rpc.ts"
import type { TextUpdate } from "./shared-text.ts"

const WINDOW = 256
type Json = StorageEntry["value"]
type Cursor = { streamID: string; offset: number; order: number }
export type RoomRecord = Cursor & {
  room: RoomKey
  lifetime: string
  kind: "create" | "edit" | "noop" | "reject" | "condition" | "fence" | "freeze" | "attempt" | "close"
  method: "open" | "update" | "send" | "resolve"
  draftID: string
  previousDraftID: string | null
  writer: Member | null
  seat: string | null
  protocol: "v1" | "v2" | null
  seq: number | null
  requestID: string | null
  fingerprint: string | null
  base: string | null
  condition: string | null
  previousVersion: string | null
  version: string
  count: number
  ranges: TextDiff[]
  delta: TextUpdate | null
  sendID: string | null
  result: Json
}

type Send = {
  status: "frozen" | "attempted" | "delivered" | "delivery_unknown"
  freeze: RoomRecord
  text: string
}
export type Checkpoint = Cursor & {
  draftID: string | null
  log: TextUpdate[]
  version: string | null
  count: number
  send: Send | null
}
export type RetryState = { highest: Record<string, number>; recent: Json[]; horizon: number }
type Generation = {
  schema: 2
  room: RoomKey
  home: string
  streamID: string
  generation: number
  parent: string | null
  checkpoint: Checkpoint
  suffix: RoomRecord[]
  head: Checkpoint
  retry: RetryState
}
type Slot = Generation & { checksum: string }

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Broken summary chain")
}

function initial(streamID: string): Checkpoint {
  return { streamID, offset: 0, order: 0, draftID: null, log: [], version: null, count: 0, send: null }
}

function applyRanges(text: string, ranges: TextDiff[]) {
  let end = 0
  let result = ""
  for (const { start, remove, insert } of ranges) {
    check(Number.isSafeInteger(start) && Number.isSafeInteger(remove) && start >= end && remove >= 0)
    check(start + remove <= text.length && insert.isWellFormed())
    check((text.codePointAt(start - 1) ?? 0) <= 0xffff && (text.codePointAt(start + remove - 1) ?? 0) <= 0xffff)
    result += text.slice(end, start) + insert
    end = start + remove
  }
  return result + text.slice(end)
}

function version(doc: Y.Doc) {
  check(!doc.store.pendingDs && !doc.store.pendingStructs)
  return createHash("sha256").update(Y.encodeStateAsUpdate(doc)).digest("hex")
}

function advanceSend(send: Send | null, record: RoomRecord, text: string): Send | null {
  const { kind, sendID, result } = record
  if (kind === "attempt" || kind === "close") {
    check(send && send.freeze.sendID === sendID)
    if (kind === "attempt") {
      check(send.status === "frozen")
      return { ...send, status: "attempted" }
    }
    check(send.status === "attempted" && (result === "delivered" || result === "delivery_unknown"))
    return { ...send, status: result }
  }
  check(!send)
  if (kind === "freeze") {
    check(sendID && record.writer && text)
    return { status: "frozen", freeze: record, text }
  }
  check(sendID === null && ["edit", "noop", "reject", "condition", "fence"].includes(kind))
  return null
}

function fold(room: RoomKey, point: Checkpoint, records: RoomRecord[]): Checkpoint {
  const { streamID } = point
  let { offset, order, draftID, version: previous, send } = point
  let log = [...point.log]
  let doc = new Y.Doc()
  for (const entry of log) Y.applyUpdate(doc, Buffer.from(entry.update, "base64"))
  let text = doc.getText("text").toString()
  check(Number.isSafeInteger(offset) && Number.isSafeInteger(order) && order >= 0)
  if (offset === 0) check(isDeepStrictEqual(point, initial(streamID)))
  else {
    check(draftID && offset > order && order >= log.length && point.count === log.length)
    check(previous === (log.length ? version(doc) : "") && (!log.length || log.at(-1)?.version === previous))
  }
  if (send) {
    const { freeze, status } = send
    check(freeze.kind === "freeze" && freeze.sendID && freeze.writer && send.text === text)
    check(freeze.room === room && freeze.streamID === streamID && freeze.draftID === draftID)
    check(freeze.version === previous && freeze.count === log.length && freeze.order === order)
    check(["frozen", "attempted", "delivered", "delivery_unknown"].includes(status))
    check(freeze.offset + (status === "frozen" ? 0 : status === "attempted" ? 1 : 2) === offset)
  }

  for (const record of records) {
    const { kind, delta, ranges } = record
    offset++
    if (kind === "edit") order++
    check(record.room === room && record.streamID === streamID && record.offset === offset && record.order === order)
    check(record.previousVersion === previous)
    if (kind !== "edit") check(delta === null && !ranges.length)
    if (kind === "create") {
      check(!draftID || send?.status === "delivered" || send?.status === "delivery_unknown")
      check(
        record.previousDraftID === draftID && record.draftID && record.draftID !== draftID && record.sendID === null,
      )
      draftID = record.draftID
      doc = new Y.Doc()
      log = []
      previous = ""
      text = ""
      send = null
    } else {
      check(draftID && record.draftID === draftID && record.previousDraftID === null)
      send = advanceSend(send, record, text)
      if (kind === "edit") {
        check(delta && delta.version === record.version)
        Y.applyUpdate(doc, Buffer.from(delta.update, "base64"))
        text = applyRanges(text, ranges)
        check(text === doc.getText("text").toString() && record.version !== previous)
        previous = version(doc)
        log.push(delta)
      }
    }
    check(record.version === previous && record.count === log.length)
  }
  return { streamID, offset, order, draftID, version: previous, log, count: log.length, send }
}

function checksum(value: Generation) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function verify(value: Json | undefined, index: number, room: RoomKey, home: string) {
  if (value == null) return
  const slot = value as Slot
  const { checksum: digest, ...body } = slot
  if (body.schema > 2) throw new Error("Unsupported summary schema")
  if (checksum(body) !== digest) return
  const { generation, parent, checkpoint, suffix, head, streamID } = body
  check(body.schema === 2 && body.room === room && body.home === home && streamID && checkpoint.streamID === streamID)
  check(Number.isSafeInteger(generation) && generation >= 0 && generation % 2 === index)
  if (generation === 0) check(parent === null && head.offset === 0 && suffix.length === 0)
  else check(parent && head.offset >= generation)
  check(
    checkpoint.offset === Math.max(0, head.offset - WINDOW) && isDeepStrictEqual(fold(room, checkpoint, suffix), head),
  )
  return slot
}

function verifySuccessor(older: Slot, latest: Slot) {
  check(latest.generation === older.generation + 1 && latest.parent === older.checksum)
  check(latest.streamID === older.streamID && latest.head.offset > older.head.offset)
  const overlap = older.head.offset - latest.checkpoint.offset
  if (overlap < 0) return
  const evicted = older.suffix.length - overlap
  check(isDeepStrictEqual(older.suffix.slice(evicted), latest.suffix.slice(0, overlap)))
  const floor = evicted ? fold(older.room, older.checkpoint, older.suffix.slice(0, evicted)) : older.checkpoint
  check(isDeepStrictEqual(floor, latest.checkpoint))
}

// The caller holds the room queue. Nothing survives an uncertain set in memory.
export function summaryStorage(storage: Pick<Plugin.Context["storage"], "get" | "set">, room: RoomKey, home: string) {
  const encoded = encodeURIComponent(room)
  const key = (index: number) => `summary-v2/${encoded}/${index}`
  async function slots() {
    return [await storage.get(key(0)), await storage.get(key(1))]
  }

  async function read() {
    const valid = (await slots()).map((value, index) => verify(value, index, room, home)).filter((slot) => !!slot)
    const [latest, older] = valid.sort((a, b) => b.generation - a.generation)
    if (!latest) throw new Error("Missing complete summary generation")
    if (older) verifySuccessor(older, latest)
    return structuredClone(latest)
  }

  async function save(body: Generation) {
    const slot = { ...body, checksum: checksum(body) }
    await storage.set(key(body.generation % 2), structuredClone(slot))
    return slot
  }

  return {
    read,
    async initialize(streamID: string) {
      if (
        (await slots()).some((value) => value !== undefined) ||
        (await storage.get(`summary/${encoded}/`)) !== undefined
      )
        throw new Error("Summary storage already exists")
      check(streamID)
      return save({
        schema: 2,
        room,
        home,
        streamID,
        generation: 0,
        parent: null,
        checkpoint: initial(streamID),
        suffix: [],
        head: initial(streamID),
        retry: { highest: {}, recent: [], horizon: 0 },
      })
    },
    async append(records: RoomRecord[], retry: RetryState) {
      check(records.length)
      const staged = structuredClone({ records, retry })
      const current = await read()
      const all = [...current.suffix, ...staged.records]
      const evicted = all.slice(0, -WINDOW)
      return save({
        schema: 2,
        room,
        home,
        streamID: current.streamID,
        generation: current.generation + 1,
        parent: current.checksum,
        checkpoint: evicted.length ? fold(room, current.checkpoint, evicted) : current.checkpoint,
        suffix: all.slice(-WINDOW),
        head: fold(room, current.head, staged.records),
        retry: staged.retry,
      })
    },
  }
}
