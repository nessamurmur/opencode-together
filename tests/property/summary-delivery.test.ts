import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { expire, type Presence } from "../../src/presence.ts"
import type { PresenceEvent, Summary, SummaryCatchUp, SummaryEvent } from "../../src/rpc.ts"
import { SharedText } from "../../src/shared-text.ts"
import { type Generation, summaryStorage } from "../../src/summary-storage.ts"
import { commitRoom } from "./support/isolated-room.ts"
import { replayRoom } from "./support/replay-room.ts"
import { freshRoom, startRoom } from "./support/room.ts"
import { records } from "./support/summary-records.ts"

const step = gs.record({
  seats: gs.sampledFrom(["stay", "leave", "expire", "sweep", "reuse", "one leaves"]),
  save: gs.sampledFrom(["saved", "lost", "failed"]),
  insert: gs.sampledFrom(["A", "日", "🦊"]),
})

type Server = Awaited<ReturnType<typeof startRoom>>
const presence: Presence = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1"))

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
    if (seats === "reuse") await server.reload()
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
  await d.reload()
  const cy = await d.join(d.room, "C")
  const event = d.events.at(-1)?.data as PresenceEvent
  expect(event.lifetime).not.toBe(before.lifetime)
  expect(event).toMatchObject({ order: 1, members: [{ name: "A" }, { name: "B" }, { name: "C" }] })
  expect(cy).toMatchObject(event)
  if (!cy.summary) throw new Error("Missing draft")
  expect(await d.since()).toEqual({ lifetime: cy.lifetime, order: cy.order, members: cy.members, summary: cy.summary })
})

