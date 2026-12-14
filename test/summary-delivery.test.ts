import { expect, test } from "bun:test"
import type { Summary, SummaryCatchUp, SummaryEvent } from "../src/rpc.ts"
import { SharedText } from "../src/shared-text.ts"
import { commitRoom } from "../tests/property/support/isolated-room.ts"
import { replayRoom } from "../tests/property/support/replay-room.ts"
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

test("the opener stays listed when home reloads during the first draft write", async () => {
  const home = await startRoom(0)
  try {
    const room = freshRoom()
    const ada = await home.join(room, "Ada")
    const set = home.storage.set
    home.storage.set = async (...args) => {
      await home.reload()
      await set(...args)
    }
    const reply = (await home.call("open", ada)) as Summary
    const { summary } = await home.snapshot(room)
    expect([reply, summary].map((draft) => draft?.editors.map((editor) => editor.name))).toEqual([["Ada"], ["Ada"]])
  } finally {
    await home.stop()
  }
})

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
    const start = d.events.length
    const leaving = Promise.all([d.leave(d.ada), d.leave(bo)])
    const entering = d.join(d.room, "Cy")
    expect(await d.beat(bo)).toMatchObject({ type: "not_member" })
    expect(d.events).toHaveLength(start)
    release.resolve()
    if (lost) await expect(pending).rejects.toThrow("lost acknowledgement")
    else await pending
    await leaving
    const cy = await entering
    const live = d.events.slice(start)
    const presence = live.filter((e) => e.name === "presence")
    expect(presence).toHaveLength(3)
    for (const { data } of presence) expect(data).toMatchObject({ lifetime: cy.lifetime, members: [{ name: "Cy" }] })
    await d.leave(cy)
    expect(cy.summary).toMatchObject({ text: "A", editors: [] })
    expect(live.filter((e) => (e.data as SummaryEvent).op)).toHaveLength(0)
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

test("retrying an uncommitted edit emits one operation and replaying it emits none", async () => {
  await using d = await session()
  const { set } = d.storage
  d.storage.set = async () => {
    throw new Error("save failed")
  }
  await expect(d.update()).rejects.toThrow("save failed")
  d.storage.set = set
  expect(await d.update()).toMatchObject({ text: "A", replayed: false })
  expect(await d.update()).toMatchObject({ text: "A", replayed: true })
  const ops = d.summaries().flatMap(({ op }) => op ?? [])
  expect(ops).toHaveLength(1)
  expect(await d.since("")).toMatchObject({ ops })
})

test("commit keeps one durable A before retry and AB after restart", async () => {
  using d = await commitRoom()
  const { room, storage, draftID, ada, bo, commit } = d
  expect(await d.open(bo)).toMatchObject({ reply: { draftID, version: "", text: "" } })
  const before = await d.home.drafts.recover(room)
  const a = d.edit(ada, "", 0, "A")
  const { set } = storage
  storage.set = async (key, value) => {
    await set(key, value)
    throw new Error("lost acknowledgement")
  }
  await expect(commit(a)).rejects.toThrow("lost acknowledgement")
  storage.set = set

  const bytes = d.bytes()
  expect(bytes).not.toContain(ada.secret)
  const saved = await d.other.drafts.recover(room)
  const { version, text } = new SharedText(saved.head.log).view
  expect(text).toBe("A")
  expect(saved.head).toMatchObject({ offset: before.head.offset + 1, order: before.head.order + 1, count: 1 })
  expect(saved.suffix).toEqual([
    ...before.suffix,
    expect.objectContaining({
      kind: "edit",
      draftID,
      lifetime: before.suffix[0].lifetime,
      seat: ada.memberID,
      requestID: a.requestID,
      seq: 1,
      previousVersion: "",
      version,
      ranges: [a.diff],
      delta: saved.head.log[0],
    }),
  ])
  expect(saved.retry).toMatchObject({
    highestV2: { [ada.memberID]: 1 },
    recent: [{ requestID: a.requestID, proof: { offset: saved.head.offset, order: saved.head.order } }],
  })
  expect(await commit(a)).toMatchObject({ reply: { replayed: true, version, text: "A" } })
  expect(d.bytes()).toBe(bytes)

  expect(await commit(d.edit(bo, version, 1, "B"))).toMatchObject({ reply: { text: "AB" } })
  d.home.drafts.stop()
  d.presence.clear()
  d.join("Cy")
  const restarted = d.home.start()
  const final = await restarted.recover(room)
  expect(final.suffix).toEqual([
    ...saved.suffix,
    expect.objectContaining({ kind: "edit", seat: bo.memberID, previousVersion: version, order: saved.head.order + 1 }),
  ])
  expect(new SharedText(final.head.log).view.text).toBe("AB")
  expect(final.head.count).toBe(2)
  expect(d.other.io).toEqual([])
})

