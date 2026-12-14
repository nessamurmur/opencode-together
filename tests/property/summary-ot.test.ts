import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import {
  bindSummary as desktopBind,
  decodeSummary as desktopDecode,
  followSummary as desktopFollow,
  transformSummary as desktopTransform,
} from "../../src/desktop.cjs"
import type { SummaryAck, TextDiff } from "../../src/rpc.ts"
import { bindSummary, decodeSummary, followSummary, transformSummary } from "../../src/summary-ot.ts"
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

test("identity keeps peer ranges private in events and replay and checks label lengths 0, 1, 128 and 129", async () => {
  await using d = await replayRoom()
  const bo = await d.enter("Bo")
  const { cursor } = await d.open(bo)
  await d.call("update", d.edit(bo, cursor, 0, "A"))
  const replay = await d.since(bo, cursor)
  if (replay.kind !== "replay") throw new Error(replay.reason)
  const [edit] = replay.records
  const { writer, previousVersion, version, seq, ranges } = edit
  const op = { writer, previousVersion, version, seq, ranges }
  const event = { room: d.room, lifetime: replay.lifetime, order: edit.order, summary: replay.summary, op }
  const legacy = { ...replay.summary, memberID: bo.memberID, seq, committedVersion: 1, replayed: true }
  for (const decode of [decodeSummary, desktopDecode]) {
    for (const length of [0, 1, 128, 129]) {
      const requestID = "🐾".repeat(length)
      const valid = length === 1 || length === 128
      expect(!!decode("summary", d.room, { ...event, op: { ...op, requestID } })).toBe(valid)
      expect(!!decode("update", d.room, { ...legacy, requestID })).toBe(valid)
    }
    const wire = structuredClone({ event, replay, edit })
    const live = decode("summary", d.room, wire.event)
    const history = decode("catchUp", d.room, wire.replay)
    const record = decode("record", d.room, wire.edit)
    wire.edit.ranges[0].insert = "B"
    wire.edit.ranges.length = 0
    expect(live?.op?.ranges).toEqual(ranges)
    expect(record?.ranges).toEqual(ranges)
    if (history?.kind !== "replay") throw new Error("Missing replay")
    expect(history.records[0].ranges).toEqual(ranges)
  }
})

test("identity survives changes to credentials, cursor, caller and outbound ranges (seed 73126)", () =>
  new hegel.Hegel(async (tc) => {
    const seq = tc.draw(gs.integers({ minValue: 0, maxValue: Number.MAX_SAFE_INTEGER }), "sequence")
    const inserts = tc.draw(
      gs.arrays(gs.sampledFrom(["a", "🐾", "日", "e\u0301"]), { minSize: 1, maxSize: 5 }),
      "inserts",
    )
    const diff = inserts.map((insert) => ({ start: 0, remove: 0, insert }))
    const original = structuredClone(diff)
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const { cursor } = await d.open(ada)
    const credentials = { ...ada }
    const client = bindSummary(credentials, async (method, input) => {
      if (method !== "update") return d.call(method, input)
      const sent = structuredClone(input)
      const wire = Reflect.get(input, "diff")
      wire[0].insert = "changed"
      wire.length = 0
      return d.call(method, sent)
    })
    Object.assign(credentials, { room: "other", memberID: "other", secret: "changed" })
    const after = { ...cursor }
    const pending = client.dispatch(after, seq, diff)
    diff[0].insert = "changed"
    diff.length = 0
    after.version = "changed"
    expect(pending.cursor).toEqual(cursor)
    const { request } = pending
    const requestID = JSON.stringify(["v2", cursor.draftID, ada.memberID, seq])
    expect<unknown>(request).toEqual({
      room: d.room,
      memberID: ada.memberID,
      protocol: "v2",
      method: "update",
      draftID: cursor.draftID,
      version: cursor.version,
      expectedVersion: cursor.version,
      seq,
      requestID,
      diff: original,
    })
    if (request.method !== "update") throw new Error("Expected an update")
    expect(Reflect.set(request.diff[0], "insert", "changed")).toBe(false)
    expect(Reflect.set(request.diff, "length", 0)).toBe(false)
    expect(Reflect.set(request, "seq", -1)).toBe(false)
    expect(await pending.reply).toMatchObject({ requestID, text: inserts.join(""), kind: "edit" })
    expect(await client.resolve(pending)).toMatchObject({ status: "record", proof: { requestID, kind: "edit" } })
  })
    .settings({ seed: 73126 })
    .run())

test("identity rejects another seat, a different edit at the same key and a colliding legacy label", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const { cursor } = await d.open(ada)
  const { diff } = d.edit(ada, cursor, 0, "A")
  const client = bindSummary(ada, d.call)
  const pending = client.dispatch(cursor, 1, diff)
  const ack = await pending.reply
  if (!ack || !("memberID" in ack)) throw new Error("Missing acknowledgement")
  const proof = await client.outcome(pending)
  if (proof?.status !== "record") throw new Error("Missing proof")
  const other = d.edit(bo, cursor, 0, "A")
  const wrongSeat = { ...ack, memberID: bo.memberID, requestID: other.requestID }
  expect(decodeSummary("update", d.room, wrongSeat)).toBeDefined()
  const legacy = {
    draftID: ack.draftID,
    version: ack.version,
    text: ack.text,
    editors: ack.editors,
    update: ack.update,
    memberID: ada.memberID,
    seq: 1,
    requestID: ack.requestID,
    replayed: true,
    committedVersion: 1,
  }
  expect(decodeSummary("update", d.room, legacy)).toBeDefined()
  for (const reply of [wrongSeat, legacy, { ...ack, streamID: "other" }, { ...ack, fingerprint: "other" }]) {
    expect(await bindSummary(ada, async () => reply).dispatch(cursor, 1, diff).reply).toBeUndefined()
  }
  const replay = desktopBind(ada, async () => ack)
  expect(await replay.dispatch(cursor, 1, diff).reply).toEqual(ack)
  expect(await replay.dispatch(cursor, 1, { ...diff, insert: "B" }).reply).toBeUndefined()
  const historical = { historical: proof.proof }
  const retry = bindSummary(ada, async () => historical)
  expect(await retry.dispatch(cursor, 1, diff).reply).toEqual(historical)
  expect(await retry.dispatch(cursor, 2, diff).reply).toBeUndefined()
  const { lifetime, previousDraftID, writer, base, condition, previousVersion, ranges, delta, ...saved } = proof.proof
  const evidence = { status: "historical", proof: saved }
  const lookup = bindSummary(ada, async () => evidence)
  expect<unknown>(await lookup.outcome(pending)).toEqual(evidence)
  expect<unknown>(await lookup.resolve(pending)).toEqual(evidence)
  const wrong = bindSummary(bo, async () => proof)
  const own = wrong.dispatch(cursor, 1, diff)
  expect(await wrong.outcome(own)).toBeUndefined()
  expect(await wrong.resolve(own)).toBeUndefined()
})

test("identity follows the original promise through late replies and a new seat resolving a lost Send", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const { cursor } = await d.open(ada)
  const late = Promise.withResolvers<void>()
  const first = bindSummary(ada, async (method, input) => {
    if (method === "send") throw new Error("lost")
    const reply = await d.call(method, input)
    await late.promise
    return reply
  })
  const diff = { start: 0, remove: 0, insert: "A" }
  const edit = first.dispatch(cursor, 1, diff)
  const current = await d.snapshot(ada)
  expect(current.summary?.text).toBe("A")
  const lost = first.dispatch(current.cursor, 2)
  await expect(lost.reply).rejects.toThrow("lost")
  late.resolve()
  expect(await edit.reply).toMatchObject({ seq: 1, kind: "edit" })
  await d.leave(ada)
  const bo = await d.enter("Bo")
  const next = bindSummary(bo, d.call)
  expect(await next.outcome(edit)).toMatchObject({ status: "record", proof: { seat: ada.memberID, seq: 1 } })
  expect(await next.outcome(lost)).toEqual({ status: "unknown" })
  const fence = await next.resolve(lost)
  expect(fence).toMatchObject({
    status: "record",
    proof: {
      seat: ada.memberID,
      writer: { memberID: bo.memberID },
      seq: 2,
      kind: "fence",
      base: null,
      condition: current.cursor.version,
    },
  })
  expect(await next.outcome(lost)).toEqual(fence)
  const skipped = bindSummary(ada, async () => undefined).dispatch(cursor, 0, diff)
  const miss = await next.resolve(skipped)
  expect(miss).toMatchObject({ status: "unknown", admission: "impossible" })
  if (miss?.status !== "unknown") throw new Error("Missing barrier")
  const foreign = bindSummary(bo, async () => ({ ...miss, barrier: { ...miss.barrier, streamID: "other" } }))
  expect(await foreign.resolve(skipped)).toBeUndefined()
  if (fence?.status !== "record") throw new Error("Missing fence")
  const retry = bindSummary(ada, async () => ({ historical: fence.proof }))
  expect(await retry.dispatch(current.cursor, 2).reply).toEqual({ historical: fence.proof })
  expect(await retry.dispatch(current.cursor, 2, diff).reply).toBeUndefined()
})

