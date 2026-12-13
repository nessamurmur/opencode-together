import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { expire, type Presence } from "../../src/presence.ts"
import type { PresenceEvent, Summary, SummaryCatchUp, SummaryEvent } from "../../src/rpc.ts"
import { freshRoom, startRoom } from "./support/room.ts"

const step = gs.record({
  seats: gs.sampledFrom(["stay", "leave", "expire", "sweep", "reuse", "one leaves"]),
  save: gs.sampledFrom(["saved", "lost", "failed"]),
  insert: gs.sampledFrom(["A", "日", "🦊"]),
})

type Server = Awaited<ReturnType<typeof startRoom>>
const presence: Presence = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1"))

// A reload leaves the cached document with a different module's prototype.
const oldModule = "../../src/shared-text.ts?before-reload"
const oldText: typeof import("../../src/shared-text.ts") = await import(oldModule)

function cachedDocument(room: string) {
  const cache = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1"))
  return cache.live.get(presence.get(room)).doc
}

async function run(server: Server, tc: hegel.TestCase) {
  const steps = tc.draw(gs.arrays(step, { minSize: 1, maxSize: 5 }), "steps")
  const room = freshRoom()
  const enter = (name: string) => server.join(room, name)
  let reader = await enter("Ada")
  const { draftID } = (await server.call("open", reader)) as Summary
  const catchUp = () => server.call("catchUp", { ...reader, draftID, version: "" }) as Promise<SummaryCatchUp>
  let text = ""
  for (const { seats, save, insert } of steps) {
    const emptied = ["leave", "expire", "sweep"].includes(seats)
    const writer = await enter("Writer")
    const current = (await server.call("open", writer)) as Summary
    const before = await catchUp()
    const { set } = server.storage
    const saving = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    server.storage.set = async (key, value) => {
      if (save !== "failed") await set(key, value)
      saving.resolve()
      await resume.promise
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
    await Promise.all(leaves)
    if (newcomer) reader = await newcomer
    if (save !== "failed") text += insert
    if (!emptied && seats !== "one leaves" && save === "lost")
      expect(await server.call("update", edit)).toMatchObject({ replayed: true, text })
    const live = server.events
      .slice(start)
      .filter(({ name }) => name === "summary")
      .map(({ data }) => data as SummaryEvent)
      .filter((event) => event.op)
    expect(live).toHaveLength(!emptied && save === "saved" ? 1 : 0)
    for (const event of live) {
      expect(event.lifetime).toBe(before.lifetime)
      expect(event.op?.previousVersion).toBe(current.version)
      expect(event.op?.version).toBe(event.summary.version)
      expect(event.summary.text).toBe(text)
      if (seats === "one leaves") expect(event.summary.editors).not.toContainEqual(writer.members.at(-1))
    }
    await server.leave(writer)
    if (seats === "reuse") Object.setPrototypeOf(cachedDocument(room), oldText.SharedText.prototype)
    const checkpoint = await catchUp()
    const reset = emptied || seats === "reuse"
    expect(checkpoint.lifetime !== before.lifetime).toBe(reset)
    if (reset) expect(checkpoint).toMatchObject({ summary: { text } })

    const { summary, members, lifetime, order } = await server.snapshot(room)
    expect(checkpoint).toMatchObject({ lifetime, order, members })
    const draft = "summary" in checkpoint ? checkpoint.summary : checkpoint
    expect(summary).toMatchObject({ text, version: draft.version, editors: draft.editors })
  }

  await server.leave(reader)
}

test("delayed saves never emit an operation into a later room lifetime", () => {
  return new hegel.Hegel(async (tc) => {
    const server = await startRoom(0)
    try {
      await run(server, tc)
    } finally {
      await server.stop()
    }
  })
    .example([{ seats: "leave", save: "saved", insert: "A" }])
    .run()
})

async function openedRoom() {
  const server = await startRoom(0)
  const room = freshRoom()
  const ada = await server.join(room, "A")
  const { draftID } = (await server.call("open", ada)) as Summary
  const request = { ...ada, draftID, version: "" }
  return {
    ...server,
    room,
    ada,
    since: () => server.call("catchUp", request) as Promise<SummaryCatchUp>,
    write: (insert: string) =>
      server.call("update", { ...request, diff: { start: 0, remove: 0, insert } }) as Promise<Summary>,
    async [Symbol.asyncDispose]() {
      for (const { member, secret } of presence.get(room)?.values() ?? []) {
        await server.leave({ room, memberID: member.memberID, secret })
      }
      await server.stop()
    },
  }
}

async function delaySave(server: Awaited<ReturnType<typeof openedRoom>>) {
  const saved = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const { set } = server.storage
  server.storage.set = async (key, value) => {
    await set(key, value)
    server.storage.set = set
    saved.resolve()
    await resume.promise
  }
  const edit = server.write("X")
  await saved.promise
  return () => {
    resume.resolve()
    return edit
  }
}

test("catch-up queued behind a delayed save sees the empty room after heartbeat and expiry", async () => {
  await using d = await openedRoom()
  const release = await delaySave(d)
  const pending = d.since()
  d.clock.now = 10_000
  expect(await d.beat(d.ada)).toEqual({})
  d.clock.now += 15_000
  await release()
  const reply = await pending
  expect(reply).toMatchObject({ members: [], order: 0, summary: { text: "X", editors: [] } })
  expect(reply.lifetime).not.toBe(d.ada.lifetime)
  expect(await d.snapshot(d.room)).toMatchObject(reply)
})

test("join after plugin reload stamps presence, join and catch-up in one new lifetime", async () => {
  await using d = await openedRoom()
  const bo = await d.join(d.room, "B")
  await d.call("open", bo)
  await d.write("X")
  const before = await d.snapshot(d.room)
  expect(before.order).toBe(5)
  Object.setPrototypeOf(cachedDocument(d.room), oldText.SharedText.prototype)
  const cy = await d.join(d.room, "C")
  const event = d.events.at(-1)?.data as PresenceEvent
  expect(event.lifetime).not.toBe(before.lifetime)
  expect(event).toMatchObject({ order: 1, members: [{ name: "A" }, { name: "B" }, { name: "C" }] })
  expect(cy).toMatchObject(event)
  if (!cy.summary) throw new Error("Missing draft")
  expect(await d.since()).toEqual({ lifetime: cy.lifetime, order: cy.order, members: cy.members, summary: cy.summary })
})

const pause = ["authentication", "queue", "load", "roster"] as const
const interruption = gs.record({
  elapsed: gs.sampledFrom([1, 14_999, 15_000, 15_001]),
  reload: gs.booleans(),
  join: gs.booleans(),
})

async function race(
  at: (typeof pause)[number],
  method: "catchUp" | "update",
  change: { elapsed: number; reload: boolean; join: boolean },
) {
  await using d = await openedRoom()
  const doc = cachedDocument(d.room)
  const queued = at === "queue"
  const release = queued ? await delaySave(d) : undefined
  if (!queued) await d.write("X")
  const start = d.events.length
  const expired = change.elapsed >= 15_000
  const reset = expired || change.reload
  const names = [...(expired ? [] : ["A"]), ...(change.join ? ["C"] : [])]
  let entering: ReturnType<typeof d.join> | undefined
  let time = 0
  function interrupt() {
    time = change.elapsed
    if (change.reload) Object.setPrototypeOf(doc, oldText.SharedText.prototype)
    if (change.join) entering = d.join(d.room, "C")
  }

  // The first clock read authenticates A. The next starts the roster read.
  let reads = 0
  Object.defineProperty(d.clock, "now", {
    get() {
      if (++reads === 2 && at === "roster") interrupt()
      return time
    },
  })
  const pending = method === "catchUp" ? d.since() : d.write("Y")
  if (release) {
    expect(await d.beat(d.ada)).toEqual({})
    interrupt()
    expect(await release()).toMatchObject({ text: "X" })
  } else if (at !== "roster") {
    // One turn lets serial acquire the queue and await the cached draft.
    if (at === "load") await Promise.resolve()
    interrupt()
  }
  const reply = await pending
  expect(time).toBe(change.elapsed)
  const joined = await entering
  const snapshot = await d.snapshot(d.room)
  const { lifetime, members, summary } = snapshot
  if (!summary) throw new Error("Missing draft")
  expect(members.map((member) => member.name)).toEqual(names)
  expect(lifetime !== d.ada.lifetime).toBe(reset)
  expect(summary.editors.map((member) => member.name)).toEqual(expired ? [] : ["A"])

  // A join changes the seats immediately. Its presence waits behind the request.
  let order = reset ? 0 : queued ? 2 : 3
  const ops = []
  for (const { name, data } of d.events.slice(start)) {
    if (names.length) order++
    expect(data).toMatchObject({ lifetime, order })
    if (name === "presence") expect(data).toMatchObject({ members })
    else {
      const event = data as SummaryEvent
      expect(event.summary.editors).toEqual(summary.editors)
      if (event.op) ops.push(event.op.ranges[0].insert)
    }
  }
  const editing = method === "update" && !expired
  expect(ops).toEqual([...(queued && !reset ? ["X"] : []), ...(editing ? ["Y"] : [])])
  expect(snapshot.order).toBe(order)
  if (joined) expect(joined).toMatchObject({ lifetime, order, members, summary })

  if (expired && (method === "update" || members.length)) {
    expect(reply).toMatchObject({ type: "not_member" })
    expect(summary.text).toBe("X")
  } else if (method === "update") {
    expect(reply).toEqual(summary)
  } else {
    expect(reply).toMatchObject({ lifetime, order: reset ? 0 : 3, members })
    if (reset) {
      expect(reply).toMatchObject({ summary: { text: "X", editors: summary.editors } })
      expect("ops" in reply).toBe(false)
    } else {
      expect(reply).toMatchObject({ ops: [{ version: summary.version, ranges: [{ insert: "X" }] }] })
    }
  }
}

test("room lifetime at authentication, queue wait, draft load and roster read", () =>
  hegel.testAsync(async (tc) => {
    const change = tc.draw(interruption, "clock and seats")
    for (const at of pause) {
      for (const method of ["catchUp", "update"] as const) {
        tc.note(`${method} at ${at}`)
        await race(at, method, change)
      }
    }
  }))

test("a credentialed snapshot checks the roster again after waiting for the queue", async () => {
  await using d = await openedRoom()
  const release = await delaySave(d)
  const pending = d.call("snapshot", d.ada)
  d.clock.now = 15_000
  await release()
  expect(await pending).toMatchObject({ type: "not_member" })
})

test("queued catch-up returns a snapshot if a newcomer joins and leaves during the save", async () => {
  await using d = await openedRoom()
  const release = await delaySave(d)
  const pending = d.since()
  d.clock.now = 15_000
  const entering = d.join(d.room, "C")
  const cy = presence.get(d.room)?.values().next().value
  if (cy?.member.name !== "C") throw new Error("Missing newcomer")
  const leaving = d.leave({ room: d.room, memberID: cy.member.memberID, secret: cy.secret })
  await release()
  const reply = await pending
  expect(reply).toMatchObject({ order: 0, members: [], summary: { text: "X", editors: [] } })
  expect(reply.lifetime).not.toBe(d.ada.lifetime)
  await Promise.all([entering, leaving])
  const { lifetime, ...facts } = reply
  const idle = await d.snapshot(d.room)
  expect(idle).toMatchObject(facts)
  expect(idle.lifetime).not.toBe(lifetime)
})