test("legacy control: throwing before the save advances nothing", async () => {
  await using d = await session()
  const bo = await d.join(d.room, "Bo")
  const empty = (await d.call("open", bo)) as Summary
  const before = await d.snapshot(d.room)
  const { set } = d.storage
  d.storage.set = async () => {
    throw new Error("save failed")
  }
  await expect(d.update()).rejects.toThrow("save failed")
  d.storage.set = set

  expect(await d.snapshot(d.room)).toEqual(before)
  const caught = await d.since("")
  expect(caught).toMatchObject({ lifetime: before.lifetime, order: before.order })
  if ("ops" in caught) expect(caught).toMatchObject({ ops: [], version: empty.version })
  else expect(caught.summary).toEqual(empty)
  expect(d.summaries().filter(({ op }) => op)).toHaveLength(0)
  expect(await d.update()).toMatchObject({ text: "A", replayed: false })
  await d.leave(bo)
})

test("lost save proof: one A before retry, both keys agree and AB survives restart through RPCs", async () => {
  await using d = await replayRoom()
  const { room, storage, enter, edit, call } = d
  const ada = await enter("Ada")
  const bo = await enter("Bo")
  const opened = await d.open(ada)
  const { cursor: after } = await d.open(bo)
  expect(after).toEqual(opened.cursor)
  expect(opened.nextSeq).toBe(0)
  const a = edit(ada, after, 0, "A")
  const key = { protocol: "v2", memberID: ada.memberID, seq: a.seq, draftID: a.draftID }
  const { set } = storage
  storage.set = async (k, value) => {
    await set(k, value)
    throw new Error("lost acknowledgement")
  }
  await expect(call("update", a)).rejects.toThrow("lost acknowledgement")
  storage.set = set

  const bytes = d.bytes()
  expect(bytes).not.toContain(ada.secret)
  const saved = await d.snapshot(bo)
  expect(saved).toMatchObject({
    lifetime: opened.lifetime,
    cursor: { ...after, offset: after.offset + 1, order: after.order + 1, count: 1, version: saved.cursor.version },
    members: [{ name: "Ada" }, { name: "Bo" }],
    summary: { text: "A", version: saved.cursor.version, editors: [{ name: "Ada" }, { name: "Bo" }] },
  })
  expect(typeof saved.cursor.version).toBe("string")
  expect(saved.cursor.version).not.toBe(after.version)
  const replay = await d.since(bo, after)
  expect(replay).toMatchObject({
    kind: "replay",
    cursor: saved.cursor,
    records: [
      {
        kind: "edit",
        lifetime: opened.lifetime,
        seat: ada.memberID,
        requestID: a.requestID,
        previousVersion: "",
        version: saved.cursor.version,
        ranges: [a.diff],
        order: saved.cursor.order,
      },
    ],
  })
  if (replay.kind !== "replay") throw new Error(replay.reason)
  expect(replay.records).toHaveLength(1)
  const [first] = replay.records
  async function lookups(seat: typeof bo) {
    for (const id of [key, a.requestID])
      expect(await call("outcome", { ...seat, key: id })).toEqual({ status: "record", proof: first })
  }
  await lookups(bo)
  expect(await call("update", a)).toMatchObject({ text: "A", version: saved.cursor.version, replayed: true })
  expect(await d.since(bo, after)).toEqual(replay)
  expect(d.bytes()).toBe(bytes)
  expect((await d.open(ada)).nextSeq).toBe(a.seq + 1)
  const b = edit(bo, saved.cursor, 1, "B")
  expect(await call("update", b)).toMatchObject({ text: "AB", replayed: false })

  await d.leave(ada)
  await d.leave(bo)
  await d.reload()
  const cy = await enter("Cy")
  const final = await d.snapshot(cy)
  expect(cy.cursor).toEqual(final.cursor)
  expect(final.lifetime).not.toBe(saved.lifetime)
  expect(final).toMatchObject({
    room,
    cursor: { count: 2, order: after.order + 2, offset: after.offset + 2 },
    summary: { text: "AB", editors: [] },
  })
  const again = await d.since(cy, after)
  if (again.kind !== "replay") throw new Error(again.reason)
  expect(again.records).toEqual([
    first,
    expect.objectContaining({
      kind: "edit",
      previousVersion: first.version,
      version: final.cursor.version,
      seat: bo.memberID,
      ranges: [b.diff],
    }),
  ])
  await lookups(cy)
})

test("lost save proof control: throwing before the RPC save advances nothing", async () => {
  await using d = await replayRoom()
  const ada = await d.enter("Ada")
  const bo = await d.enter("Bo")
  const { cursor } = await d.open(ada)
  const a = d.edit(ada, cursor, 0, "A")
  const before = await d.snapshot(bo)
  const bytes = d.bytes()
  const { set } = d.storage
  d.storage.set = async () => {
    throw new Error("save failed")
  }
  await expect(d.call("update", a)).rejects.toThrow("save failed")
  d.storage.set = set
  expect(await d.snapshot(bo)).toEqual(before)
  expect(await d.since(bo, cursor)).toMatchObject({ kind: "replay", records: [] })
  expect(await d.call("outcome", { ...bo, key: a.requestID })).toEqual({ status: "unknown" })
  expect(d.bytes()).toBe(bytes)
  expect(await d.call("update", a)).toMatchObject({ text: "A", replayed: false })
})