test("identity matches a Send freeze only for the reviewed version", async () => {
  using d = await commitRoom()
  const { ada, commit } = d
  await commit(d.edit(ada, "", 0, "A"))
  const open = await d.open(ada)
  if (typeof open === "string" || !("read" in open) || !open.read) throw new Error("Missing cursor")
  const { cursor } = open.read
  const sent = await commit({ ...d.request(ada, 2), method: "send", expectedVersion: cursor.version ?? "" })
  if (typeof sent === "string" || !sent.record) throw new Error("Missing freeze")
  const client = bindSummary(ada, async () => sent.reply)
  expect(await client.dispatch(cursor, 2).reply).toMatchObject({ method: "send", kind: "freeze" })
  expect(await client.dispatch({ ...cursor, version: "other" }, 2).reply).toBeUndefined()
})

function link() {
  const calls: { method: string; input: object; reply: PromiseWithResolvers<unknown> }[] = []
  const events: ((name: "record" | "presence" | "summary", data: unknown) => void)[] = []
  const trace: string[] = []
  const timers = new Map<() => void, number>()
  let reconnect = () => {}
  return {
    calls,
    trace,
    events,
    timers,
    schedule(ms: number, run: () => void) {
      timers.set(run, ms)
      return () => timers.delete(run)
    },
    reconnect: () => reconnect(),
    tick() {
      const [[run, delay]] = timers
      timers.delete(run)
      run()
      return delay
    },
    call(method: string, input: object) {
      trace.push(method)
      const reply = Promise.withResolvers<unknown>()
      calls.push({ method, input, reply })
      return reply.promise
    },
    subscribe(receive: (typeof events)[number]) {
      trace.push("subscribe")
      events.push(receive)
      return () => void trace.push("unsubscribe")
    },
    connected(run: () => void) {
      reconnect = run
      return () => void trace.push("disconnect")
    },
  }
}

test("transport recovers silent edits on reconnect and idle probes, including in Desktop", async () => {
  for (const follow of [followSummary, desktopFollow]) {
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const bo = await d.enter("Bo")
    const wire = link()
    const credentials = { ...bo }
    const client = follow(credentials, wire)
    Object.assign(credentials, { room: "other", memberID: "other", secret: "changed" })
    const seen: string[] = []
    const off = client.subscribe(() => seen.push(client.state()?.summary?.text ?? "missing"))
    async function answer() {
      const [{ method, input, reply }] = wire.calls.splice(0, 1)
      reply.resolve(await d.call(method, input))
      await Bun.sleep(0)
    }
    expect(wire.trace).toEqual(["subscribe", "open"])
    await answer()
    const initial = client.state()
    if (!initial) throw new Error("Missing open")
    await d.call("update", d.edit(ada, initial.cursor, 0, "A"))
    expect(client.state()?.summary?.text).toBe("")
    const [oldTimer] = wire.timers.keys()
    wire.reconnect()
    expect(wire.trace.slice(-3)).toEqual(["unsubscribe", "subscribe", "snapshot"])
    await answer()
    const first = client.state()
    if (!first?.summary) throw new Error("Missing snapshot")
    expect(first.summary.text).toBe("A")
    await d.call("update", d.edit(ada, first.cursor, 1, "B", 2))
    const replay = await d.since(bo, first.cursor)
    if (replay.kind !== "replay") throw new Error(replay.reason)
    const [edit] = replay.records
    oldTimer()
    wire.events[0]("record", edit)
    wire.events[1]("record", { ...edit, room: "other" })
    expect(wire.calls).toHaveLength(0)
    const after = { ...first.cursor }
    Reflect.set(first.cursor, "offset", 999)
    Reflect.set(first.summary, "text", "changed")
    expect(client.state()?.summary?.text).toBe("A")
    wire.tick()
    expect(wire.calls[0]).toMatchObject({ method: "catchUp", input: { after } })
    await answer()
    expect(seen).toEqual(["", "A", "AB"])
    off()
    await d.call("update", d.edit(ada, replay.cursor, 2, "C", 3))
    const latest = await d.since(bo, replay.cursor)
    if (latest.kind !== "replay") throw new Error(latest.reason)
    wire.events[1]("record", latest.records[0])
    await answer()
    expect(client.state()?.summary?.text).toBe("ABC")
    expect(seen).toHaveLength(3)
    client.open()
    const [late] = wire.calls.splice(0, 1)
    client.dispose()
    late.reply.resolve({ ...(await d.open(bo)), lifetime: "late" })
    await Bun.sleep(0)
    expect(client.state()?.lifetime).toBe(latest.lifetime)
    expect(wire.timers.size).toBe(0)
    expect(wire.trace.slice(-2).sort()).toEqual(["disconnect", "unsubscribe"])
    wire.events[1]("record", { ...edit, offset: 10 })
    wire.reconnect()
    expect(wire.calls).toHaveLength(0)
  }
})

test("transport ignores reversed opens, delayed rebases and replies from old subscriptions (seed 81732)", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const start = await d.open(bo)
  await d.call("update", d.edit(ada, start.cursor, 0, "A"))
  const a = await d.open(bo)
  const replay = await d.since(bo, start.cursor)
  await d.call("update", d.edit(ada, a.cursor, 1, "B", 2))
  const ab = await d.open(bo)
  const snapshot = await d.snapshot(bo)
  const unchanged = await d.since(bo, ab.cursor)
  await new hegel.Hegel(async (tc) => {
    const order = tc.draw(gs.permutations([0, 1, 2, 3]), "delivery")
    const wire = link()
    const client = followSummary(bo, wire)
    wire.calls[0].reply.resolve(start)
    await Bun.sleep(0)
    client.rebase()
    wire.reconnect()
    client.open()
    client.open()
    expect(wire.calls.map((c) => c.method)).toEqual(["open", "catchUp", "snapshot", "open", "open"])
    const responses = [replay, snapshot, a, ab]
    let text = ""
    for (const i of order) {
      if (i === 3) text = "AB"
      wire.calls[i + 1].reply.resolve(responses[i])
      await Bun.sleep(0)
      expect(client.state()?.summary?.text).toBe(text)
    }
    client.rebase()
    client.open()
    wire.calls[6].reply.resolve({ ...ab, lifetime: "current" })
    await Bun.sleep(0)
    wire.calls[5].reply.resolve({ ...unchanged, lifetime: "old" })
    await Bun.sleep(0)
    expect(client.state()?.lifetime).toBe("current")
    client.open()
    wire.calls[7].reply.resolve(a)
    await Bun.sleep(0)
    expect(client.state()?.summary?.text).toBe("AB")
    client.dispose()
  })
    .settings({ seed: 81732 })
    .run()
})

test("transport times out lost reads, backs off and stops on loss of membership", async () => {
  await using d = await replayRoom()
  const bo = await d.enter("Bo")
  const open = await d.open(bo)
  const wire = link()
  const client = followSummary(bo, wire)
  wire.tick()
  const delay = wire.tick()
  expect(delay).toBeGreaterThan(0)
  wire.calls[1].reply.reject(new Error("unavailable"))
  await Bun.sleep(0)
  expect(wire.tick()).toBeGreaterThan(delay)
  wire.calls[2].reply.resolve(open)
  await Bun.sleep(0)
  wire.calls[0].reply.reject({ type: "not_member" })
  await Bun.sleep(0)
  wire.tick()
  expect(wire.calls[3].method).toBe("catchUp")
  await d.leave(bo)
  const { method, input, reply } = wire.calls[3]
  reply.resolve(await d.call(method, input))
  await Bun.sleep(0)
  expect(wire.timers.size).toBe(0)
  wire.reconnect()
  client.open()
  client.rebase()
  expect(wire.calls).toHaveLength(4)
})

