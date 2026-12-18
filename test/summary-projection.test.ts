import { expect, test } from "bun:test"
import { type Summary, type SummaryRead, summaryRequestID } from "../src/rpc.ts"
import { decodeSummary } from "../src/summary-ot.ts"
import { replayRoom } from "../tests/property/support/replay-room.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"

test("live summary events in an opted-in room round-trip through the decoder", async () => {
  await using server = await replayRoom()
  const ada = await server.enter("Ada")
  const { cursor } = await server.open(ada)
  await server.call("update", server.edit(ada, cursor, 0, "A"))
  const events = server.events.filter(({ name }) => name === "summary")
  expect(events).toMatchObject([{ data: { summary: { editors: [{ name: "Ada" }] } } }, { data: { op: { seq: 1 } } }])
  for (const { data } of events) {
    const wire: unknown = JSON.parse(JSON.stringify(data))
    expect<unknown>(decodeSummary("summary", server.room, wire)).toEqual(wire)
  }
})

test("only listed rooms project the durable summary for terminal clients", async () => {
  const room = freshRoom()
  const other = `${room}-other`
  const prior = process.env.OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS
  const prompts: string[] = []
  process.env.OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS = `${freshRoom()}, ${room}`
  const server = await startRoom(0, async ({ text }) => void prompts.push(text))
  if (prior === undefined) delete process.env.OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS
  else process.env.OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS = prior
  const { call, events, storage } = server
  try {
    const ada = await server.join(room, "Ada")
    const bo = await server.join(room, "Bo")
    const { draftID, version, logged } = (await call("open", ada)) as Summary
    expect(logged).toBe(true)
    const after = ((await call("snapshot", { room, protocol: "v2" })) as SummaryRead).cursor
    expect(await call("open", bo)).toMatchObject({ logged: true, editors: [{ name: "Ada" }, { name: "Bo" }] })
    events.length = 0
    const a = { ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "A" } }
    const { set } = storage
    storage.set = async (key, value) => {
      await set(key, value)
      throw new Error("lost acknowledgement")
    }
    await expect(call("update", a)).rejects.toThrow("lost acknowledgement")
    storage.set = set
    const before = structuredClone([...storage.data])
    const since = () => call("catchUp", { ...bo, draftID, version })
    const replay = () => call("catchUp", { ...bo, protocol: "v2", after })
    expect(await replay()).toMatchObject({ kind: "replay", records: [{ protocol: "v1", ranges: [a.diff] }] })
    expect(await since()).toMatchObject({ ops: [{ previousVersion: "", ranges: [a.diff] }] })
    expect(await call("update", a)).toMatchObject({ text: "A", logged: true })
    for (const protocol of ["v1", "v2"])
      expect(await call("send", { ...ada, draftID, protocol })).toMatchObject({ type: "send_disabled" })
    expect(prompts).toEqual([])
    expect(events).toEqual([])
    expect([...storage.data]).toEqual(before)

    const current = (await server.snapshot(room)).summary
    expect(current).toMatchObject({ text: "A", logged: true })
    const b = { ...bo, draftID, version: current?.version, diff: { start: 1, remove: 0, insert: "B" }, seq: 1 }
    expect(await call("update", b)).toMatchObject({ text: "AB", logged: true, replayed: false })
    expect(await call("update", b)).toMatchObject({ text: "AB", logged: true, replayed: true })
    expect(events).toMatchObject([
      { name: "summary", data: { summary: { text: "AB" }, op: { seq: 1, ranges: [b.diff] } } },
    ])
    const plain = await server.join(other, "Cy")
    const draft = (await call("open", plain)) as Summary
    expect(draft.logged).toBeUndefined()
    await call("update", { ...plain, draftID: draft.draftID, version: "", diff: a.diff })
    expect(await call("send", { ...plain, draftID: draft.draftID })).toMatchObject({ sentBy: { name: "Cy" } })
    expect(prompts).toHaveLength(1)
    expect(storage.data.has(`summary/${other}/`)).toBe(true)
    expect(storage.data.has(`summary-v2/${other}/0`)).toBe(false)
    await server.leave(plain)
    await server.leave(ada)
    expect(events.at(-1)).toMatchObject({
      name: "summary",
      data: { summary: { text: "AB", editors: [{ name: "Bo" }] } },
    })
    await server.leave(bo)
  } finally {
    await server.stop()
  }
})

