import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { decodeSummary as desktopDecode } from "../../src/desktop.cjs"
import type { SummaryAck } from "../../src/rpc.ts"
import { decodeSummary } from "../../src/summary-ot.ts"
import { commitRoom } from "./support/isolated-room.ts"
import { replayRoom } from "./support/replay-room.ts"
import type { Seat } from "./support/room.ts"

type Method = Parameters<typeof decodeSummary>[0]

function checkFields(method: Method, room: string, reply: unknown) {
  const wire: unknown = JSON.parse(JSON.stringify(reply))
  expect<unknown>(decodeSummary(method, room, wire)).toEqual(wire)
  expect<unknown>(desktopDecode(method, room, wire)).toEqual(wire)
  function corrupt(value: unknown, path: string) {
    if (!value || typeof value !== "object") return
    for (const [name, field] of Object.entries(value)) {
      const key = `${path}.${name}`
      Reflect.set(value, name, typeof field === "boolean" ? 1 : false)
      expect(decodeSummary(method, room, wire) === undefined, key).toBe(true)
      Reflect.set(value, name, field)
      corrupt(field, key)
    }
  }
  corrupt(wire, method)
}

test("decoder checks each field of room replies and never accepts an acknowledgement as a read", async () => {
  await using d = await replayRoom()
  const { room, call } = d
  const joined = (await call("join", { room, protocol: "v2" })) as Seat
  try {
    checkFields("join", room, joined)
  } finally {
    await d.leave(joined)
  }
  const ada = await d.enter("Ada")
  await d.say(ada, "hello")
  const open = await d.open(ada)
  checkFields("open", room, open)
  const request = d.edit(ada, open.cursor, 0, "🐾")
  const ack = (await call("update", request)) as SummaryAck
  checkFields("update", room, ack)
  const retry = await call("update", request)
  expect(retry).toMatchObject({ replayed: true })
  checkFields("update", room, retry)
  for (const method of ["open", "join", "snapshot", "catchUp", "send"] as const) {
    expect(decodeSummary(method, room, retry)).toBeUndefined()
    expect(desktopDecode(method, room, retry)).toBeUndefined()
  }
  expect(decodeSummary("open", "elsewhere", open)).toBeUndefined()
  for (const requestID of [` ${ack.requestID}`, JSON.stringify(["v2", ack.draftID, "elsewhere", ack.seq])]) {
    expect(decodeSummary("update", room, { ...ack, requestID })).toBeUndefined()
  }

  const snapshot = await d.snapshot(ada)
  checkFields("snapshot", room, snapshot)
  expect(decodeSummary("snapshot", room, { ...snapshot, summary: ack })).toBeUndefined()
  expect(decodeSummary("snapshot", room, { ...snapshot, ...ack })).toBeUndefined()
  for (const change of [{ count: 2 ** 32 }, { draftID: "other" }, { version: "other" }, { streamID: "other" }]) {
    const cursor = { ...snapshot.cursor, ...change }
    expect(decodeSummary("snapshot", room, { ...snapshot, cursor })).toBeUndefined()
  }
  for (const change of [{ room: "other" }, { memberID: "other" }]) {
    const botGrant = { room, memberID: ada.memberID, botKey: "key", ...change }
    expect(decodeSummary("snapshot", room, { ...snapshot, botGrant })).toBeUndefined()
  }
  const replay = await d.since(ada, open.floor)
  if (replay.kind !== "replay") throw new Error(replay.reason)
  expect(replay.records.map((r) => r.kind)).toEqual(["create", "edit"])
  checkFields("catchUp", room, replay)
  for (const record of replay.records) checkFields("record", room, record)
  const records = [replay.records[0], { ...replay.records[1], room: "elsewhere" }]
  expect(decodeSummary("catchUp", room, { ...replay, records })).toBeUndefined()
  const historical = { historical: replay.records[1] }
  checkFields("update", room, historical)
  expect(decodeSummary("open", room, historical)).toBeUndefined()
  const { lifetime, previousDraftID, writer, base, condition, previousVersion, ranges, delta, ...proof } =
    historical.historical
  checkFields("outcome", room, { status: "historical", proof })
  expect(decodeSummary("outcome", room, { status: "record", proof })).toBeUndefined()
  const fallback = await d.since(ada, { ...open.cursor, streamID: "elsewhere" })
  expect(fallback.kind).toBe("snapshot")
  checkFields("catchUp", room, fallback)
  checkFields("outcome", room, await call("outcome", { ...ada, key: request.requestID }))
  const resolve = (seq: number) => {
    const { secret, ...pending } = d.edit(ada, snapshot.cursor, 0, "B", seq)
    return call("resolve", { ...ada, request: { ...pending, method: "update" } })
  }
  const fence = await resolve(3)
  expect(fence).toMatchObject({ status: "record", proof: { kind: "fence" } })
  checkFields("resolve", room, fence)
  const fenceRecord = decodeSummary("resolve", room, fence)
  if (fenceRecord?.status !== "record") throw new Error("Missing fence")
  const writerAfterRejoin = { ...fenceRecord.proof.writer, memberID: "new" }
  checkFields("record", room, { ...fenceRecord.proof, writer: writerAfterRejoin })
  expect(decodeSummary("record", room, { ...historical.historical, writer: writerAfterRejoin })).toBeUndefined()
  const miss = await call("outcome", { ...ada, key: d.edit(ada, snapshot.cursor, 0, "B", 2).requestID })
  expect(miss).toEqual({ status: "unknown" })
  checkFields("outcome", room, miss)
  expect(decodeSummary("resolve", room, miss)).toBeUndefined()
  const barrier = await resolve(2)
  expect(barrier).toMatchObject({ status: "unknown", admission: "impossible" })
  checkFields("resolve", room, barrier)
  for (const { name, data } of d.events) {
    if (name === "chat" || name === "presence") checkFields(name, room, data)
  }
})