async function respond(wire: ReturnType<typeof link>, value: unknown) {
  const [call] = wire.calls.splice(0, 1)
  call.reply.resolve(value)
  await call.reply.promise
}

test("follower rejects a replay that skips A even when the reply shows AB", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const start = await d.open(bo)
  await d.call("update", d.edit(ada, start.cursor, 0, "A"))
  const a = await d.snapshot(bo)
  await d.call("update", d.edit(ada, a.cursor, 1, "B", 2))
  const ab = await d.since(bo, start.cursor)
  if (ab.kind !== "replay") throw new Error(ab.reason)
  const [first, second] = ab.records
  const wire = link()
  const client = followSummary(bo, wire)
  await respond(wire, start)
  client.rebase()
  for (const records of [
    [second],
    [],
    [first, first],
    [first, { ...second, order: first.order }],
    [first, { ...second, previousVersion: "other" }],
    [first, { ...second, count: first.count, result: { committedVersion: first.count } }],
    [first, { ...second, ranges: [{ start: 1, remove: 0, insert: "C" }] }],
  ]) {
    const broken = { ...ab, records }
    expect(decodeSummary("catchUp", d.room, broken)).toBeDefined()
    await respond(wire, broken)
    expect(client.state()?.summary?.text).toBe("")
    expect(client.writable()).toBeUndefined()
    wire.tick()
    expect(wire.calls[0]).toMatchObject({ method: "catchUp", input: { after: start.cursor } })
  }
  await respond(wire, ab)
  expect(client.state()?.summary?.text).toBe("AB")
  expect(client.writable()).toEqual(ab.cursor)
  client.dispose()
})

test("follower drains B before A and a false offset 1000 through slow reads to AB (seed 91357)", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const start = await d.open(bo)
  await d.call("update", d.edit(ada, start.cursor, 0, "A"))
  const a = await d.since(bo, start.cursor)
  await d.call("update", d.edit(ada, a.cursor, 1, "B", 2))
  const b = await d.since(bo, a.cursor)
  if (a.kind !== "replay" || b.kind !== "replay") throw new Error("Missing replay")
  const [first] = a.records
  const [second] = b.records
  const falseTarget = { ...second, offset: 1000 }
  await new hegel.Hegel(async (tc) => {
    const duplicates = tc.draw(gs.arrays(gs.sampledFrom([first, second, falseTarget]), { maxSize: 12 }), "duplicates")
    const before = tc.draw(gs.booleans(), "false target before B")
    const split = tc.draw(gs.integers({ minValue: 0, maxValue: duplicates.length }), "slow reply")
    const wire = link()
    const client = followSummary(bo, wire)
    const ready: string[] = []
    client.subscribe(() => {
      if (client.writable()) ready.push(client.state()?.summary?.text ?? "missing")
    })
    await respond(wire, start)
    expect(client.writable()).toEqual(start.cursor)
    const receive = wire.events[0]
    if (before) receive("record", falseTarget)
    else wire.tick()
    for (const record of [second, first, falseTarget, ...duplicates.slice(0, split)]) receive("record", record)
    expect(wire.calls).toHaveLength(1)
    expect(client.writable()).toBeUndefined()
    await respond(wire, a)
    expect(client.state()?.summary?.text).toBe("A")
    expect(client.writable()).toBeUndefined()
    expect(wire.calls).toHaveLength(1)
    expect(wire.calls[0]).toMatchObject({ method: "catchUp", input: { after: a.cursor } })
    for (const record of duplicates.slice(split)) receive("record", record)
    await respond(wire, b)
    expect(client.state()?.summary?.text).toBe("AB")
    expect(ready).toEqual(["", "AB"])
    expect(client.writable()).toEqual(b.cursor)
    receive("record", first)
    receive("record", second)
    expect(wire.calls).toHaveLength(0)
    client.dispose()
    expect(client.writable()).toBeUndefined()
  })
    .settings({ seed: 91357 })
    .run()
})

test("follower coalesces repeated rebases and discards a false target after one fresh check", async () => {
  await using d = await replayRoom()
  const bo = await d.enter("Bo")
  const start = await d.open(bo)
  const wire = link()
  const client = followSummary(bo, wire)
  await respond(wire, start)
  await d.call("update", d.edit(bo, start.cursor, 0, "A"))
  const a = await d.since(bo, start.cursor)
  if (a.kind !== "replay") throw new Error(a.reason)
  client.rebase()
  client.rebase()
  client.rebase()
  expect(wire.calls).toHaveLength(1)
  await respond(wire, a)
  expect(client.state()?.summary?.text).toBe("A")
  expect(client.writable()).toBeUndefined()
  const head = await d.since(bo, a.cursor)
  await respond(wire, head)
  expect(client.writable()).toEqual(a.cursor)
  wire.events[0]("record", { ...a.records[0], offset: 1000 })
  expect(client.writable()).toBeUndefined()
  expect(wire.calls).toHaveLength(1)
  await respond(wire, head)
  expect(wire.calls).toHaveLength(0)
  expect(client.writable()).toEqual(a.cursor)
  client.dispose()
})

test("follower refetches a changed version at the same cursor and accepts only the unchanged head", async () => {
  await using d = await replayRoom()
  const bo = await d.enter("Bo")
  const start = await d.open(bo)
  await d.call("update", d.edit(bo, start.cursor, 0, "A"))
  const a = await d.since(bo, start.cursor)
  if (a.kind !== "replay") throw new Error(a.reason)
  const [edit] = a.records
  const head = await d.since(bo, a.cursor)
  const version = "different"
  for (const follow of [followSummary, desktopFollow]) {
    const wire = link()
    const client = follow(bo, wire)
    await respond(wire, start)
    wire.events[0]("record", edit)
    await respond(wire, a)
    expect(client.writable()).toEqual(a.cursor)
    wire.events[0]("record", { ...edit, version, delta: { ...edit.delta, version } })
    expect(wire.calls[0]).toMatchObject({ method: "catchUp", input: { after: a.cursor } })
    expect(client.writable()).toBeUndefined()
    const changed = { ...head, cursor: { ...head.cursor, version }, summary: { ...head.summary, version } }
    expect(decodeSummary("catchUp", d.room, changed)).toBeDefined()
    await respond(wire, changed)
    expect(client.state()?.cursor).toEqual(a.cursor)
    expect(client.writable()).toBeUndefined()
    wire.tick()
    await respond(wire, head)
    expect(client.writable()).toEqual(a.cursor)
    client.dispose()
  }
})

test("follower replays across reload and takes an expired snapshot after the next reload", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const wire = link()
  const client = followSummary(bo, wire)
  const start = await d.open(bo)
  await respond(wire, start)
  await d.call("update", d.edit(ada, start.cursor, 0, "A"))
  await d.reload()
  async function catchUp(kind: "replay" | "snapshot") {
    client.rebase()
    const [{ method, input }] = wire.calls
    const result = await d.call(method, input)
    expect(result).toMatchObject(kind === "snapshot" ? { kind, reason: "expired" } : { kind })
    await respond(wire, result)
    const state = client.state()
    if (!state) throw new Error("Missing state")
    expect(client.writable()).toEqual(state.cursor)
    return state
  }
  const a = await catchUp("replay")
  expect(a.lifetime).not.toBe(start.lifetime)
  expect(a.summary?.text).toBe("A")
  for (let seq = 2; seq <= 257; seq++) await d.call("update", d.edit(ada, a.cursor, 1, "", seq))
  await d.call("update", d.edit(ada, a.cursor, 1, "B", 258))
  await d.reload()
  const ab = await catchUp("snapshot")
  expect(ab.lifetime).not.toBe(a.lifetime)
  expect(ab.summary?.text).toBe("AB")
  expect(ab.floor.offset).toBe(a.cursor.offset + 1)
  client.dispose()
})

