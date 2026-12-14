import { join } from "../../../src/presence.ts"
import { fingerprint, SharedText } from "../../../src/shared-text.ts"
import type { RoomRecord } from "../../../src/summary-storage.ts"

export function records(room: string, text = "A") {
  const seat = join(new Map(), room, "Ada", 0)
  const create: RoomRecord = {
    room,
    streamID: "stream",
    offset: 1,
    order: 0,
    lifetime: "first",
    method: "open",
    kind: "create",
    draftID: "D1",
    previousDraftID: null,
    writer: seat.member,
    seat: seat.member.memberID,
    protocol: "v1",
    seq: null,
    requestID: null,
    fingerprint: null,
    base: null,
    condition: null,
    previousVersion: null,
    version: "",
    count: 0,
    ranges: [],
    delta: null,
    sendID: null,
    result: null,
  }
  function edit(open: RoomRecord, insert: string): RoomRecord {
    const doc = new SharedText()
    const change = { version: "", diff: { start: 0, remove: 0, insert } }
    const delta = doc.append([], seat, change)?.[0]
    if (!delta) throw new Error("Expected a Yjs edit")
    return {
      ...open,
      method: "update",
      kind: "edit",
      offset: open.offset + 1,
      order: open.order + 1,
      previousDraftID: null,
      previousVersion: "",
      base: "",
      fingerprint: fingerprint(seat, change) ?? null,
      version: doc.view.version,
      count: 1,
      ranges: doc.ops[0].ranges,
      delta,
      result: { committedVersion: 1 },
    }
  }
  const first = edit(create, text)
  const freeze: RoomRecord = {
    ...create,
    kind: "freeze",
    method: "send",
    sendID: "msg_D1",
    offset: 3,
    order: 1,
    previousVersion: first.version,
    version: first.version,
    count: 1,
  }
  const attempt: RoomRecord = { ...freeze, kind: "attempt", offset: 4 }
  const close: RoomRecord = { ...freeze, kind: "close", offset: 5, result: "delivered" }
  const next = {
    ...create,
    lifetime: "second",
    offset: 6,
    order: 1,
    previousDraftID: "D1",
    previousVersion: first.version,
    draftID: "D2",
  }
  const second = edit(next, "X")
  function noop(offset: number): RoomRecord {
    return {
      ...next,
      kind: "noop",
      method: "update",
      previousDraftID: null,
      offset,
      order: 2,
      base: second.version,
      previousVersion: second.version,
      version: second.version,
      count: 1,
      result: { committedVersion: 1 },
    }
  }
  return { create, first, freeze, attempt, close, next, second, noop }
}
