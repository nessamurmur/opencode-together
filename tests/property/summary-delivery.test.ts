import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { expire, type Presence } from "../../src/presence.ts"
import type { PresenceEvent, Summary, SummaryCatchUp, SummaryEvent } from "../../src/rpc.ts"
import { freshRoom, startRoom } from "./support/room.ts"

const step = gs.record({
  seats: gs.sampledFrom(["stay", "leave", "expire", "sweep", "reuse", "one leaves"]),
  save: gs.sampledFrom(["saved", "lost", "lost and unreadable", "failed"]),
  stream: gs.sampledFrom(["buffer", "close", "gap", "live", "reload"]),
  snapshot: gs.booleans(),
  insert: gs.sampledFrom(["A", "日", "🦊"]),
})

type Event = SummaryEvent | PresenceEvent
type Server = Awaited<ReturnType<typeof startRoom>>

function read(base: Pick<Summary, "text">, reply: SummaryCatchUp) {
  const draft = "summary" in reply ? reply.summary : reply
  const text = "summary" in reply ? reply.summary.text : reply.ops.reduce((s, op) => s + op.ranges[0].insert, base.text)
  return { text, version: draft.version, editors: draft.editors, members: reply.members }
}

type Delivery = { failure?: string; accepted: string[] }

async function run(server: Server, tc: hegel.TestCase, delivery: Delivery) {
  const steps = tc.draw(gs.arrays(step, { minSize: 1, maxSize: 5 }), "steps")
  const room = freshRoom()
  const presence: Presence = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1"))
  const enter = (name: string) => server.join(room, name)
  let reader = await enter("Ada")
  const base = (await server.call("open", reader)) as Summary
  const { draftID } = base
  const since = (version: string) => server.call("catchUp", { ...reader, draftID, version }) as Promise<SummaryCatchUp>
  const changes = (from: number) => server.events.slice(from).map(({ data }) => data as Event)
  function reload() {
    const cache = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1"))
    Object.setPrototypeOf(cache.live.get(presence.get(room)).doc, null)
  }
  let text = ""
  let retainedFrom = ""
  for (const { seats, save, stream, snapshot, insert } of steps) {
    const emptied = ["leave", "expire", "sweep"].includes(seats)
    const writer = await enter("Writer")
    const current = (await server.call("open", writer)) as Summary
    const before = await since("")
    const { set, scan } = server.storage
    const saving = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    server.storage.set = async (key, value) => {
      if (save !== "failed") await set(key, value)
      saving.resolve()
      await resume.promise
      if (!emptied && save === "lost and unreadable") {
        server.storage.scan = async (options) => {
          if (!options.prefix.startsWith("summary/")) return scan(options)
          server.storage.scan = scan
          throw new Error("read failed")
        }
      }
      if (save !== "saved") throw new Error(save)
    }
    const start = server.events.length
    const edit = {
      ...writer,
      draftID,
      seq: 1,
      version: current.version,
      diff: { start: text.length, remove: 0, insert },
    }
    const write = server.call("update", edit)
    await saving.promise
    const leaves = []
    if (seats === "expire" || seats === "sweep") {
      server.clock.now += 15_000
      if (seats === "sweep") expire(presence, server.clock.now)
    } else if (seats === "leave" || seats === "one leaves") {
      leaves.push(server.leave(writer))
      if (emptied) leaves.push(server.leave(reader))
    }
    const newcomer = emptied && enter("Cy")
    resume.resolve()
    if (save === "saved") await write
    else await expect(write).rejects.toThrow(save)
    server.storage.set = set
    server.storage.scan = scan
    await Promise.all(leaves)
    if (newcomer) reader = await newcomer
    if (save !== "failed") text += insert
    if (!emptied && seats !== "one leaves" && save.startsWith("lost"))
      expect(await server.call("update", edit)).toMatchObject({ replayed: true, text })
    const live = changes(start).filter((event) => "op" in event)
    expect(live).toHaveLength(emptied || save === "failed" ? 0 : 1)
    for (const event of live) {
      expect(event.lifetime).toBe(before.lifetime)
      if ("summary" in event && seats === "one leaves")
        expect(event.summary.editors).not.toContainEqual(writer.members.at(-1))
    }
    await server.leave(writer)
    if (seats === "reuse") reload()
    const checkpoint = await since("")
    const reset = emptied || seats === "reuse"
    expect(checkpoint.lifetime !== before.lifetime).toBe(reset)
    if (reset) expect(checkpoint).toMatchObject({ summary: { text } })

    const from = server.events.length
    const bo = await enter("Bo")
    await server.call("open", bo)
    const joined = changes(from)
    await server.leave(bo)
    const reply = await since(snapshot ? "unknown" : "")
    expect(read(base, reply)).toEqual({
      text,
      version: "summary" in checkpoint ? checkpoint.summary.version : checkpoint.version,
      members: checkpoint.members,
      editors: "summary" in checkpoint ? checkpoint.summary.editors : checkpoint.editors,
    })
    expect(joined.every((event) => event.lifetime === reply.lifetime && event.order < reply.order)).toBe(true)

    if (stream === "reload") reload()
    retainedFrom = "summary" in reply ? reply.summary.version : reply.version
    const after = server.events.length
    for (const insert of ["!", "?"]) {
      const version = (await server.snapshot(room)).summary?.version
      await server.call("update", { ...reader, draftID, version, diff: { start: text.length, remove: 0, insert } })
      text += insert
    }
    const tail = changes(after)
    expect(tail).toHaveLength(2)
    let epoch = Symbol()
    const buffered = (stream === "buffer" ? [...joined, ...tail] : stream === "gap" ? tail.slice(1) : tail).map(
      (event) => ({ ...event, epoch }),
    )
    let visible = read(base, reply)
    let { lifetime, order } = reply
    if (stream === "close" || stream === "gap" || stream === "reload") {
      epoch = Symbol()
      const retry = await since(visible.version)
      expect(retry.lifetime !== reply.lifetime).toBe(stream === "reload")
      if (stream === "gap") expect(buffered[0].order).toBeGreaterThan(order + 1)
      visible = read(visible, retry)
      lifetime = retry.lifetime
      order = retry.order
    }
    for (const event of buffered) {
      if (event.epoch !== epoch || event.lifetime !== lifetime || event.order <= order) continue
      expect(event.order).toBe(++order)
      if ("summary" in event) {
        expect(event.op?.previousVersion).toBe(visible.version)
        visible = { ...event.summary, members: visible.members }
      }
    }
    const settled = await server.snapshot(room)
    expect(settled).toMatchObject({ lifetime, order })
    const { summary, members } = settled
    expect(summary?.text).toBe(text)
    expect(visible).toMatchObject({ text, version: summary?.version, members, editors: summary?.editors })
  }

  const finish = tc.draw(
    gs.sampledFrom([
      "reject Send",
      "lose Send",
      "lose receipt",
      "lose rollover",
      "save rollover",
      "prompt storage",
      "prompt delivery",
    ]),
    "finish",
  )
  const rollover = finish.endsWith("rollover")
  const rejected = finish === "reject Send"
  const promptFailure = finish.startsWith("prompt")
  const retire = !rejected && !promptFailure && tc.draw(gs.booleans(), "retire")
  const send = () => server.call("send", { ...reader, draftID })
  if (promptFailure) await server.call("open", reader)
  if (rollover) await send()
  const before = await since(retainedFrom)
  if (!rollover) expect(before).toMatchObject({ ops: [{}, {}] })
  const start = server.events.length
  if (promptFailure) delivery.failure = finish
  const { set } = server.storage
  const saving = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  server.storage.set = async (key, value) => {
    if (key === "prompt") throw new Error(finish)
    if (!rejected) await set(key, value)
    if (!key.startsWith(finish === "lose receipt" ? "sent/" : "summary/")) return
    if (!promptFailure) server.storage.set = set
    saving.resolve()
    await resume.promise
    if (finish !== "save rollover" && !promptFailure) throw new Error(finish)
  }
  const writing = rollover ? server.call("open", reader) : send()
  await saving.promise
  const leaving = retire && server.leave(reader)
  const replacing = retire && enter("New reader")
  resume.resolve()
  if (finish === "save rollover") await writing
  else await expect(writing).rejects.toThrow(finish)
  await leaving
  if (replacing) reader = await replacing
  else if (rejected) expect(await since(retainedFrom)).toEqual(before)

  if (promptFailure) {
    await expect(since(retainedFrom)).rejects.toThrow(finish)
    await expect(server.snapshot(room)).rejects.toThrow(finish)
    expect(delivery.accepted).toEqual([])
    expect(changes(start)).toEqual([])
    const last = changes(0).findLast((event) => "summary" in event)?.summary
    expect(last?.sentBy).toBeUndefined()
    expect(last).toMatchObject({ draftID, text, editors: before.members })
    server.storage.set = set
    delete delivery.failure
    const recovered = await since(retainedFrom)
    expect(recovered).toMatchObject({ summary: { draftID, text, sentBy: before.members[0] } })
  }

  const bo = await enter("Bo")
  expect(delivery.accepted).toEqual(rejected ? [] : [`Room summary from ${before.members[0].name}\n${text}`])
  const events = changes(start)
  const summaries = events.filter((e) => "summary" in e)
  const { summary, members, lifetime, order } = bo
  if (!summary) throw new Error("Lost draft")
  expect(lifetime !== before.lifetime).toBe(retire)
  expect(summary.draftID !== draftID).toBe(rollover)
  expect(summary.text).toBe(rollover ? "" : text)
  if (rollover) expect(summary.editors).toEqual(retire ? [] : before.members)
  expect(summary.sentBy?.memberID).toBe(rollover || rejected ? undefined : before.members[0].memberID)
  expect(summaries).toEqual(retire || rejected ? [] : [{ room, lifetime, order: before.order + 1, summary }])
  const late = await since(retainedFrom)
  expect(late).toMatchObject({ members, lifetime, order })
  if (!rejected) expect(late).toMatchObject({ summary })
  await server.leave(bo)
  await server.leave(reader)
}

test("subscribers converge across room lifetimes, storage failures and stream gaps", () => {
  const closed = [{ seats: "stay", save: "saved", stream: "close", snapshot: false, insert: "A" }]
  return new hegel.Hegel(async (tc) => {
    const delivery: Delivery = { accepted: [] }
    const server = await startRoom(0, async ({ text }) => {
      if (delivery.failure === "prompt storage") await server.storage.set("prompt", text)
      if (delivery.failure === "prompt delivery") throw new Error(delivery.failure)
      delivery.accepted.push(text)
    })
    try {
      await run(server, tc, delivery)
    } finally {
      await server.stop()
    }
  })
    .example(closed, "prompt storage")
    .example(closed, "prompt delivery")
    .example(closed, "reject Send")
    .example(closed, "lose Send", false)
    .example(closed, "lose receipt", false)
    .example(closed, "lose rollover", false)
    .example(closed, "save rollover", true)
    .run()
})