test("counts reject a replayed version reused at a higher count after a snapshot jump", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const start = await d.open(ada)
  await d.call("update", d.edit(ada, start.cursor, 0, "A"))
  const a = await d.snapshot(ada)
  await d.call("update", d.edit(ada, a.cursor, 1, "B", 2))
  const ab = await d.since(ada, start.cursor)
  await d.call("update", d.edit(ada, ab.cursor, 2, "C", 3))
  const abc = await d.snapshot(ada)
  const version = a.cursor.version
  const changed = { ...abc, cursor: { ...abc.cursor, version }, summary: { ...abc.summary, version } }
  expect(decodeSummary("snapshot", d.room, changed)).toBeDefined()
  for (const follow of [followSummary, desktopFollow]) {
    const wire = link()
    const client = follow(ada, wire)
    await respond(wire, start)
    client.rebase()
    await respond(wire, ab)
    expect(client.writable()).toEqual(ab.cursor)
    wire.reconnect()
    await respond(wire, changed)
    expect(client.state()?.summary?.text).toBe("AB")
    expect(client.writable()).toBeUndefined()
    wire.tick()
    await respond(wire, abc)
    expect(client.writable()).toEqual(abc.cursor)
    client.dispose()
  }
})

test("counts keep no-op proof at zero and four through unchanged reads and reject four changed to two", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const requests = bindSummary(ada, d.call)
  let seq = 0
  for (const count of [0, 4]) {
    for (let i = 0; i < count; i++) {
      const { cursor } = await d.open(ada)
      await d.call("update", d.edit(ada, cursor, i, "A", seq++))
    }
    const start = await d.open(ada)
    const pending = requests.dispatch(start.cursor, seq++, { start: 0, remove: 0, insert: "" })
    const ack = await pending.reply
    const decision = await requests.outcome(pending)
    if (decision?.status !== "record") throw new Error("Missing no-op")
    expect(decision.proof).toMatchObject({ kind: "noop", count, version: start.cursor.version })
    const replay = await d.since(ada, start.cursor)
    const same = await d.snapshot(ada)
    expect(same.cursor).toEqual({ ...start.cursor, offset: start.cursor.offset + 1 })
    const wrong = count === 4 ? 2 : 1
    const proof = { ...decision.proof, count: wrong, result: { committedVersion: wrong } }
    const changed = { status: "record", proof }
    expect(decodeSummary("outcome", d.room, changed)).toBeDefined()
    for (const follow of [followSummary, desktopFollow]) {
      const wire = link()
      const client = follow(ada, wire)
      await respond(wire, start)
      expect(client.verify(pending, ack)).toBe(false)
      expect(client.verify(pending, decision)).toBe(true)
      client.rebase()
      await respond(wire, replay)
      wire.reconnect()
      await respond(wire, same)
      expect(client.writable()).toEqual(same.cursor)
      expect(client.verify(pending, changed)).toBe(false)
      expect(client.verify(pending, decision)).toBe(true)
      client.dispose()
    }
  }
})

test("counts reject a changed no-op before the first proof from a retired draft", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const start = await d.open(ada)
  for (let seq = 1; seq <= 4; seq++) {
    const { cursor } = await d.snapshot(ada)
    await d.call("update", d.edit(ada, cursor, 0, "A", seq))
  }
  const { cursor } = await d.snapshot(ada)
  const requests = bindSummary(ada, d.call)
  const pending = requests.dispatch(cursor, 5, { start: 0, remove: 0, insert: "" })
  await pending.reply
  const real = await requests.outcome(pending)
  if (real?.status !== "record") throw new Error("Missing no-op")
  expect(real.proof).toMatchObject({ kind: "noop", count: 4 })
  const changed = { ...real, proof: { ...real.proof, count: 2, result: { committedVersion: 2 } } }
  expect(decodeSummary("outcome", d.room, changed)).toBeDefined()
  const replacement = {
    ...start,
    cursor: { ...start.cursor, draftID: "next", order: 4, offset: 10 },
    summary: { ...start.summary, draftID: "next" },
  }
  for (const follow of [followSummary, desktopFollow]) {
    const wire = link()
    const client = follow(ada, wire)
    await respond(wire, replacement)
    expect([client.verify(pending, changed), client.verify(pending, real)]).toEqual([false, true])
    expect(client.writable()).toEqual(replacement.cursor)
    client.dispose()
  }
})

test("counts retain late proof after draft retirement without moving the follower", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const start = await d.open(ada)
  const requests = bindSummary(ada, d.call)
  const pending = requests.dispatch(start.cursor, 1, { start: 0, remove: 0, insert: "A" })
  await pending.reply
  const late = await requests.resolve(pending)
  if (late?.status !== "record") throw new Error("Missing edit")
  const { lifetime, previousDraftID, writer, base, condition, previousVersion, ranges, delta, ...proof } = late.proof
  const saved = { status: "historical", proof }
  const replacement = {
    ...start,
    cursor: { ...start.cursor, draftID: "next", order: 1, offset: 6 },
    summary: { ...start.summary, draftID: "next" },
  }
  for (const follow of [followSummary, desktopFollow]) {
    const wire = link()
    const client = follow(ada, wire)
    await respond(wire, start)
    client.open()
    await respond(wire, replacement)
    expect(client.writable()).toEqual(replacement.cursor)
    const state = client.state()
    let notifications = 0
    client.subscribe(() => notifications++)
    const other = { ...saved, proof: { ...proof, version: "other" } }
    expect(client.verify(pending, { ...other, proof: { ...other.proof, fingerprint: "wrong" } })).toBe(false)
    expect(client.verify(pending, { status: "unknown" })).toBe(false)
    const jump = { ...proof, offset: 3, order: 2, count: 2, result: { committedVersion: 2 } }
    expect(client.verify(pending, { ...saved, proof: jump })).toBe(false)
    const future = { ...proof, kind: "condition", offset: 20, order: 10, count: 10, result: { committedVersion: null } }
    expect(client.verify(pending, { ...saved, proof: future })).toBe(false)
    expect(client.verify(pending, { ...saved, proof: { ...proof, offset: 20 } })).toBe(false)
    expect(client.verify(pending, saved)).toBe(true)
    expect(client.verify(pending, other)).toBe(false)
    expect(client.verify(pending, late)).toBe(true)
    expect(client.state()).toEqual(state)
    expect(client.writable()).toEqual(replacement.cursor)
    expect(notifications).toBe(0)
    expect(wire.calls).toHaveLength(0)
    client.dispose()
    expect(client.verify(pending, late)).toBe(false)
  }
})

async function skippedVersions(d: Awaited<ReturnType<typeof replayRoom>>) {
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const start = await d.open(ada)
  await d.call("update", d.edit(bo, start.cursor, 0, "A"))
  const base = await d.open(ada)
  const requests = bindSummary(ada, d.call)
  async function missed(count: number) {
    const { cursor } = await d.snapshot(bo)
    await d.call("update", d.edit(bo, cursor, count - 1, "B", count))
    const pending = requests.dispatch(base.cursor, count, { start: 0, remove: 0, insert: "X" })
    await pending.reply
    const decision = await requests.outcome(pending)
    if (decision?.status !== "record") throw new Error("Missing condition")
    expect(decision.proof).toMatchObject({ kind: "condition", count, result: { committedVersion: null } })
    return { pending, decision }
  }
  const history: Awaited<ReturnType<typeof missed>>[] = []
  for (let count = 2; count <= 6; count++) history.push(await missed(count))
  const head = await d.snapshot(ada)
  return { ada, bo, base, history, head }
}

test("counts reject impossible order across a snapshot jump and allow the next real edits", async () => {
  await using d = await replayRoom()
  const { ada, bo, base, history, head } = await skippedVersions(d)
  expect(base.cursor).toMatchObject({ offset: 2, order: 1, count: 1 })
  expect(head.cursor).toMatchObject({ offset: 12, order: 6, count: 6 })
  const { pending, decision } = history[0]
  const proof = { ...decision.proof, offset: 11, order: 8, count: 8, previousVersion: "future", version: "future" }
  const changed = { ...decision, proof }
  expect(decodeSummary("outcome", d.room, changed)).toBeDefined()
  for (const seq of [7, 8]) {
    const { cursor } = await d.snapshot(bo)
    await d.call("update", d.edit(bo, cursor, 0, "C", seq))
  }
  const next = await d.snapshot(ada)
  expect(next.cursor.count).toBe(8)
  for (const follow of [followSummary, desktopFollow]) {
    const wire = link()
    const client = follow(ada, wire)
    await respond(wire, base)
    wire.reconnect()
    await respond(wire, head)
    expect(client.writable()).toEqual(head.cursor)
    const accepted = client.verify(pending, changed)
    wire.reconnect()
    await respond(wire, next)
    expect([accepted, client.state()?.cursor.count, client.writable()?.count]).toEqual([false, 8, 8])
    for (const offset of [13, 15]) {
      const misplaced = { ...decision, proof: { ...decision.proof, offset } }
      expect(client.verify(pending, misplaced)).toBe(false)
    }
    expect(client.verify(pending, decision)).toBe(true)
    client.dispose()
  }
})

