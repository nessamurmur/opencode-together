import { expect, test } from "bun:test"
import { followSummary, retryUnavailable, summaryReplay } from "../src/client.ts"
import { type Joined, type Summary, type SummaryCatchUp, type SummaryEvent, Together } from "../src/rpc.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"
import { botChatServer } from "./bot-chat-server.ts"

async function session() {
  const server = await startRoom(0)
  const room = freshRoom()
  const { memberID, secret } = await server.join(room, "Ada")
  const ada = { room, memberID, secret }
  const initial = (await server.call("open", ada)) as Summary
  const seat = { ...ada, draftID: initial.draftID }
  return {
    ...server,
    room,
    ada,
    initial,
    update: () => server.call("update", { ...seat, version: "", seq: 1, diff: { start: 0, remove: 0, insert: "A" } }),
    since: (version: string) => server.call("catchUp", { ...seat, version }) as Promise<SummaryCatchUp>,
    summaries: () => server.events.filter((e) => e.name === "summary").map((e) => e.data as SummaryEvent),
    async [Symbol.asyncDispose]() {
      await server.leave(ada)
      await server.stop()
    },
  }
}

test("a delayed or lost save acknowledgement never broadcasts an old edit to a newcomer", async () => {
  for (const lost of [false, true]) {
    await using d = await session()
    const bo = await d.join(d.room, "Bo")
    await d.call("open", bo)
    const saved = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const set = d.storage.set
    d.storage.set = async (key, value) => {
      await set(key, value)
      saved.resolve()
      await release.promise
      if (lost) throw new Error("lost acknowledgement")
    }
    const pending = d.update()
    await saved.promise
    const leaving = Promise.all([d.leave(d.ada), d.leave(bo)])
    const entering = d.join(d.room, "Cy")
    const roster = d.events.at(-1)?.data
    const start = d.summaries().length
    release.resolve()
    if (lost) await expect(pending).rejects.toThrow("lost acknowledgement")
    else await pending
    await leaving
    const cy = await entering
    await d.leave(cy)
    expect(roster).toMatchObject({ members: [{ name: "Cy" }] })
    expect(cy.summary).toMatchObject({ text: "A", editors: [] })
    const live = d.summaries().slice(start)
    expect(live.filter((e) => e.op)).toHaveLength(0)
  }
})

test("a lost save acknowledgement and failed recovery read still broadcast one committed edit", async () => {
  await using d = await session()
  const { set, scan } = d.storage
  d.storage.set = async (key, value) => {
    await set(key, value)
    d.storage.set = set
    d.storage.scan = async () => {
      d.storage.scan = scan
      throw new Error("failed recovery read")
    }
    throw new Error("lost acknowledgement")
  }
  await expect(d.update()).rejects.toThrow()
  expect(await d.update()).toMatchObject({ replayed: true, text: "A" })
  expect(d.summaries().flatMap((e) => e.op?.seq ?? [])).toEqual([1])
})

test("a partial same-version buffer cannot restore a departed editor over either catch-up reply", async () => {
  await using d = await session()
  await d.update()
  const bo = await d.join(d.room, "Bo")
  await d.call("open", bo)
  const joined = d.summaries().at(-1)
  if (!joined) throw new Error("Missing join")
  expect(joined.summary.editors.map((m) => m.name)).toEqual(["Ada", "Bo"])
  await d.leave(bo)
  const epoch = Symbol()
  const replies = await Promise.all([d.since(""), d.since("unknown")])
  expect(replies.map((reply) => "ops" in reply)).toEqual([true, false])
  for (const reply of replies) {
    const replay = summaryReplay(d.initial, { ...reply, epoch }, [{ ...joined, epoch }])
    expect(replay?.editors.map((m) => m.name)).toEqual(["Ada"])
  }
})

if (Bun.which("opencode")) {
  test("OpenCode restarts a stream closed during catch-up before reporting success", async () => {
    await using server = botChatServer()
    const { client, peer, project } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const at = { location }
    const writer = client.rpc(Together)
    const reader = peer.rpc(Together)
    const { memberID, secret } = (await retryUnavailable(() => writer.join({ room }, at))) as Joined
    const initial = (await writer.open({ room, memberID, secret }, at)) as Summary
    const seat = { room, memberID, secret, draftID: initial.draftID }
    const append = (before: Summary, insert: string) =>
      writer.update(
        { ...seat, version: before.version, diff: { start: before.text.length, remove: 0, insert } },
        at,
      ) as Promise<Summary>
    const abc = await append(initial, "ABC")
    const stream = new AbortController()
    const stop = new AbortController()
    const written = Promise.withResolvers<void>()
    let subscriptions = 0
    async function* subscribe(signal: AbortSignal) {
      if (++subscriptions === 1) signal = AbortSignal.any([signal, stream.signal])
      else await written.promise
      yield* peer.event.subscribe({ signal })
    }
    const visible: [string, number, number][] = []
    const caughtUp = Promise.withResolvers<void>()
    const following = followSummary(
      room,
      initial,
      subscribe,
      async () => {
        const reply = (await reader.catchUp({ ...seat, version: "" }, at)) as SummaryCatchUp
        if (!stream.signal.aborted) {
          stream.abort()
          await append(await append(abc, "D"), "E")
          written.resolve()
        }
        return reply
      },
      ({ text, members, editors }) => {
        visible.push([text, members.length, editors.length])
        caughtUp.resolve()
        if (text === "ABCDEF") stop.abort()
      },
      stop.signal,
    )
    await caughtUp.promise
    const bo = (await writer.join({ room, name: "Bo" }, at)) as Joined
    const other = { room, memberID: bo.memberID, secret: bo.secret }
    const current = (await writer.open(other, at)) as Summary
    await writer.leave(other, at)
    await append(current, "F")
    await following
    expect(visible).toEqual([
      ["ABCDE", 1, 1],
      ["ABCDE", 2, 1],
      ["ABCDE", 2, 2],
      ["ABCDE", 1, 1],
      ["ABCDE", 1, 1],
      ["ABCDEF", 1, 1],
    ])
    expect(subscriptions).toBe(2)
  }, 30_000)
}

test("a stream close immediately before the reply wins even in the same turn", async () => {
  const base = { draftID: "draft", version: "", text: "", editors: [], update: "" }
  const stale = { members: [], lifetime: "room", order: 0, summary: base }
  const reply = Promise.withResolvers<SummaryCatchUp>()
  const reading = Promise.withResolvers<void>()
  const end = Promise.withResolvers<IteratorResult<{ type: string }>>()
  const stop = new AbortController()
  let attempts = 0
  const seen: number[] = []
  const following = followSummary(
    "room",
    base,
    (signal) => ({
      [Symbol.asyncIterator]() {
        const closed = ++attempts === 1 ? end : Promise.withResolvers<IteratorResult<{ type: string }>>()
        signal.onabort = () => closed.resolve({ done: true, value: undefined })
        const first = [{ done: false as const, value: { type: "server.connected" } }]
        return {
          next() {
            const message = first.pop()
            if (message) return Promise.resolve(message)
            reading.resolve()
            return closed.promise
          },
        }
      },
    }),
    () => (attempts === 1 ? reply.promise : Promise.resolve({ ...stale, order: 1 })),
    (state) => {
      seen.push(state.order)
      stop.abort()
    },
    stop.signal,
  )
  await reading.promise
  end.resolve({ done: true, value: undefined })
  reply.resolve(stale)
  await following
  expect(seen).toEqual([1])
})
