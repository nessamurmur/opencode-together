import { expect } from "bun:test"
import { createHash } from "node:crypto"
import type { TestCase } from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Summary, SummaryAck } from "../../../src/rpc.ts"
import { durable } from "./lifetime-model.ts"
import { replayRoom } from "./replay-room.ts"

export async function migrationTrace(tc: TestCase) {
  const fault = tc.draw(gs.sampledFrom(["lost preparation ack", "torn marker", "lost marker ack"]), "fault")
  const text = tc.draw(gs.sampledFrom(["A", "猫", "🐾"]), "text")
  await using d = await replayRoom()
  const { room, call, storage } = d
  d.enable(false)
  const { memberID, secret } = await d.join(room, "Ada")
  const seat = { room, memberID, secret }
  const reader = { ...seat, protocol: "v2" } as const
  try {
    const { draftID } = (await call("open", seat)) as Summary
    const tuple = { protocol: "v2", draftID, memberID, seq: 0 }
    const requestID = JSON.stringify(["v2", draftID, memberID, 0])
    const diff = { start: 0, remove: 0, insert: text }
    const a = { ...seat, draftID, requestID, seq: 0, version: "", diff }
    const first = (await call("update", a)) as SummaryAck
    const b = { ...a, seq: 1, version: first.version, diff: { ...diff, start: text.length } }
    const second = (await call("update", b)) as SummaryAck
    expect(second.text).toBe(text + text)
    expect([first.requestID, second.requestID]).toEqual([requestID, requestID])

    const legacy = `summary/${encodeURIComponent(room)}/`
    const source = await storage.get(legacy)
    const sourceDigest = createHash("sha256").update(JSON.stringify(source)).digest("hex")
    const { set } = storage
    storage.set = async (key, value) => {
      if (key !== legacy && fault !== "lost preparation ack") return set(key, value)
      await set(key, fault === "torn marker" ? { log: { sourceDigest } } : value)
      throw new Error(fault)
    }
    d.enable(true)
    await expect(d.open(reader)).rejects.toThrow(fault)
    storage.set = set
    const slot = `summary-v2/${encodeURIComponent(room)}/0`
    const saved = structuredClone(await storage.get(slot))
    expect(saved).toMatchObject({
      sourceDigest,
      generation: 0,
      suffix: [],
      retry: {
        recent: [
          { requestID, seq: 0 },
          { requestID, seq: 1 },
        ],
      },
    })
    const prepared = d.bytes()
    d.enable(false)
    await expect(call("update", { ...b, seq: 2, version: second.version })).rejects.toThrow(/migration/)
    expect(d.bytes()).toBe(prepared)

    d.enable(true)
    await d.reload()
    const { cursor, floor, nextSeq, summary } = await d.open(reader)
    expect(await storage.get(slot)).toEqual(saved)
    expect(await storage.get(legacy)).toEqual({ log: { format: 2, sourceDigest, streamID: cursor.streamID } })
    expect(cursor).toEqual(floor)
    expect(cursor).toMatchObject({ draftID, version: second.version, count: 2, offset: 0, order: 0 })
    expect(summary?.text).toBe(text + text)
    expect(nextSeq).toBe(0)
    for (const key of [tuple, requestID]) {
      expect(await call("outcome", { ...reader, key })).toEqual({ status: "unknown" })
    }
    const edit = d.edit(reader, cursor, text.length * 2, "B", 0)
    expect(await call("update", edit)).toMatchObject({ requestID, replayed: false, text: `${text}${text}B` })
    const replay = await d.since(reader, floor)
    if (replay.kind !== "replay") throw new Error(replay.reason)
    expect(replay.records).toHaveLength(1)
    expect(replay.records).toEqual(durable(d.bytes()).suffix)
    expect(replay.records[0]).toMatchObject({ requestID, protocol: "v2", count: 3, offset: 1, order: 1 })
    for (const key of [tuple, requestID]) {
      expect(await call("outcome", { ...reader, key })).toEqual({ status: "record", proof: replay.records[0] })
    }
  } finally {
    await d.leave(seat)
  }
}