test("counts preserve bounds across skipped versions and reordered decisions (seed 39182)", async () => {
  await using d = await replayRoom()
  const { ada, base, history, head } = await skippedVersions(d)
  await new hegel.Hegel(async (tc) => {
    const order = tc.draw(gs.permutations([0, 1, 2, 3, 4]), "proof order")
    const imported = tc.draw(gs.integers({ minValue: 1, maxValue: 100 }), "prior edits")
    const wire = link()
    const client = followSummary(ada, wire)
    const floor = { ...base.floor, draftID: base.cursor.draftID, version: "prior", count: imported }
    const initial = { ...base, floor, cursor: { ...base.cursor, count: imported + 1 } }
    await respond(wire, initial)
    wire.reconnect()
    const cursor = { ...head.cursor, count: imported + 6 }
    await respond(wire, { ...head, floor, cursor })
    expect(client.writable()).toEqual(cursor)
    const shifted = history.map(({ pending, decision }) => ({
      pending: { ...pending, cursor: initial.cursor },
      decision,
    }))
    for (const i of order) {
      const { pending, decision } = shifted[i]
      const count = imported + i + 2
      const proof = { ...decision.proof, count }
      const wrongCursor = { ...pending, cursor: { ...pending.cursor, count: imported } }
      expect(client.verify(wrongCursor, { ...decision, proof })).toBe(false)
      const wrong = { ...proof, count: count - 1 }
      expect(client.verify(pending, { ...decision, proof: wrong })).toBe(false)
      expect(client.verify(pending, { ...decision, proof })).toBe(true)
      expect(client.verify(pending, { ...decision, proof: { ...proof, count: count + 1 } })).toBe(false)
    }
    const { pending, decision } = shifted[2]
    const changed = { ...decision.proof, count: imported + 2, order: 2 }
    expect(client.verify(pending, { ...decision, proof: changed })).toBe(false)
    expect(client.verify(pending, { ...decision, proof: { ...changed, version: base.cursor.version } })).toBe(false)
    expect(client.state()?.cursor).toEqual(cursor)
    client.dispose()
  })
    .settings({ seed: 39182 })
    .run()
})

function applyRanges(text: string, changes: TextDiff[]) {
  let end = 0
  let result = ""
  for (const { start, remove, insert } of changes) {
    expect(start).toBeGreaterThanOrEqual(end)
    expect(remove).toBeGreaterThanOrEqual(0)
    expect(start + remove).toBeLessThanOrEqual(text.length)
    expect(text.slice(end, start).isWellFormed() && text.slice(start, start + remove).isWellFormed()).toBe(true)
    result += text.slice(end, start) + insert
    end = start + remove
  }
  return result + text.slice(end)
}

function checkMerge(text: string, peer: TextDiff[], local: TextDiff[][], expected: string) {
  const theirs = applyRanges(text, peer)
  const ours = local.reduce(applyRanges, text)
  for (const transform of [transformSummary, desktopTransform]) {
    const merged = transform(text, peer, local)
    if (!merged) throw new Error("Valid ranges rejected")
    expect(merged.local).toHaveLength(local.length)
    expect(merged.local.reduce(applyRanges, theirs)).toBe(expected)
    expect(applyRanges(ours, merged.peer)).toBe(expected)
    for (const change of [...merged.peer, ...merged.local.flat()]) {
      expect(change.remove > 0 || change.insert !== "").toBe(true)
    }
  }
}

const point = gs.sampledFrom(["a", "🦊", "日", "e", "\u0301", "\n"])
function edits(text: string) {
  const offsets = [0]
  for (const char of text) offsets.push(offsets[offsets.length - 1] + char.length)
  return gs.composite((tc) => {
    const inserts = tc.draw(gs.arrays(gs.arrays(point, { maxSize: 3 }), { minSize: 1, maxSize: 5 }))
    const size = inserts.length * 2
    const cuts = tc.draw(gs.arrays(gs.sampledFrom(offsets), { minSize: size, maxSize: size })).toSorted((a, b) => a - b)
    return inserts.map((chars, i) => ({
      start: cuts[2 * i],
      remove: cuts[2 * i + 1] - cuts[2 * i],
      insert: chars.join(""),
    }))
  })
}

test("ranges agree in both Unicode application orders with peer inserts first on ties (seed 51842)", () =>
  new hegel.Hegel((tc) => {
    const text = tc.draw(gs.arrays(point, { maxSize: 12 }), "base").join("")
    const peer = tc.draw(edits(text), "peer")
    const local = tc.draw(edits(text), "local")
    const changes = [...peer, ...local]
    let expected = ""
    let offset = 0
    for (const char of [...text, ""]) {
      for (const change of changes) if (change.start === offset) expected += change.insert
      if (!changes.some(({ start, remove }) => start <= offset && offset < start + remove)) expected += char
      offset += char.length
    }
    checkMerge(text, peer, [local], expected)
  })
    .settings({ seed: 51842, testCases: 500 })
    .runSync())

test("ranges keep XY when a peer turns dog into XdogY during deletion", () => {
  const surround = [
    { start: 0, remove: 0, insert: "X" },
    { start: 3, remove: 0, insert: "Y" },
  ]
  const erase = [{ start: 0, remove: 3, insert: "" }]
  checkMerge("dog", surround, [erase], "XY")
  checkMerge("dog", erase, [surround], "XY")
  checkMerge("dog", erase, [erase], "")
})

test("ranges carry a peer insertion through pending typing and both queues, including Y replacing P", () => {
  const peer = [{ start: 2, remove: 0, insert: "🐾" }]
  const pending = [{ start: 0, remove: 3, insert: "P" }]
  const queued = [{ start: 0, remove: 1, insert: "Y" }]
  const held = [{ start: 1, remove: 0, insert: "!" }]
  checkMerge("🦊a", peer, [pending], "P🐾")
  checkMerge("🦊a", peer, [pending, queued], "Y🐾")
  checkMerge("🦊a", peer, [pending, queued, held], "Y🐾!")
})

test("ranges preserve a replacement even if the peer deletes the same characters", () => {
  const peer = [{ start: 0, remove: 1, insert: "" }]
  checkMerge("P", peer, [[{ start: 0, remove: 1, insert: "Y" }]], "Y")
  checkMerge("P", peer, [[{ start: 0, remove: 1, insert: "P" }]], "P")
})

test("ranges reject broken UTF-16 boundaries on each batch's own base", () => {
  for (const transform of [transformSummary, desktopTransform]) {
    const pending = [{ start: 0, remove: 1, insert: "🐾" }]
    for (const bad of [
      [{ start: 1, remove: 0, insert: "Y" }],
      [{ start: 0, remove: 1, insert: "" }],
      [{ start: 0, remove: 3, insert: "" }],
      [{ start: 0, remove: 0, insert: "\ud800" }],
    ]) {
      expect(transform("🐾", bad, [])).toBeUndefined()
      expect(transform("P", [], [pending, bad])).toBeUndefined()
    }
  }
})

test("ranges split a deletion around the exact peer insertion even when all characters match", () => {
  const peer = [{ start: 2, remove: 0, insert: "🐾" }]
  const erase = [{ start: 0, remove: 4, insert: "" }]
  for (const transform of [transformSummary, desktopTransform]) {
    const merged = transform("🐾🐾", peer, [erase])
    expect(merged?.local).toEqual([
      [
        { start: 0, remove: 2, insert: "" },
        { start: 4, remove: 2, insert: "" },
      ],
    ])
  }
})

const a = { start: 0, remove: 0, insert: "A" }
const b = { start: 1, remove: 0, insert: "B" }

