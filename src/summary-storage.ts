import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Plugin, StorageEntry } from "@opencode/plugin"
import * as Y from "../vendor/yjs/yjs.cjs"
import type { Presence } from "./presence.ts"
import type { Member, RoomKey, Summary, TextDiff } from "./rpc.ts"
import type { TextUpdate } from "./shared-text.ts"
import { drainLegacySummaries, serial } from "./summary-draft.ts"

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

type Sent = Omit<Summary, "editors"> & { sentBy: Member }
type Legacy = Partial<RetryState> & { draftID: string; log: TextUpdate[]; sent?: Sent }
type Send =
  | {
      status: "frozen" | "attempted" | "delivered" | "delivery_unknown"
      freeze: RoomRecord
      text: string
    }
  | {
      status: "attempted" | "delivered" | "delivery_unknown"
      legacy: Sent
      text: string
    }
export type Checkpoint = Cursor & {
  draftID: string | null
  importedCount?: number
  log: TextUpdate[]
  version: string | null
  count: number
  send: Send | null
}
export type RetryState = {
  highest: Record<string, number>
  highestV2?: Record<string, number>
  recent: Json[]
  horizon: number
}
export type Generation = {
  schema: 2
  room: RoomKey
  home: string
  streamID: string
  sourceDigest?: string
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
    check(send && ("legacy" in send ? `msg_${send.legacy.draftID}` : send.freeze.sendID) === sendID)
    if (kind === "attempt") {
      check(send.status === "frozen")
      return { ...send, status: "attempted" }
    }
    check(send.status === "attempted" && (result === "delivered" || result === "delivery_unknown"))
    if ("legacy" in send) check(result === "delivery_unknown")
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
  let { offset, order, draftID, version: previous, send, importedCount } = point
  let log = [...point.log]
  let doc = new Y.Doc()
  for (const entry of log) Y.applyUpdate(doc, Buffer.from(entry.update, "base64"))
  let text = doc.getText("text").toString()
  check(Number.isSafeInteger(offset) && Number.isSafeInteger(order) && order >= 0)
  if (offset === 0 && importedCount === undefined) check(isDeepStrictEqual(point, initial(streamID)))
  else {
    check(draftID && point.count === log.length)
    if (importedCount === undefined) check(offset > order && order >= log.length)
    else check(offset >= order && importedCount >= 0 && importedCount + order === log.length)
    check(previous === (log.length ? version(doc) : "") && (!log.length || log.at(-1)?.version === previous))
  }
  if (send && "legacy" in send) {
    check(
      importedCount !== undefined && send.legacy.draftID === draftID && send.legacy.text === text && send.text === text,
    )
    check(order === 0 && offset === (send.status === "delivery_unknown" ? 1 : 0))
  } else if (send) {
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
      importedCount = undefined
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
  return {
    streamID,
    offset,
    order,
    draftID,
    version: previous,
    log,
    count: log.length,
    send,
    ...(importedCount !== undefined && { importedCount }),
  }
}

function checksum(value: Json) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function verify(value: Json | undefined, index: number, room: RoomKey, home: string, window = WINDOW) {
  if (value == null) return
  const slot = value as Slot
  const { checksum: digest, ...body } = slot
  if (body.schema > 2) throw new Error("Unsupported summary schema")
  if (checksum(body) !== digest) return
  const { generation, parent, checkpoint, suffix, head, streamID } = body
  check(body.schema === 2 && body.room === room && body.home === home && streamID && checkpoint.streamID === streamID)
  if (checkpoint.importedCount !== undefined) check(body.sourceDigest)
  check(Number.isSafeInteger(generation) && generation >= 0 && generation % 2 === index)
  if (generation === 0) check(parent === null && head.offset === 0 && suffix.length === 0)
  else check(parent && head.offset >= generation)
  check(
    checkpoint.offset === Math.max(0, head.offset - window) && isDeepStrictEqual(fold(room, checkpoint, suffix), head),
  )
  return slot
}

function verifySuccessor(older: Slot, latest: Slot) {
  check(latest.sourceDigest === older.sourceDigest)
  check(latest.generation === older.generation + 1 && latest.parent === older.checksum)
  check(latest.streamID === older.streamID && latest.head.offset > older.head.offset)
  const overlap = older.head.offset - latest.checkpoint.offset
  if (overlap < 0) return
  const evicted = older.suffix.length - overlap
  check(isDeepStrictEqual(older.suffix.slice(evicted), latest.suffix.slice(0, overlap)))
  const floor = evicted ? fold(older.room, older.checkpoint, older.suffix.slice(0, evicted)) : older.checkpoint
  check(isDeepStrictEqual(floor, latest.checkpoint))
}

function importDraft(streamID: string, { draftID, log: entries, sent }: Legacy, delivered: boolean): Checkpoint {
  check(streamID && typeof draftID === "string" && draftID && Array.isArray(entries))
  const doc = new Y.Doc()
  const log = entries.map((entry) => {
    const delta = Buffer.from(entry.update, "base64")
    check(delta.toString("base64") === entry.update && entry.version)
    Y.applyUpdate(doc, delta)
    const snapshot = version(doc)
    if (entry.version === snapshot) return entry
    // Old entries put the request hash in the version field.
    check(entry.request === undefined)
    return { update: entry.update, version: snapshot, request: entry.version }
  })
  if (sent) check(sent.sentBy && sent.draftID === draftID && sent.text === doc.getText("text").toString())
  return {
    ...initial(streamID),
    draftID,
    importedCount: log.length,
    log,
    version: log.at(-1)?.version ?? "",
    count: log.length,
    send: sent ? { status: delivered ? "delivered" : "attempted", legacy: sent, text: sent.text } : null,
  }
}

function marker({ streamID, sourceDigest }: Slot) {
  check(sourceDigest)
  return { log: { format: 2, sourceDigest, streamID } }
}

// Migration drains legacy work before taking the queue. Other callers already hold it.
export function summaryStorage(
  storage: Pick<Plugin.Context["storage"], "get" | "set">,
  room: RoomKey,
  home: string,
  window = WINDOW,
) {
  const encoded = encodeURIComponent(room)
  const key = (index: number) => `summary-v2/${encoded}/${index}`
  const legacy = `summary/${encoded}/`
  async function slots() {
    return [await storage.get(key(0)), await storage.get(key(1))]
  }

  function select(values: (Json | undefined)[]) {
    const valid = values.map((value, index) => verify(value, index, room, home, window)).filter((slot) => !!slot)
    const [latest, older] = valid.sort((a, b) => b.generation - a.generation)
    if (!latest) throw new Error("Missing complete summary generation")
    if (older) verifySuccessor(older, latest)
    return structuredClone(latest)
  }

  async function read() {
    const slot = select(await slots())
    if (slot.sourceDigest) check(isDeepStrictEqual(await storage.get(legacy), marker(slot)))
    return slot
  }

  async function save(body: Generation) {
    const slot = { ...body, checksum: checksum(body) }
    await storage.set(key(body.generation % 2), structuredClone(slot))
    return slot
  }

  async function delivered({ draftID, sent }: Legacy) {
    if (!sent) return false
    const receipt = await storage.get(`sent/${encoded}/${draftID}`)
    return isDeepStrictEqual(receipt, { sentBy: sent.sentBy, text: sent.text })
  }

  async function activate(streamID: string) {
    let values = await slots()
    const source = await storage.get(legacy)
    check(source)
    const digest = checksum(source)
    const draft = source as Legacy
    let prepared: Slot | undefined
    if (values.every((value) => value === undefined)) {
      const checkpoint = importDraft(streamID, draft, await delivered(draft))
      const { highest = {}, recent = [], horizon = 0 } = draft
      prepared = await save({
        schema: 2,
        room,
        home,
        streamID,
        generation: 0,
        parent: null,
        sourceDigest: digest,
        checkpoint,
        suffix: [],
        head: checkpoint,
        retry: { highest, recent, horizon },
      })
      values = await slots()
    }
    const slot = select(values)
    if (prepared) check(slot.checksum === prepared.checksum)
    const expected = marker(slot)
    if (isDeepStrictEqual(source, expected)) return slot

    check(slot.generation === 0 && values[1] === undefined)
    const { sourceDigest } = expected.log
    if (Array.isArray(draft.log)) {
      check(digest === sourceDigest && (await delivered(draft)) === (slot.head.send?.status === "delivered"))
    } else {
      check(
        isDeepStrictEqual(source, { log: { sourceDigest } }) ||
          isDeepStrictEqual(source, { log: { sourceDigest, format: 2 } }) ||
          isDeepStrictEqual(source, { log: { sourceDigest, streamID: slot.streamID } }),
      )
    }
    const current = await storage.get(legacy)
    check(current && checksum(current) === digest)
    await storage.set(legacy, structuredClone(expected))
    check(isDeepStrictEqual(await storage.get(legacy), expected))
    return slot
  }

  function append(current: Slot, records: RoomRecord[], retry: RetryState) {
    const all = [...current.suffix, ...records]
    const evicted = all.slice(0, -window)
    return save({
      schema: 2,
      room,
      home,
      streamID: current.streamID,
      ...(current.sourceDigest && { sourceDigest: current.sourceDigest }),
      generation: current.generation + 1,
      parent: current.checksum,
      checkpoint: evicted.length ? fold(room, current.checkpoint, evicted) : current.checkpoint,
      suffix: all.slice(-window),
      head: fold(room, current.head, records),
      retry,
    })
  }

  return {
    read,
    async migrate(streamID: string, presence: Presence) {
      await drainLegacySummaries(presence)
      return serial(room, () => activate(streamID))
    },
    async initialize(streamID: string) {
      if ((await slots()).some((value) => value !== undefined) || (await storage.get(legacy)) !== undefined)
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
      return append(await read(), staged.records, staged.retry)
    },
    // The home queue holds this generation from the read through the decision and save.
    async begin() {
      const current = await read()
      return {
        current,
        commit: (record: RoomRecord, retry: RetryState) => append(current, [record], retry),
      }
    },
  }
}