test("decoder checks nested summary events and labels by code point (seed 63217)", () =>
  new hegel.Hegel((tc) => {
    const writer = {
      memberID: "writer",
      name: "Ada",
      initial: "A",
      icon: "🐾",
      colour: { dark: "#ffa657", light: "#a04100" },
    }
    const seq = tc.draw(gs.integers({ minValue: 0, maxValue: Number.MAX_SAFE_INTEGER }), "seq")
    const length = tc.draw(gs.integers({ minValue: 1, maxValue: 128 }), "length")
    const requestID = "🐾".repeat(length)
    const range = { start: 0, remove: 0, insert: "A" }
    const summary = { draftID: "draft", editors: [writer], version: "next", text: "A", update: "AQ==" }
    const op = { writer, seq, requestID, previousVersion: "", version: "next", ranges: [range] }
    const event = { room: "room", lifetime: "live", order: 1, summary, op }
    checkFields("summary", "room", event)
    checkFields("summary", "room", { ...event, summary: { ...summary, sentBy: writer }, op: undefined })
    const invalid = tc.draw(gs.sampledFrom([-1, 1.5, Number.MAX_SAFE_INTEGER + 1]), "invalid")
    for (const change of [{ start: invalid }, { remove: invalid }, { insert: "\ud800" }]) {
      const bad = { ...event, op: { ...op, ranges: [{ ...range, ...change }] } }
      expect(decodeSummary("summary", "room", bad)).toBeUndefined()
    }
    const ack = { ...summary, memberID: writer.memberID, seq, requestID, replayed: false, committedVersion: 1 }
    checkFields("update", "room", ack)
    for (const change of [{ seq: invalid }, { requestID: "" }, { requestID: "🐾".repeat(129) }]) {
      expect(decodeSummary("update", "room", { ...ack, ...change })).toBeUndefined()
      expect(decodeSummary("summary", "room", { ...event, op: { ...op, ...change } })).toBeUndefined()
    }
    for (const committedVersion of [invalid, 2 ** 32]) {
      expect(decodeSummary("update", "room", { ...ack, committedVersion })).toBeUndefined()
    }
    for (const committedVersion of [null, 0, 2 ** 32 - 1]) {
      const valid = { ...ack, committedVersion }
      expect<unknown>(decodeSummary("update", "room", valid)).toEqual(valid)
    }
  })
    .settings({ seed: 63217 })
    .runSync())

test("decoder keeps Send replies distinct from updates and checks the freeze inside a close", async () => {
  using d = await commitRoom()
  const { ada, room, commit } = d
  await commit(d.edit(ada, "", 0, "A"))
  const sent = await commit({ ...d.request(ada, 2), method: "send" })
  if (typeof sent === "string" || !sent.record) throw new Error("Missing freeze")
  checkFields("send", room, sent.reply)
  expect(decodeSummary("update", room, sent.reply)).toBeUndefined()
  const freeze = sent.record
  checkFields("record", room, freeze)
  checkFields("send", room, { historical: { ...freeze, sendStatus: "delivered" } })
  const attempt = { ...freeze, kind: "attempt", offset: 4, result: null }
  checkFields("record", room, attempt)
  const close = { ...attempt, kind: "close", offset: 5, result: "delivered", freeze }
  checkFields("record", room, close)
  expect(decodeSummary("record", room, { ...close, freeze: { ...freeze, sendID: "other" } })).toBeUndefined()
})