async function answer(wire: ReturnType<typeof link>, method: string, value: unknown) {
  expect(wire.calls[0]?.method).toBe(method)
  await respond(wire, value)
  await Bun.sleep(0)
}

test("outcome fences a lost A without peer activity and prevents delayed admission", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const start = await d.open(ada)
  const wire = link()
  const client = followSummary(ada, wire)
  await respond(wire, start)
  expect(client.update(a)).toBe(true)
  const [lost] = wire.calls.splice(0, 1)
  expect(client.update(a)).toBe(false)
  expect(wire.tick()).toBe(5_000)
  await answer(wire, "catchUp", await d.since(ada, start.cursor))
  expect(client.writable()).toBeUndefined()
  expect(wire.tick()).toBe(10_000)
  const fence = await d.call("resolve", wire.calls[0].input)
  expect(fence).toMatchObject({ status: "record", proof: { kind: "fence", seq: 0 } })
  await answer(wire, "resolve", fence)
  expect(client.writable()).toBeUndefined()
  await answer(wire, "catchUp", await d.since(ada, start.cursor))
  expect(client.outcome()).toBe("fence")
  expect(client.state()?.summary?.text).toBe("")
  expect(client.update(a)).toBe(true)
  expect(wire.calls[0].input).toMatchObject({ seq: 1 })
  lost.reply.resolve(await d.call("update", lost.input))
  await Bun.sleep(0)
  expect(client.outcome()).toBe("pending")
  expect(client.writable()).toBeUndefined()
  expect((await d.snapshot(ada)).cursor).toMatchObject({ offset: start.cursor.offset + 1, count: 0 })
  expect(wire.trace.filter((method) => method === "update")).toHaveLength(2)
  client.dispose()
})

test("outcome commits AB once across corrupt null, numeric and late replies (seed 73681)", () =>
  new hegel.Hegel(async (tc) => {
    const reply = tc.draw(gs.sampledFrom(["null", "numeric", "expired", "conflict", "malformed"]), "reply")
    const first = tc.draw(gs.sampledFrom(["reply", "replay"]), "first")
    const follow = tc.draw(gs.booleans(), "desktop") ? desktopFollow : followSummary
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const start = await d.open(ada)
    const wire = link()
    const client = follow(ada, wire)
    await respond(wire, start)
    expect(client.update(a)).toBe(true)
    const [sent] = wire.calls.splice(0, 1)
    expect(sent.input).toMatchObject({ version: "", expectedVersion: "", seq: 0, diff: [a] })
    expect(client.update(b)).toBe(false)
    const ack = (await d.call("update", sent.input)) as SummaryAck
    const corrupt = {
      null: { ...ack, kind: "condition", committedVersion: null, result: { committedVersion: null }, text: "wrong" },
      numeric: { ...ack, text: "wrong" },
      expired: { type: "request_expired" },
      conflict: { type: "request_id_conflict" },
      malformed: null,
    }[reply]
    if (reply === "null" || reply === "numeric") expect(decodeSummary("update", d.room, corrupt)).toBeDefined()
    const saved = await d.since(ada, start.cursor)
    if (first === "reply") {
      sent.reply.resolve(corrupt)
      await Bun.sleep(0)
      expect(client.writable()).toBeUndefined()
      expect(client.update(b)).toBe(false)
      expect(client.state()?.summary?.text).toBe("")
      await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
      expect(client.update(b)).toBe(false)
    } else client.rebase()
    await answer(wire, "catchUp", saved)
    expect(client.outcome()).toBe("edit")
    expect(client.state()?.summary?.text).toBe("A")
    expect(client.update(b)).toBe(true)
    if (first === "replay") {
      sent.reply.resolve(corrupt)
      await Bun.sleep(0)
      expect(client.outcome()).toBe("pending")
    }
    const version = saved.cursor.version
    expect(wire.calls[0].input).toMatchObject({ seq: 1, version, expectedVersion: version, diff: [b] })
    await answer(wire, "update", await d.call("update", wire.calls[0].input))
    await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
    await answer(wire, "catchUp", await d.since(ada, saved.cursor))
    expect(client.state()?.summary?.text).toBe("AB")
    expect(client.writable()?.count).toBe(2)
    const log = await d.since(ada, start.cursor)
    if (log.kind !== "replay") throw new Error(log.reason)
    expect(log.records.map((r) => [r.kind, r.seq])).toEqual([
      ["edit", 0],
      ["edit", 1],
    ])
    expect(wire.trace.filter((method) => method === "update")).toHaveLength(2)
    client.dispose()
  })
    .settings({ seed: 73681 })
    .run())

test("outcome keeps both histories of expired XA blocked after a barrier and a reconnect", async () => {
  for (const own of [true, false]) {
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const bo = await d.enter("Bo")
    const start = await d.open(ada)
    const wire = link()
    const client = followSummary(ada, wire)
    await respond(wire, start)
    expect(client.update(a)).toBe(true)
    const sent = wire.calls[0].input
    if (own) await d.call("update", sent)
    const base = await d.snapshot(bo)
    await d.call("update", d.edit(bo, base.cursor, 0, "X"))
    if (!own) {
      await d.call("update", d.edit(bo, (await d.snapshot(bo)).cursor, 1, "A", 2))
      expect(await d.call("update", sent)).toMatchObject({ kind: "condition" })
    }
    const xa = await d.snapshot(bo)
    for (let seq = 3; seq < 259; seq++) await d.call("update", d.edit(bo, xa.cursor, 0, "", seq))
    const expired = await d.call("update", sent)
    expect(expired).toMatchObject({ type: "request_expired" })
    await answer(wire, "update", expired)
    const unknown = await d.call("resolve", wire.calls[0].input)
    expect(unknown).toMatchObject({ status: "unknown", admission: "impossible" })
    await answer(wire, "resolve", unknown)
    const fallback = await d.since(ada, start.cursor)
    expect(fallback).toMatchObject({ kind: "snapshot", reason: "expired", summary: { text: "XA" } })
    await answer(wire, "catchUp", fallback)
    expect(client.gap()).toBe(true)
    expect(client.update(a)).toBe(false)
    wire.reconnect()
    await answer(wire, "snapshot", await d.snapshot(ada))
    expect(client.outcome()).toBe("pending")
    expect(client.state()?.cursor).toEqual(start.cursor)
    expect(client.writable()).toBeUndefined()
    expect(client.update(b)).toBe(false)
    expect(wire.trace.filter((method) => method === "update")).toHaveLength(1)
    client.dispose()
  }
})

test("outcome proves historical A but cannot rebase B across missing ranges", async () => {
  using d = await commitRoom()
  const { ada, bo, draftID } = d
  const start = await d.open(ada)
  if (typeof start === "string" || !("read" in start)) throw new Error("Missing open")
  const wire = link()
  const client = followSummary(ada, wire)
  await respond(wire, start.read)
  expect(client.update(a)).toBe(true)
  const request = { ...d.edit(ada, "", 0, "A", 0), expectedVersion: "" }
  const result = await d.commit(request)
  if (typeof result === "string" || !result.record) throw new Error("Missing A")
  let version = result.record.version
  for (let i = 0; i < 256; i++) {
    const edit = await d.commit({
      ...bo,
      draftID,
      protocol: "v1",
      method: "update",
      version,
      diff: { start: 0, remove: 0, insert: i === 0 ? "X" : "" },
    })
    if (typeof edit === "string" || !edit.record) throw new Error("Missing peer edit")
    version = edit.record.version
  }
  await answer(wire, "update", null)
  const historical = await d.other.drafts.resolve(ada, request)
  expect(historical).toMatchObject({ status: "historical", proof: { kind: "edit", version: result.record.version } })
  await answer(wire, "resolve", historical)
  expect(client.outcome()).toBe("edit")
  expect(client.update(b)).toBe(false)
  const head = await d.open(ada)
  if (typeof head === "string" || !("read" in head)) throw new Error("Missing head")
  const { nextSeq, ...read } = head.read
  expect(read.summary?.text).toBe("XA")
  expect(read.floor.offset).toBeGreaterThan(start.read.cursor.offset)
  const expired = { ...read, kind: "snapshot", reason: "expired" }
  expect(decodeSummary("catchUp", d.room, expired)).toBeDefined()
  await answer(wire, "catchUp", expired)
  expect(client.gap()).toBe(true)
  expect(client.outcome()).toBe("edit")
  expect(client.state()?.cursor).toEqual(start.read.cursor)
  expect(client.writable()).toBeUndefined()
  expect(client.update(b)).toBe(false)
  expect(wire.trace.filter((method) => method === "update")).toHaveLength(1)
  client.dispose()
})

