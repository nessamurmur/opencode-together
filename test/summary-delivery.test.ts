import { expect, test } from "bun:test"
import type { Summary, SummaryCatchUp, SummaryEvent } from "../src/rpc.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"

async function session() {
  const prompts: string[] = []
  const server = await startRoom(0, async ({ text }) => void prompts.push(text))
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
    prompts,
    send: () => server.call("send", seat),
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

async function loseAcknowledgement(d: Awaited<ReturnType<typeof session>>, target: "rollover" | "send" | "receipt") {
  const { room } = d
  const { lifetime, order } = await d.since("")
  const start = d.events.length
  const { set } = d.storage
  d.storage.set = async (key, value) => {
    await set(key, value)
    if (key.startsWith(target === "receipt" ? "sent/" : "summary/")) {
      d.storage.set = set
      throw new Error("lost acknowledgement")
    }
  }
  await expect(target === "rollover" ? d.call("open", d.ada) : d.send()).rejects.toThrow("lost acknowledgement")
  const bo = await d.join(room, "Bo")
  const delivered = d.events.slice(start)
  await d.leave(bo)
  expect(delivered).toEqual([
    { name: "summary", data: { room, lifetime, order: order + 1, summary: bo.summary } },
    { name: "presence", data: { room, lifetime, order: order + 2, members: bo.members } },
  ])
  expect(d.prompts).toHaveLength(1)
  return bo.summary
}

test("a lost rollover acknowledgement publishes the next draft once before the next join", async () => {
  await using d = await session()
  await d.update()
  await d.send()
  const next = await loseAcknowledgement(d, "rollover")
  expect(next?.draftID).not.toBe(d.initial.draftID)
  expect(next).toMatchObject({ text: "", editors: [{ name: "Ada" }] })
})

test("a rejected Send leaves the retained operations, lifetime and order intact", async () => {
  await using d = await session()
  await d.update()
  const before = await d.since("")
  expect(before).toMatchObject({ ops: [{ seq: 1 }] })
  d.storage.set = async () => {
    throw new Error("save rejected")
  }
  await expect(d.send()).rejects.toThrow("save rejected")
  expect(await d.since("")).toEqual(before)
  expect(d.prompts).toHaveLength(0)
})

test("a lost Send or receipt acknowledgement publishes the sent draft once before the next join", async () => {
  for (const target of ["receipt", "send"] as const) {
    await using d = await session()
    await d.update()
    const sent = await loseAcknowledgement(d, target)
    expect(sent).toMatchObject({ draftID: d.initial.draftID, text: "A", sentBy: { name: "Ada" }, editors: [] })
  }
})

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