test("terminal catch-up projects only the edits of the current draft and lifetime", async () => {
  const room = freshRoom()
  let enabled = false
  const server = await startRoom(0, undefined, "home", undefined, { summaryLog: () => enabled })
  const { call, events } = server
  try {
    const ada = await server.join(room, "Ada")
    const { draftID } = (await call("open", ada)) as Summary
    const original = (await call("update", {
      ...ada,
      draftID,
      version: "",
      diff: { start: 0, remove: 0, insert: "A" },
    })) as Summary
    enabled = true
    const bo = await server.join(room, "Bo")
    expect(bo.summary).toMatchObject({ text: "A", draftID, logged: true })
    const since = (version: string) => call("catchUp", { ...bo, draftID, version })
    const edit = {
      ...bo,
      draftID,
      protocol: "v2",
      version: original.version,
      seq: 0,
      requestID: summaryRequestID(draftID, bo.memberID, 0),
      diff: { start: 1, remove: 0, insert: "B" },
    }
    events.length = 0
    const next = (await call("update", edit)) as Summary
    expect(events).toMatchObject([
      { name: "summary", data: { op: { requestID: edit.requestID }, summary: { text: "AB" } } },
    ])
    expect(await since("")).toMatchObject({ summary: { text: "AB" } })
    expect(await since(original.version)).toMatchObject({ ops: [{ ranges: [edit.diff] }] })
    expect(await since(next.version)).toMatchObject({ ops: [] })
    await server.reload()
    expect(await since(original.version)).toMatchObject({ summary: { text: "AB" } })
    expect(await call("catchUp", { ...bo, draftID: "other", version: "" })).toMatchObject({ summary: { text: "AB" } })
    await server.leave(ada)
    await server.leave(bo)
  } finally {
    await server.stop()
  }
})

test("an imported Send without a receipt keeps its text and refuses a writable open", async () => {
  const room = freshRoom()
  let enabled = false
  let prompts = 0
  const server = await startRoom(
    0,
    async () => {
      prompts++
      throw new Error("lost prompt reply")
    },
    "home",
    undefined,
    { summaryLog: () => enabled },
  )
  const { call } = server
  try {
    const ada = await server.join(room, "Ada")
    const { draftID } = (await call("open", ada)) as Summary
    const edit = { ...ada, draftID, version: "", diff: { start: 0, remove: 0, insert: "A" } }
    await call("update", edit)
    await expect(call("send", { ...ada, draftID })).rejects.toThrow("lost prompt reply")
    await server.leave(ada)
    enabled = true
    await server.reload()
    const bo = await server.join(room, "Bo")
    const opened = (await call("open", bo)) as Summary
    expect(opened).toMatchObject({ draftID, text: "A", editors: [], logged: true, sendUncertain: true })
    expect(opened.sentBy).toBeUndefined()
    expect(await call("snapshot", { room, protocol: "v2" })).toMatchObject({
      cursor: { draftID, offset: 1, order: 0, sendStatus: "delivery_unknown" },
    })
    const bytes = structuredClone([...server.storage.data])
    expect(await call("open", bo)).toMatchObject({ draftID, text: "A", editors: [], logged: true, sendUncertain: true })
    expect(
      await call("update", { ...bo, draftID, version: "", diff: { start: 0, remove: 0, insert: "B" } }),
    ).toMatchObject({ type: "draft_sent" })
    expect(await call("send", { ...bo, draftID })).toMatchObject({ type: "send_disabled" })
    const snapshot = await server.snapshot(room)
    expect(snapshot.summary).toMatchObject({ draftID, text: "A", editors: [], logged: true, sendUncertain: true })
    expect(snapshot.summary?.sentBy).toBeUndefined()
    expect(await call("catchUp", { ...bo, draftID, version: "" })).toMatchObject({
      summary: { draftID, text: "A", editors: [], logged: true, sendUncertain: true },
    })
    expect([...server.storage.data]).toEqual(bytes)
    expect(prompts).toBe(1)
    await server.leave(bo)
  } finally {
    await server.stop()
  }
})