test("outcome requires complete exclusion through the barrier before releasing a skipped key", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const start = await d.open(ada)
  const wire = link()
  const client = followSummary(ada, wire)
  await respond(wire, start)
  expect(client.update(a)).toBe(true)
  const early = await d.since(ada, start.cursor)
  await d.call("update", d.edit(ada, start.cursor, 0, "", 1))
  await answer(wire, "update", { type: "request_expired" })
  const barrier = await d.call("resolve", wire.calls[0].input)
  expect(barrier).toMatchObject({ status: "unknown", admission: "impossible" })
  await answer(wire, "resolve", barrier)
  await answer(wire, "catchUp", early)
  expect(client.update(a)).toBe(false)
  if (!wire.calls.length) client.rebase()
  await answer(wire, "catchUp", await d.since(ada, start.cursor))
  expect(client.outcome()).toBe("excluded")
  expect(client.writable()).toEqual((await d.snapshot(ada)).cursor)
  expect(client.update(a)).toBe(true)
  expect(Reflect.get(wire.calls[0].input, "seq")).toBe(2)
  client.dispose()
})

test("outcome retries resolve after a lost fence reply and stops on loss of membership", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const wire = link()
  const client = followSummary(ada, wire)
  await respond(wire, await d.open(ada))
  expect(client.update(a)).toBe(true)
  wire.calls.shift()?.reply.reject(new Error("503"))
  await Bun.sleep(0)
  const fence = await d.call("resolve", wire.calls[0].input)
  expect(fence).toMatchObject({ status: "record", proof: { kind: "fence" } })
  await answer(wire, "resolve", null)
  expect(client.update(a)).toBe(false)
  const retry = [...wire.timers].find(([, delay]) => delay === 250)
  if (!retry) throw new Error("Missing retry")
  retry[0]()
  expect(wire.calls[0].method).toBe("resolve")
  expect(await d.call("resolve", wire.calls[0].input)).toEqual(fence)
  await d.leave(ada)
  await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
  expect(wire.timers.size).toBe(0)
  expect(wire.trace.filter((method) => method === "update")).toHaveLength(1)
  expect(client.update(a)).toBe(false)
})

test("outcome refuses a different fingerprint at the same key and waits for matching replay", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const start = await d.open(ada)
  const wire = link()
  const client = followSummary(ada, wire)
  await respond(wire, start)
  expect(client.update(a)).toBe(true)
  await answer(wire, "update", await d.call("update", wire.calls[0].input))
  await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
  const saved = await d.since(ada, start.cursor)
  if (saved.kind !== "replay") throw new Error(saved.reason)
  const [own] = saved.records
  const different = { ...saved, records: [{ ...own, fingerprint: "different" }] }
  expect(decodeSummary("catchUp", d.room, different)).toBeDefined()
  await answer(wire, "catchUp", different)
  expect(client.update(a)).toBe(false)
  expect(client.state()?.cursor).toEqual(start.cursor)
  wire.tick()
  await answer(wire, "catchUp", saved)
  expect(client.writable()).toEqual(saved.cursor)
  client.dispose()
})

test("outcome waits for the seat sequence on a reconnect before the first open returns", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const start = await d.open(ada)
  const wire = link()
  const client = followSummary(ada, wire)
  const [late] = wire.calls.splice(0, 1)
  await d.call("update", d.edit(ada, start.cursor, 0, "A", 4))
  wire.reconnect()
  await answer(wire, "open", await d.open(ada))
  late.reply.resolve(start)
  await Bun.sleep(0)
  expect(client.update(b)).toBe(true)
  expect(Reflect.get(wire.calls[0].input, "seq")).toBe(5)
  client.dispose()
})

test("residual keeps Y replacing P whether refusal or peer replay arrives first (seed 84123)", () =>
  new hegel.Hegel(async (tc) => {
    const prefix = tc.draw(gs.sampledFrom(["X", "🐾", "XX"]), "peer")
    const pending = tc.draw(gs.sampledFrom(["P", "🦊"]), "pending")
    const follow = tc.draw(gs.booleans(), "desktop") ? desktopFollow : followSummary
    for (const refusalFirst of [true, false]) {
      await using d = await replayRoom()
      const ada = await d.enter("Ada")
      const bo = await d.enter("Bo")
      const empty = await d.open(bo)
      await d.call("update", d.edit(bo, empty.cursor, 0, "dog"))
      const start = await d.open(ada)
      const wire = link()
      const client = follow(ada, wire)
      await respond(wire, start)
      expect(client.update({ start: 0, remove: 3, insert: pending })).toBe(true)
      const [sent] = wire.calls.splice(0, 1)
      const replace = { start: 0, remove: pending.length, insert: "Y" }
      expect(client.type(replace)).toBe(true)
      replace.insert = "changed"
      expect(client.text()).toBe("Y")
      await d.call("update", d.edit(bo, start.cursor, 0, prefix, 2))
      const refusal = await d.call("update", sent.input)
      expect(refusal).toMatchObject({ kind: "condition" })
      async function reply() {
        sent.reply.resolve(refusal)
        await Bun.sleep(0)
      }
      if (refusalFirst) {
        await reply()
        await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
        expect(client.update()).toBe(false)
      } else client.rebase()
      const replay = await d.since(ada, start.cursor)
      await answer(wire, "catchUp", replay)
      expect(client.text()).toBe(`${prefix}Y`)
      expect(client.state()?.summary?.text).toBe(`${prefix}dog`)
      expect(wire.calls).toHaveLength(0)
      expect(client.update()).toBe(true)
      if (!refusalFirst) await reply()
      expect(client.update()).toBe(false)
      expect(wire.calls).toHaveLength(1)
      expect(wire.calls[0].input).toMatchObject({
        seq: 1,
        version: replay.cursor.version,
        expectedVersion: replay.cursor.version,
        diff: [{ start: prefix.length, remove: 3, insert: "Y" }],
      })
      await answer(wire, "update", await d.call("update", wire.calls[0].input))
      await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
      await answer(wire, "catchUp", await d.since(ada, replay.cursor))
      expect(client.state()?.summary?.text).toBe(`${prefix}Y`)
      expect(client.text()).toBe(`${prefix}Y`)
      expect(client.update()).toBe(false)
      client.dispose()
    }
  })
    .settings({ seed: 84123 })
    .run())

test("residual retires a no-op at zero and advances once for equal-text replacement", async () => {
  for (const follow of [followSummary, desktopFollow]) {
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const start = await d.open(ada)
    const wire = link()
    const client = follow(ada, wire)
    await respond(wire, start)
    async function commit() {
      const before = client.state()
      if (!before) throw new Error("Missing base")
      await answer(wire, "update", await d.call("update", wire.calls[0].input))
      await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
      expect(client.writable()).toBeUndefined()
      await answer(wire, "catchUp", await d.since(ada, before.cursor))
      return client.writable()
    }
    expect(client.update({ ...a, insert: "" })).toBe(true)
    expect(client.type(a)).toBe(true)
    expect(await commit()).toEqual({ ...start.cursor, offset: start.cursor.offset + 1 })
    expect(client.outcome()).toBe("noop")
    expect(client.text()).toBe("A")
    expect(client.update()).toBe(true)
    const first = await commit()
    expect(first?.count).toBe(1)
    expect(client.type({ ...a, remove: 1 })).toBe(true)
    expect(client.update()).toBe(true)
    expect(client.type(b)).toBe(true)
    const second = await commit()
    expect(second).toMatchObject({ count: 2, order: start.cursor.order + 2, offset: start.cursor.offset + 3 })
    expect(second?.version).not.toBe(first?.version)
    expect(client.state()?.summary?.text).toBe("A")
    expect(client.text()).toBe("AB")
    expect(client.update()).toBe(true)
    expect(wire.calls[0].input).toMatchObject({ seq: 3, diff: [b] })
    expect((await commit())?.count).toBe(3)
    expect(client.state()?.summary?.text).toBe("AB")
    expect(client.update()).toBe(false)
    client.dispose()
  }
})

