import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { followSummary, summaryReplay } from "../../src/client.ts"
import { expire, type Presence } from "../../src/presence.ts"
import type { PresenceEvent, Summary, SummaryCatchUp, SummaryEvent } from "../../src/rpc.ts"
import { freshRoom, startRoom } from "./support/room.ts"

const step = gs.record({
  seats: gs.sampledFrom(["stay", "leave", "expire", "sweep", "reuse", "one leaves"]),
  save: gs.sampledFrom(["saved", "lost", "lost and unreadable", "failed"]),
  stream: gs.sampledFrom(["buffer", "close", "error", "gap", "live", "reload", "reload live"]),
  snapshot: gs.booleans(),
  insert: gs.sampledFrom(["A", "日", "🦊"]),
})

type Event = SummaryEvent | PresenceEvent
type Visible = NonNullable<ReturnType<typeof summaryReplay>>
type Server = Awaited<ReturnType<typeof startRoom>>

// Hold the first reply while the stream delivers part of the server's event history.
async function subscribe(
  room: string,
  base: Summary,
  stream: string,
  reply: SummaryCatchUp,
  prefix: Event[],
  tail: Event[],
  retry: (version: string) => Promise<SummaryCatchUp>,
) {
  const stop = new AbortController()
  const pending = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const visible: Visible[] = []
  let attempts = 0
  const message = (data: Event) => ({
    type: "members" in data ? "rpc.together.presence" : "rpc.together.summary",
    data,
  })
  async function* events(signal: AbortSignal) {
    attempts++
    yield { type: "server.connected" }
    if (attempts === 1) {
      yield* prefix.map(message)
      if (stream === "close") return
      if (stream === "error") throw new Error("stream lost")
      if (stream.endsWith("live")) {
        pending.resolve()
        await ready.promise
      }
      yield* (stream === "gap" ? tail.slice(1) : tail).map(message)
      pending.resolve()
    } else pending.resolve()
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  }
  await followSummary(
    room,
    base,
    events,
    async (_, confirmed) => {
      if (attempts > 1) return retry(confirmed.version)
      await pending.promise
      return reply
    },
    (state) => {
      visible.push(state)
      ready.resolve()
      if (!stream.endsWith("live") || (state.order === tail.at(-1)?.order && state.lifetime === tail.at(-1)?.lifetime))
        stop.abort()
    },
    stop.signal,
  )
  expect(attempts).toBe(stream === "live" || stream === "buffer" ? 1 : 2)
  expect(visible).toHaveLength(stream === "live" ? 3 : stream === "reload live" ? 2 : 1)
  return visible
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
  const epochs = new Set<symbol>()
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

    const from = server.events.length
    const bo = await enter("Bo")
    await server.call("open", bo)
    const joined = changes(from)
    await server.leave(bo)
    const reply = await since(snapshot ? "unknown" : "")
    const epoch = Symbol()
    const retired = Symbol()
    // Even a valid successor on the wrong subscription must not advance the client.
    const stale = summaryReplay(
      base,
      { ...checkpoint, epoch },
      joined.map((e) => ({ ...e, epoch: retired })),
    )
    expect(stale).toMatchObject({ text, order: checkpoint.order, members: checkpoint.members })
    const partial = summaryReplay(
      base,
      { ...reply, epoch },
      joined.map((e) => ({ ...e, epoch })),
    )
    expect(partial).toMatchObject({
      text,
      members: reply.members,
      editors: "summary" in reply ? reply.summary.editors : reply.editors,
    })

    if (stream.startsWith("reload")) reload()
    const after = server.events.length
    for (const insert of ["!", "?"]) {
      const version = (await server.snapshot(room)).summary?.version
      await server.call("update", { ...reader, draftID, version, diff: { start: text.length, remove: 0, insert } })
      text += insert
    }
    const shown = await subscribe(room, base, stream, reply, joined, changes(after), since)
    const { summary, members } = await server.snapshot(room)
    expect(summary?.text).toBe(text)
    expect(shown.at(-1)).toMatchObject({ text, version: summary?.version, members, editors: summary?.editors })
    const subscriptions = new Set(shown.map((s) => s.epoch))
    expect(subscriptions.size).toBe(stream === "reload live" ? 2 : 1)
    for (const epoch of subscriptions) {
      expect(epochs.has(epoch)).toBe(false)
      epochs.add(epoch)
    }
  }
  await server.leave(reader)
}

test("subscribers converge across room lifetimes, storage failures and stream gaps", () =>
  hegel.testAsync(async (tc) => {
    const server = await startRoom(0)
    try {
      await run(server, tc)
    } finally {
      await server.stop()
    }
  }))
