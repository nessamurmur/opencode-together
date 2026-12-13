import { expect, test } from "bun:test"
import type { Summary, SummaryCatchUp, SummaryEvent } from "../src/rpc.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"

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

test("a lost edit acknowledgement does not block leave, heartbeat or join and the retry replays the original reply", async () => {
  await using d = await session()
  const bo = await d.join(d.room, "Bo")
  const { set, scan } = d.storage
  let reads = 0
  let unavailable = true
  d.storage.scan = async (options) => {
    if (options.prefix.startsWith("summary/")) {
      reads++
      if (unavailable) throw new Error("read failed")
    }
    return scan(options)
  }
  d.storage.set = async (key, value) => {
    await set(key, value)
    throw new Error("lost acknowledgement")
  }
  await expect(d.update()).rejects.toThrow("lost acknowledgement")
  expect(reads).toBe(0)
  for (let i = 0; i < 500; i++) {
    await expect(d.snapshot(d.room)).rejects.toThrow("read failed")
    if (i === 250) {
      expect(await d.leave(bo)).toEqual({})
      expect(await d.beat(d.ada)).toEqual({})
      expect(await d.beat(bo)).toMatchObject({ type: "not_member" })
    }
  }
  expect(reads).toBe(500)
  unavailable = false
  const ack = await d.update()
  unavailable = true
  const cy = await d.join(d.room, "Cy")
  d.storage.scan = scan
  expect(reads).toBe(501)
  expect(cy.summary?.text).toBe("A")
  expect(ack).toEqual({ ...cy.summary, memberID: d.ada.memberID, seq: 1, committedVersion: 1, replayed: true })
  await d.leave(cy)
}, 1_000)

test("both catch-up replies exclude departed editors and advance past their join", async () => {
  await using d = await session()
  await d.update()
  const bo = await d.join(d.room, "Bo")
  await d.call("open", bo)
  const joined = d.summaries().at(-1)
  if (!joined) throw new Error("Missing join")
  expect(joined.summary.editors.map((m) => m.name)).toEqual(["Ada", "Bo"])
  await d.leave(bo)
  const replies = await Promise.all([d.since(""), d.since("unknown")])
  expect(replies.map((reply) => "ops" in reply)).toEqual([true, false])
  for (const reply of replies) {
    expect(reply.lifetime).toBe(joined.lifetime)
    expect(reply.order).toBeGreaterThan(joined.order)
    const editors = "summary" in reply ? reply.summary.editors : reply.editors
    expect(editors.map((m) => m.name)).toEqual(["Ada"])
  }
})

test("a closed subscription's late catch-up reply cannot roll BA at order 5 back to A at order 4", async () => {
  await using d = await session()
  const bo = await d.join(d.room, "Bo")
  const { draftID, version } = (await d.update()) as Summary
  let epoch = 1
  let visible = { order: 0, text: "" }
  function apply(subscription: number, reply: SummaryCatchUp) {
    if (subscription !== epoch) return
    if (!("summary" in reply)) throw new Error("Expected a snapshot")
    visible = { order: reply.order, text: reply.summary.text }
  }

  const pending = d.since("unknown")
  epoch++
  await d.call("update", { ...bo, draftID, version, diff: { start: 0, remove: 0, insert: "B" } })
  apply(2, await d.since("unknown"))
  expect(visible).toEqual({ order: 5, text: "BA" })
  const late = await pending
  expect(late).toMatchObject({ order: 4, summary: { text: "A" } })
  apply(1, late)
  expect(visible).toEqual({ order: 5, text: "BA" })
  await d.leave(bo)
})