test("join after plugin reload uses the new lifetime even when presence was already queued", async () => {
  await using d = await openedRoom()
  const joining = d.join(d.room, "C")
  await d.reload(false)
  const joined = await joining
  const event = d.events.at(-1)?.data as PresenceEvent
  expect(event.lifetime).not.toBe(d.ada.lifetime)
  expect(event.order).toBe(1)
  expect(joined).toMatchObject(event)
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
  const queued = at === "queue"
  const release = queued ? await delaySave(d) : undefined
  if (!queued) await d.write("X")
  const start = d.events.length
  const expired = change.elapsed >= 15_000
  const reset = expired || change.reload
  const names = [...(expired ? [] : ["A"]), ...(change.join ? ["C"] : [])]
  let entering: ReturnType<typeof d.join> | undefined
  let time = 0
  let reload: Promise<void> | undefined
  function interrupt() {
    time = change.elapsed
    if (change.reload) reload = d.reload(false)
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
  await reload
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

function repairFrom(room: string) {
  const { positions } = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1"))
  return positions.get(room)?.repairFrom
}

for (const [fault, seed] of [
  ["lost save acknowledgement", 37491],
  ["pre-save failure", 81073],
  ["torn save", 16427],
] as const) {
  test(`commit after ${fault} reloads before B and keeps each saved edit once (seed ${seed})`, () =>
    new hegel.Hegel(async (tc) => {
      using d = await commitRoom()
      const { room, ada, bo, storage, commit } = d
      const insert = tc.draw(gs.sampledFrom(["A", "日", "🦊", "e\u0301"]), "A")
      const b = tc.draw(gs.sampledFrom(["B", "乙", "🌱"]), "B")
      const a = d.edit(ada, "", 0, insert)
      const before = d.bytes()
      const saved = fault === "lost save acknowledgement"
      const { set, get } = storage
      let version = ""
      let reads = 0
      storage.set = async (key, value) => {
        if (saved) {
          await set(key, value)
          version = (storage.data.get(key) as Generation).head.version ?? ""
        }
        if (fault === "torn save") await set(key, { checksum: "incomplete" })
        storage.get = async () => {
          reads++
          throw new Error("unavailable")
        }
        throw new Error(fault)
      }
      await expect(commit(a)).rejects.toThrow(fault)
      expect(reads).toBe(0)
      expect(repairFrom(room)).toBe(2)
      const after = d.bytes()
      if (fault === "pre-save failure") expect(after).toBe(before)

      storage.set = set
      const text = saved ? insert : ""
      const next = d.edit(bo, version, text.length, b)
      await expect(commit(next)).rejects.toThrow("unavailable")
      expect(d.bytes()).toBe(after)
      const keys: string[] = []
      storage.get = async (key) => {
        keys.push(key)
        return get(key)
      }
      expect(await commit(next)).toMatchObject({ reply: { text: text + b, replayed: false } })
      expect(keys.sort()).toEqual([`summary-v2/${room}/0`, `summary-v2/${room}/1`])
      expect(repairFrom(room)).toBe(saved ? 2 : undefined)
      const recovered = await d.home.drafts.recover(room)
      const ids = saved ? [a.requestID, next.requestID] : [next.requestID]
      expect(recovered.suffix.slice(1).map((r) => r.requestID)).toEqual(ids)
      expect(recovered.head).toMatchObject({ offset: ids.length + 1, order: ids.length, count: ids.length })
      expect(recovered.suffix.at(-1)?.previousVersion).toBe(version)
      expect(new SharedText(recovered.head.log).view.text).toBe(text + b)
      expect(recovered.retry.highestV2?.[ada.memberID]).toBe(saved ? 1 : undefined)
      expect(recovered.retry.recent).toHaveLength(ids.length)
      if (saved) expect(await commit(a)).toMatchObject({ reply: { text, version, replayed: true } })
      expect(await commit(next)).toMatchObject({ reply: { text: text + b, replayed: true } })
      expect(await d.home.drafts.recover(room)).toEqual(recovered)
      expect(d.other.io).toEqual([])
    })
      .settings({ seed })
      .run())
}

test("commit holds edits behind a freeze and blocks replacement even after a lost acknowledgement (seed 93571)", () =>
  new hegel.Hegel(async (tc) => {
    using d = await commitRoom()
    const { room, ada, bo, commit, storage, draftID } = d
    const lost = tc.draw(gs.booleans(), "lost acknowledgement")
    const reload = tc.draw(gs.booleans(), "replace home")
    const text = tc.draw(gs.sampledFrom(["A", "🐾", "文"]), "reviewed text")
    const edited = await commit(d.edit(ada, "", 0, text))
    if (typeof edited === "string" || !edited.reply) throw new Error("Missing edit")
    const { version } = edited.reply
    const send = { ...d.request(ada, 2), method: "send" as const, expectedVersion: version }
    const { set } = storage
    const held = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    storage.set = async (key, value) => {
      held.resolve()
      await release.promise
      await set(key, value)
      if (lost) throw new Error("lost acknowledgement")
    }
    const pending = commit(send)
    try {
      await Promise.race([
        held.promise,
        pending.then(() => {
          throw new Error("Missing freeze")
        }),
      ])
      const start = d.home.io.length
      if (reload) d.home.start()
      const edit = commit(d.edit(bo, version, text.length, "B"))
      const open = d.open(bo)
      await Bun.sleep(0)
      expect(d.home.io).toHaveLength(start)
      release.resolve()
      if (lost) await expect(pending).rejects.toThrow("lost acknowledgement")
      else await pending
      expect(await edit).toBe("draft_sent")
      expect(await open).toMatchObject({ reply: { draftID, text, version } })
    } finally {
      release.resolve()
      storage.set = set
    }
    const bytes = d.bytes()
    expect(await commit(send)).toMatchObject({ reply: { replayed: true, kind: "freeze", text, version } })
    expect(d.bytes()).toBe(bytes)
    const final = await d.other.drafts.recover(room)
    expect(final.suffix.map((r) => r.kind)).toEqual(["create", "edit", "freeze"])
    expect(final.head).toMatchObject({
      offset: 3,
      order: 1,
      count: 1,
      version,
      send: {
        status: "frozen",
        text,
        freeze: { requestID: send.requestID, sendID: `msg_${draftID}`, seat: ada.memberID, version },
      },
    })
    expect(d.home.prompts).toEqual([])
    expect(d.other.io).toEqual([])
  })
    .settings({ seed: 93571 })
    .run())

test("commit keeps the earliest missed offset across decisions and a successful legacy edit", async () => {
  using d = await commitRoom()
  const { ada, bo, storage, room, commit, draftID } = d
  const { set } = storage
  storage.set = async (key, value) => {
    await set(key, value)
    throw new Error("lost acknowledgement")
  }
  const noop = d.edit(ada, "", 0, "")
  const rejected = d.edit(ada, "", 1, "A", 2)
  await expect(commit(noop)).rejects.toThrow("lost acknowledgement")
  await expect(commit(rejected)).rejects.toThrow("lost acknowledgement")
  storage.set = set
  const condition = { ...d.edit(ada, "", 0, "A", 3), expectedVersion: "other" }
  await commit(condition)
  const legacy = {
    ...bo,
    draftID,
    protocol: "v1",
    method: "update",
    version: "",
    diff: { start: 0, remove: 0, insert: "B" },
  } as const
  await commit(legacy)
  const bytes = d.bytes()
  expect(await commit(noop)).toMatchObject({ reply: { replayed: true, committedVersion: 0 } })
  expect(await commit(rejected)).toMatchObject({ reply: { replayed: true, result: "invalid_update" } })
  expect(await commit(condition)).toMatchObject({ reply: { replayed: true, committedVersion: null } })
  expect(await commit(legacy)).toMatchObject({ reply: { text: "B" } })
  expect(d.bytes()).toBe(bytes)
  const saved = await d.home.drafts.recover(room)
  expect(saved.suffix.map((r) => r.kind)).toEqual(["create", "noop", "reject", "condition", "edit"])
  expect(saved.head).toMatchObject({ offset: 5, order: 1, count: 1 })
  expect(repairFrom(room)).toBe(2)
})

test("commit creates one successor after close and recovers its opener after a lost save reply", async () => {
  using d = await commitRoom()
  const { room, ada, bo, commit, storage, draftID } = d
  await commit(d.edit(ada, "", 0, "A"))
  await commit({ ...d.request(ada, 2), method: "send" })
  const { suffix, retry } = await d.home.drafts.recover(room)
  const freeze = suffix[2]
  const attempt = { ...freeze, kind: "attempt" as const, offset: 4, result: null }
  await d.home.drafts.append(room, [attempt], retry)
  expect(await d.open(bo)).toMatchObject({ reply: { draftID, text: "A" } })
  await d.home.drafts.append(room, [{ ...attempt, kind: "close", offset: 5, result: "delivered" }], retry)
  const { set } = storage
  storage.set = async (key, value) => {
    await set(key, value)
    throw new Error("lost acknowledgement")
  }
  await expect(d.open(bo)).rejects.toThrow("lost acknowledgement")
  storage.set = set
  const bytes = d.bytes()
  expect(await d.open(ada)).toMatchObject({ reply: { text: "", editors: [{ name: "Ada" }, { name: "Bo" }] } })
  expect(d.bytes()).toBe(bytes)
  const saved = await d.home.drafts.recover(room)
  expect(saved.head.draftID).not.toBe(draftID)
  expect(saved.suffix.at(-1)).toMatchObject({
    kind: "create",
    previousDraftID: draftID,
    previousVersion: freeze.version,
    draftID: saved.head.draftID,
    offset: 6,
    order: 1,
    version: "",
    count: 0,
  })
  const reset = { highest: {}, recent: [], horizon: 0, pin: { freeze, status: "delivered" } }
  expect(saved.retry).toEqual(reset)
})

async function seedHistory(d: Awaited<ReturnType<typeof replayRoom>>, length: number, text = "A") {
  const store = summaryStorage(d.storage, d.room, "home")
  const { create, first, freeze, attempt, close, next, second, noop } = records(d.room, text)
  const { retry } = await store.initialize("stream")
  const history = [
    create,
    first,
    freeze,
    attempt,
    close,
    next,
    second,
    ...Array.from({ length: length - 7 }, (_, i) => noop(i + 8)),
  ]
  await store.append(history, retry)
  return history
}

test("floor at 256/257 replays fences and refusals, snapshots expired, future, foreign_stream and mismatch", async () => {
  await using d = await replayRoom()
  const history = await seedHistory(d, 255)
  const ada = await d.enter("Ada")
  const { cursor, floor } = await d.open(ada)
  expect(cursor.offset).toBe(255)
  expect(floor).toEqual({
    streamID: "stream",
    offset: 0,
    order: 0,
    version: null,
    draftID: null,
    count: 0,
    sendStatus: null,
  })
  const edit = d.edit(ada, cursor, 1, "B")
  const { secret, ...request } = edit
  const fence = await d.call("resolve", { ...ada, request: { ...request, method: "update" } })
  expect(fence).toMatchObject({ status: "record", proof: { kind: "fence", offset: 256, order: 2 } })
  expect(await d.call("update", edit)).toMatchObject({ replayed: true, result: "fenced" })
  const full = await d.since(ada, floor)
  if (full.kind !== "replay") throw new Error(full.reason)
  expect(full.floor).toEqual(floor)
  expect(full.records).toHaveLength(256)
  expect(full.records.slice(0, -1)).toEqual(history)
  expect(fence).toEqual({ status: "record", proof: full.records[255] })
  const invalid = d.edit(ada, cursor, 2, "B", 2)
  expect(await d.call("update", invalid)).toMatchObject({
    kind: "reject",
    result: "invalid_update",
    offset: 257,
    order: 2,
  })
  await d.reload()
  const expired = await d.since(ada, floor)
  if (expired.kind !== "snapshot") throw new Error("Expected an expired cursor")
  const exact = { ...floor, offset: 1, draftID: history[0].draftID, version: "" }
  expect(expired).toMatchObject({ kind: "snapshot", reason: "expired", floor: exact, summary: { text: "X" } })
  const tail = await d.since(ada, exact)
  if (tail.kind !== "replay") throw new Error(tail.reason)
  expect(tail.records).toHaveLength(256)
  expect(tail.records.slice(0, -1)).toEqual(full.records.slice(1))
  expect(tail.records.at(-1)).toMatchObject({ kind: "reject", requestID: invalid.requestID, offset: 257 })
  expect(await d.since(ada, full.cursor)).toMatchObject({ kind: "replay", records: [tail.records.at(-1)] })
  expect(await d.since(ada, tail.cursor)).toMatchObject({ kind: "replay", records: [] })
  for (const [change, reason] of [
    [{ offset: 258 }, "future"],
    [{ streamID: "another" }, "foreign_stream"],
    [{ draftID: "D2" }, "mismatch"],
    [{ count: 1 }, "mismatch"],
    [{ version: "other" }, "mismatch"],
    [{ order: 1 }, "mismatch"],
    [{ sendStatus: "attempted" }, "mismatch"],
  ] as const) {
    const fallback = await d.since(ada, { ...exact, ...change })
    expect(fallback).toEqual({ ...expired, reason })
  }
})

test("floor across drafts checks frozen, attempted and closed cursors after restart (seed 57113)", () =>
  new hegel.Hegel(async (tc) => {
    await using d = await replayRoom()
    const text = tc.draw(gs.sampledFrom(["A", "猫", "🐾"]), "text")
    const length = tc.draw(gs.integers({ minValue: 256, maxValue: 263 }), "head")
    const history = await seedHistory(d, length, text)
    await d.reload(false)
    const bo = await d.enter("Bo")
    const floor = length - 256
    const offset = tc.draw(gs.integers({ minValue: Math.max(floor, 1), maxValue: 7 }), "base")
    const { order, draftID, version, count } = history[offset - 1]
    const sendStatus = offset === 3 ? "frozen" : offset === 4 ? "attempted" : offset === 5 ? "delivered" : null
    const base = { streamID: "stream", offset, order, draftID, version, count, sendStatus } as const
    const replay = await d.since(bo, base)
    if (replay.kind !== "replay") throw new Error(replay.reason)
    expect(replay.floor.offset).toBe(floor)
    if (offset === floor) expect(replay.floor).toEqual(base)
    expect(replay.records).toEqual(history.slice(offset))
    expect(replay.summary).toMatchObject({ text: "X", draftID: "D2", version: history[6].version })
    expect(await d.since(bo, { ...base, sendStatus: sendStatus ? null : "frozen" })).toMatchObject({
      kind: "snapshot",
      reason: "mismatch",
    })
  })
    .settings({ seed: 57113 })
    .run())

test("floor catch-up stamps an empty snapshot if the last seat expires while reading", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const { cursor } = await d.open(ada)
  const { get } = d.storage
  d.storage.get = async (key) => {
    d.clock.now = 15_000
    return get(key)
  }
  expect(await d.since(ada, cursor)).toMatchObject({
    kind: "snapshot",
    reason: "empty",
    cursor,
    members: [],
    summary: { editors: [] },
  })
})

test("floor activation requires home permission and resumes a prepared import after a lost save", async () => {
  await using d = await replayRoom()
  d.enable(false)
  const { room, storage } = d
  await expect(d.enter("Ada")).rejects.toThrow("disabled")
  expect(storage.data.size).toBe(0)
  const seat = await d.join(room, "Ada")
  const { draftID } = (await d.call("open", seat)) as Summary
  const original = (await d.call("update", {
    ...seat,
    draftID,
    version: "",
    diff: { start: 0, remove: 0, insert: "A" },
  })) as Summary
  await d.leave(seat)
  d.enable(true)
  await d.reload()
  const { set } = storage
  storage.set = async (k, v) => {
    await set(k, v)
    throw new Error("lost preparation")
  }
  await expect(d.enter("Bo")).rejects.toThrow("lost preparation")
  storage.set = set
  await d.reload()
  const bo = await d.enter("Bo")
  const { cursor } = await d.open(bo)
  expect(cursor).toMatchObject({ draftID, offset: 0, order: 0, count: 1, version: original.version })
  expect(await d.call("update", d.edit(bo, cursor, 1, "B"))).toMatchObject({ text: "AB", order: 1 })
  await d.leave(bo)
  await d.reload()
  const cy = await d.enter("Cy")
  expect(await d.since(cy, cursor)).toMatchObject({
    kind: "replay",
    records: [{ previousVersion: original.version, count: 2, order: 1 }],
    summary: { text: "AB" },
  })
})
