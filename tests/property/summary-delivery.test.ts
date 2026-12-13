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

async function run(server: Server, tc: hegel.TestCase) {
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

    const subscription = Symbol()
    let epoch = subscription
    const from = server.events.length
    const bo = await enter("Bo")
    await server.call("open", bo)
    const joined = changes(from)
    await server.leave(bo)
    if (stream === "reload") reload()
    const pending = since(snapshot ? "unknown" : "")
    const confirmed = read(base, checkpoint)
    let visible = confirmed
    let { lifetime, order } = checkpoint
    function apply(subscription: symbol, reply: SummaryCatchUp, from: Pick<Summary, "text">) {
      if (subscription !== epoch) return
      visible = read(from, reply)
      lifetime = reply.lifetime
      order = reply.order
    }
    if (stream === "close") epoch = Symbol()
    else {
      apply(subscription, await pending, base)
      expect(visible).toEqual(confirmed)
      expect(lifetime !== checkpoint.lifetime).toBe(stream === "reload")
      if (stream !== "reload") expect(joined.every((e) => e.lifetime === lifetime && e.order < order)).toBe(true)
    }

    const after = server.events.length
    for (const insert of ["!", "?"]) {
      const version = (await server.snapshot(room)).summary?.version
      await server.call("update", { ...reader, draftID, version, diff: { start: text.length, remove: 0, insert } })
      text += insert
    }
    const tail = changes(after)
    expect(tail).toHaveLength(2)
    const events =
      stream === "buffer" || stream === "reload" ? [...joined, ...tail] : stream === "gap" ? tail.slice(1) : tail
    const buffered = events.map((event) => ({ ...event, epoch: subscription }))
    if (stream === "gap") {
      expect(buffered[0].order).toBeGreaterThan(order + 1)
      epoch = Symbol()
      apply(epoch, await since(visible.version), visible)
    }
    if (stream === "close") {
      apply(epoch, await since(confirmed.version), confirmed)
      expect(visible.text).toBe(text)
      const late = await pending
      expect(late.lifetime).toBe(lifetime)
      expect(late.order).toBeLessThan(order)
      apply(subscription, late, base)
      expect(visible.text).toBe(text)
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

  await server.leave(reader)
}

test("subscribers converge across room lifetimes, storage failures and stream gaps", () => {
  const example = { seats: "stay", save: "saved", snapshot: false, insert: "A" }
  return new hegel.Hegel(async (tc) => {
    const server = await startRoom(0)
    try {
      await run(server, tc)
    } finally {
      await server.stop()
    }
  })
    .example([{ ...example, stream: "close" }])
    .example([{ ...example, stream: "reload" }])
    .run()
})