test("residual preserves both peer insertions and drops a deletion already made by a peer", async () => {
  for (const erased of [true, false]) {
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const bo = await d.enter("Bo")
    const empty = await d.open(bo)
    await d.call("update", d.edit(bo, empty.cursor, 0, "dog"))
    const start = await d.open(ada)
    const wire = link()
    const client = followSummary(ada, wire)
    await respond(wire, start)
    const erase = { start: 0, remove: 3, insert: "" }
    expect(client.update(erase)).toBe(true)
    const [lost] = wire.calls.splice(0, 1)
    lost.reply.reject(new Error("503"))
    await Bun.sleep(0)
    await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
    const fence = await d.since(ada, start.cursor)
    await answer(wire, "catchUp", fence)
    expect(client.outcome()).toBe("fence")
    expect(client.text()).toBe("")
    const diff = erased
      ? [erase]
      : [
          { ...a, insert: "X" },
          { ...b, start: 3, insert: "Y" },
        ]
    await d.call("update", { ...d.edit(bo, fence.cursor, 0, "", 2), diff })
    wire.reconnect()
    await answer(wire, "snapshot", await d.snapshot(ada))
    expect(client.update()).toBe(false)
    await answer(wire, "catchUp", await d.since(ada, fence.cursor))
    expect(client.text()).toBe(erased ? "" : "XY")
    expect(client.update()).toBe(!erased)
    if (!erased) {
      expect(wire.calls[0].input).toMatchObject({ seq: 1, diff: [{ ...erase, start: 1 }] })
      await d.call("update", wire.calls[0].input)
      expect((await d.snapshot(ada)).summary?.text).toBe("XY")
    }
    client.dispose()
  }
})

test("residual splits reviewed typing at the code point limit and shifts the rest by UTF-16 units", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const empty = await d.open(bo)
  await d.call("update", d.edit(bo, empty.cursor, 0, "dog"))
  const start = await d.open(ada)
  const wire = link()
  const client = followSummary(ada, wire)
  await respond(wire, start)
  const chunk = "🐾".repeat(65_536)
  expect(client.type({ start: 0, remove: 1, insert: chunk })).toBe(true)
  expect(client.type({ start: 1, remove: 0, insert: "bad" })).toBe(false)
  expect(client.type({ start: chunk.length, remove: 0, insert: chunk })).toBe(true)
  expect(client.type({ start: 2 * chunk.length + 1, remove: 1, insert: "Y" })).toBe(true)
  const expected = `${chunk}${chunk}oY`
  for (const [seq, edit] of [
    { start: 0, remove: 1, insert: chunk },
    { start: chunk.length, remove: 0, insert: chunk },
    { start: 2 * chunk.length + 1, remove: 1, insert: "Y" },
  ].entries()) {
    const before = client.state()
    if (!before) throw new Error("Missing base")
    expect(client.text()).toBe(expected)
    expect(client.update()).toBe(true)
    expect(wire.calls[0].input).toMatchObject({ seq, diff: [edit] })
    await answer(wire, "update", await d.call("update", wire.calls[0].input))
    await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
    await answer(wire, "catchUp", await d.since(ada, before.cursor))
  }
  expect(client.update()).toBe(false)
  expect(client.state()?.summary?.text).toBe(expected)
  client.dispose()
})

test("residual keeps a peer space between adjacent replacements after refusal", async () => {
  for (const follow of [followSummary, desktopFollow]) {
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const bo = await d.enter("Bo")
    await d.call("update", d.edit(bo, (await d.open(bo)).cursor, 0, "ab"))
    const start = await d.open(ada)
    const wire = link()
    const client = follow(ada, wire)
    await respond(wire, start)
    expect(client.type({ ...a, remove: 1 })).toBe(true)
    expect(client.type({ ...b, remove: 1 })).toBe(true)
    expect(client.update()).toBe(true)
    await d.call("update", d.edit(bo, start.cursor, 1, " ", 2))
    await answer(wire, "update", await d.call("update", wire.calls[0].input))
    await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
    await answer(wire, "catchUp", await d.since(ada, start.cursor))
    expect(client.text()).toBe("A B")
    expect(client.update()).toBe(true)
    await d.call("update", wire.calls[0].input)
    expect((await d.snapshot(ada)).summary?.text).toBe("A B")
    client.dispose()
  }
})

test("residual accepts a long run of individual keystrokes before review", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const wire = link()
  const client = followSummary(ada, wire)
  await respond(wire, await d.open(ada))
  for (let start = 0; start < 10_000; start++) {
    expect(client.type({ ...a, start })).toBe(true)
    expect(client.text()?.length).toBe(start + 1)
  }
  expect(wire.calls).toHaveLength(0)
  expect(client.update()).toBe(true)
  expect(wire.calls[0].input).toMatchObject({ diff: [{ ...a, insert: "A".repeat(10_000) }] })
  client.dispose()
})

for (const scenario of ["cancelled typing", "peer deletion", "unsaved typing"]) {
  test(`residual rollover after ${scenario}`, async () => {
    await using d = await replayRoom()
    const ada = await d.enter("Ada")
    const bo = await d.enter("Bo")
    const empty = await d.open(bo)
    if (scenario === "peer deletion") await d.call("update", d.edit(bo, empty.cursor, 0, "dog"))
    const start = await d.open(ada)
    const wire = link()
    const client = followSummary(ada, wire)
    await answer(wire, "open", start)
    if (scenario === "peer deletion") {
      const erase = { start: 0, remove: 3, insert: "" }
      expect(client.update(erase)).toBe(true)
      wire.calls.shift()?.reply.reject(new Error("503"))
      await Bun.sleep(0)
      await answer(wire, "resolve", await d.call("resolve", wire.calls[0].input))
      const fence = await d.since(ada, start.cursor)
      await answer(wire, "catchUp", fence)
      expect(client.outcome()).toBe("fence")
      await d.call("update", { ...d.edit(bo, fence.cursor, 0, "", 2), diff: [erase] })
      client.rebase()
      await answer(wire, "catchUp", await d.since(ada, fence.cursor))
      expect(client.update()).toBe(false)
    } else {
      expect(client.type(a)).toBe(true)
      if (scenario === "cancelled typing") expect(client.type({ start: 0, remove: 1, insert: "" })).toBe(true)
    }

    const before = await d.snapshot(ada)
    await d.call("update", d.edit(bo, before.cursor, 0, "B", 3))
    const replay = await d.since(ada, before.cursor)
    if (replay.kind !== "replay") throw new Error("Missing peer edit")
    const [edit] = replay.records
    const { order, offset, version, draftID } = edit
    const { fingerprint, request } = bindSummary(bo, async () => undefined).dispatch(replay.cursor, 4)
    const freeze = {
      ...edit,
      kind: "freeze",
      method: "send",
      offset: offset + 1,
      previousVersion: version,
      base: null,
      ranges: [],
      delta: null,
      sendID: `msg_${draftID}`,
      seq: 4,
      requestID: request.requestID,
      fingerprint,
    }
    const attempt = { ...freeze, kind: "attempt", offset: offset + 2, result: null }
    const close = { ...attempt, kind: "close", offset: offset + 3, result: "delivered", freeze }
    const cursor = { ...empty.cursor, order, offset: offset + 4, draftID: "draft-2" }
    const opened = await d.since(bo, bo.cursor)
    if (opened.kind !== "replay") throw new Error("Missing draft creation")
    const create = {
      ...opened.records[0],
      order,
      offset: cursor.offset,
      draftID: cursor.draftID,
      previousDraftID: draftID,
      previousVersion: version,
    }
    client.rebase()
    await answer(wire, "catchUp", {
      ...replay,
      cursor,
      summary: { ...empty.summary, draftID: cursor.draftID },
      records: [edit, freeze, attempt, close, create],
    })
    const blocked = scenario === "unsaved typing"
    expect(client.gap()).toBe(blocked)
    expect(client.state()?.cursor).toEqual(blocked ? before.cursor : cursor)
    expect(client.writable()).toEqual(blocked ? undefined : cursor)
    expect(client.text()).toBe(blocked ? "A" : "")
    client.dispose()
  })
}
