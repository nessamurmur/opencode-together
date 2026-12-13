import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { OpenCode } from "@opencode/client"
import { type Summary, type SummaryAck, type TextDiff, Together } from "../../src/rpc.ts"
import { decode, type State } from "../../src/summary-draft.ts"
import { freshRoom, startRoom } from "./support/room.ts"

const range = (start: number, remove: number, insert: string) => ({ start, remove, insert })

async function draft() {
  const prompts: string[] = []
  const server = await startRoom(0, async ({ text }) => void prompts.push(text))
  const room = freshRoom()
  async function join(name: string) {
    const { memberID, secret } = await server.join(room, name)
    return { memberID, secret, room }
  }
  const ada = await join("Ada")
  const bo = await join("Bo")
  const { draftID } = (await server.call("open", ada)) as Summary
  const update = (seat: typeof ada, change: object) =>
    server.call("update", { ...seat, draftID, ...change }) as Promise<SummaryAck>
  return {
    server,
    join,
    ada,
    bo,
    draftID,
    prompts,
    update,
    async noOps(version: string, count: number, after = 0) {
      for (let i = 0; i < count; i++) {
        const ack = await update(bo, { version, diff: range(0, 0, ""), seq: after + i + 1 })
        expect(ack.version).toBe(version)
      }
    },
    async snapshot() {
      const { summary } = await server.snapshot(room)
      if (!summary) throw new Error("Missing draft")
      return summary
    },
    async [Symbol.asyncDispose]() {
      await server.leave(ada)
      await server.leave(bo)
      await server.stop()
    },
  }
}

test("10,000 identified no-ops keep one counter and 64 replies for one seat", () =>
  new hegel.Hegel(async (tc) => {
    const step = tc.draw(gs.integers({ minValue: 1, maxValue: 100 }))
    await using d = await draft()
    await d.server.leave(d.bo)
    const { room, memberID } = d.ada
    for (let i = 1; i <= 10_000; i++) {
      const edit = { version: "", diff: range(0, 0, ""), seq: i * step, requestID: String(i) }
      expect((await d.update(d.ada, edit)).replayed).toBe(false)
    }
    const seats = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")).get(room)
    const drafts = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1"))
    const { stored } = drafts.live.get(seats)
    expect(seats.size).toBe(1)
    expect(drafts.evicted?.get(seats.get(memberID))?.ids.size ?? 0).toBe(0)
    expect(drafts.editors.get(room).size).toBe(1)
    expect(d.server.storage.data.size).toBe(1)
    expect(await d.server.storage.get(`summary/${room}/`)).toEqual(stored)
    const { recent, ...rest } = stored
    expect(rest).toEqual({ draftID: d.draftID, snapshot: "", version: 0, highest: { [memberID]: 10_000 * step } })
    expect(recent.map((reply: { seq: number }) => reply.seq)).toEqual(
      Array.from({ length: 64 }, (_, i) => (9_937 + i) * step),
    )
    const oldest = { version: "", seq: step, diff: range(0, 0, "") }
    expect(await d.update(d.ada, oldest)).toMatchObject({ type: "request_expired" })
    expect(await d.update(d.ada, { ...oldest, diff: range(0, 0, "!") })).toMatchObject({ type: "request_expired" })
    expect((await d.snapshot()).text).toBe("")
  })
    .settings({ testCases: 3 })
    .run())

const point = gs.sampledFrom(["a", "b", "🦊", "e\u0301", "\u0301", "日", "�", "\n"])
const text = gs.arrays(point, { maxSize: 5 }).map((s) => s.join(""))
const edit = gs.composite((tc) => {
  const parts = tc.draw(gs.arrays(gs.record({ keep: text, remove: text, insert: text }), { minSize: 2, maxSize: 6 }))
  const tail = tc.draw(text)
  let base = ""
  let result = ""
  const diff: TextDiff[] = []
  for (const part of parts) {
    base += part.keep
    diff.push(range(base.length, part.remove.length, part.insert))
    base += part.remove
    result += part.keep + part.insert
  }
  const committedVersion = Number((base + tail).length > 0) + Number(diff.some((r) => r.remove || r.insert))
  return { base: base + tail, result: result + tail, diff, committedVersion }
})

test("atomic ranges commit together or leave the competing edit intact", () =>
  hegel.testAsync(async (tc) => {
    const { base, diff, result } = tc.draw(edit, "edit")
    const points = [...base]
    const offset = tc.draw(gs.integers({ maxValue: points.length, minValue: 0 }), "teammate position")
    const start = points.slice(0, offset).join("").length
    const insert = `!${tc.draw(point, "teammate insert")}`
    const first = tc.draw(gs.booleans(), "teammate first")
    await using d = await draft()
    const before = await d.update(d.ada, { version: "", diff: range(0, 0, base) })
    const { version } = before
    const guard = { version, expectedVersion: version }
    const bad = [...diff, range(base.length + 1, 0, "!")]
    expect(await d.update(d.ada, { version, diff: bad })).toMatchObject({ type: "invalid_update" })
    expect(await d.snapshot()).toEqual(before)
    // Keep this base editable even if the batch misses its condition.
    await d.update(d.ada, { version, diff: range(0, 0, ""), seq: 0 })
    const changes = d.server.events.length
    const batch = () => d.update(d.ada, { ...guard, diff, seq: 1 })
    const other = () => d.update(d.bo, { ...guard, diff: range(start, 0, insert) })
    const [a, b] = await Promise.all(first ? [other(), batch()] : [batch(), other()])
    const competing = base.slice(0, start) + insert + base.slice(start)
    const winner = first ? competing : result
    expect(a.text).toBe(winner)
    const noop = diff.every((r) => !r.remove && !r.insert)
    expect(b.text).toBe(noop ? competing : winner)
    expect((await d.snapshot()).text).toBe(b.text)
    expect(d.server.events.length - changes).toBe(1)
    if (first) {
      const merged = await d.update(d.ada, { version, diff, seq: 2 })
      expect(merged.text).toContain(insert)
      expect(merged.text.replace(insert, "")).toBe(result)
      expect((await d.snapshot()).text).toBe(merged.text)
    }
  }))

function roomClient(d: Awaited<ReturnType<typeof draft>>, drop: (ack: SummaryAck) => void) {
  let attempts = 0
  return OpenCode.make({
    baseUrl: "file:///",
    fetch: (async (_, init) => {
      const { input } = JSON.parse(String(init?.body))
      const output = await d.server.call("update", input)
      if (++attempts === 1) {
        drop(output as SummaryAck)
        throw new Error("lost reply")
      }
      if (attempts === 2) return new Response(null, { status: 503 })
      if (output && typeof output === "object" && "type" in output)
        return Response.json({ _tag: "RpcError", ...output }, { status: 400 })
      return Response.json({ output })
    }) as typeof fetch,
  }).rpc(Together)
}

test("retry after a lost reply and HTTP 503 recovers the original commit once", () =>
  hegel.testAsync(async (tc) => {
    const { base, diff, result, committedVersion } = tc.draw(edit, "edit")
    const prefixes = tc.draw(gs.arrays(point, { minSize: 2, maxSize: 4 }), "teammate edits")
    await using d = await draft()
    const { version } = await d.update(d.ada, { version: "", diff: range(0, 0, base) })
    const input = { ...d.ada, draftID: d.draftID, version, diff, seq: 1, requestID: "save" }
    let original: SummaryAck | undefined
    const rpc = roomClient(d, (ack) => {
      original = ack
    })
    await expect(rpc.update(input)).rejects.toMatchObject({ reason: "Transport" })
    expect(original?.text).toBe(result)
    expect(original).toMatchObject({ seq: 1, requestID: "save", committedVersion, replayed: false })
    let expected = result
    for (const [i, prefix] of prefixes.entries()) {
      const current = await d.snapshot()
      await d.update(d.bo, { version: current.version, diff: range(0, 0, prefix) })
      expected = prefix + expected
      if (!i) await expect(rpc.update(input)).rejects.toMatchObject({ cause: { status: 503 } })
      expect((await d.snapshot()).text).toBe(expected)
    }
    const latest = await d.snapshot()
    const count = d.server.events.length
    expect(await rpc.update(input)).toEqual({ ...original, replayed: true })
    expect(await d.snapshot()).toEqual(latest)
    expect(d.server.events).toHaveLength(count)
  }))

test(
  "a lost reply and 320 or more teammate writes recover one copy from the snapshot",
  () =>
    new hegel.Hegel(async (tc) => {
      const { base, diff, result, committedVersion } = tc.draw(edit, "edit")
      const prefix = `!${tc.draw(point)}`
      const count = tc.draw(gs.integers({ minValue: 320, maxValue: 400 }))
      await using d = await draft()
      const before = await d.update(d.ada, { version: "", diff: range(0, 0, base) })
      let original: SummaryAck | undefined
      const rpc = roomClient(d, (ack) => {
        original = ack
      })
      const request = { ...d.ada, draftID: d.draftID, version: before.version, diff, seq: 1 }
      const save = () => rpc.update(request)
      await expect(save()).rejects.toMatchObject({ reason: "Transport" })
      const saved = await d.snapshot()
      expect(original).toMatchObject({ text: result, version: saved.version, committedVersion, replayed: false })
      expect(saved.text).toBe(result)
      let version = saved.version
      for (let i = 0; i < count; i++) {
        const ack = await d.update(d.bo, { version, diff: range(0, 0, prefix), seq: i + 1 })
        version = ack.version
      }
      const latest = await d.snapshot()
      expect(latest.text).toBe(prefix.repeat(count) + result)
      const events = d.server.events.length
      await expect(save()).rejects.toMatchObject({ cause: { status: 503 } })
      await expect(save()).rejects.toMatchObject({ type: "request_expired" })
      expect(await d.snapshot()).toEqual(latest)
      expect(d.server.events).toHaveLength(events)
    })
      .settings({ testCases: 24 })
      .run(),
  20_000,
)

test(
  "changed reuse cannot save past the window even on a newer base",
  () =>
    hegel.testAsync(async (tc) => {
      const requestID = tc.draw(gs.sampledFrom(["0", "save", "__proto__", "🦊"]))
      const insert = tc.draw(text)
      const count = tc.draw(gs.integers({ minValue: 320, maxValue: 400 }))
      const conditional = tc.draw(gs.booleans())
      await using d = await draft()
      const initial = await d.update(d.bo, { version: "", diff: range(0, 0, "x") })
      const original = {
        seq: 1,
        requestID,
        version: initial.version,
        diff: range(0, 0, insert),
        expectedVersion: conditional ? "" : undefined,
      }
      const first = await d.update(d.ada, original)
      expect(first.committedVersion).toBe(conditional ? null : insert ? 2 : 1)
      await d.noOps(first.version, count)
      const latest = await d.update(d.bo, { version: first.version, diff: range(0, 0, "!"), seq: count + 1 })
      const before = await d.snapshot()
      const events = d.server.events.length
      for (const version of [latest.version, first.version, initial.version, ""]) {
        const change = { version, seq: 1, requestID, diff: range(0, 0, `${insert}?`) }
        expect(await d.update(d.ada, change)).toMatchObject({ type: "request_expired" })
      }
      expect(await d.update(d.ada, original)).toMatchObject({ type: "request_expired" })
      expect(await d.snapshot()).toEqual(before)
      expect(d.server.events).toHaveLength(events)
    }),
  20_000,
)

test("lost A, a teammate's X prefix and then B save XAB", async () => {
  await using d = await draft()
  const pending = { ...d.ada, draftID: d.draftID, version: "", diff: range(0, 0, "A"), seq: 1, requestID: "a" }
  const rpc = roomClient(d, () => {})
  await expect(rpc.update(pending)).rejects.toMatchObject({ reason: "Transport" })
  const saved = await d.snapshot()
  await d.update(d.bo, { version: saved.version, diff: range(0, 0, "X") })
  await d.server.call("open", d.bo)
  await expect(rpc.update(pending)).rejects.toMatchObject({ cause: { status: 503 } })
  const ack = (await rpc.update({ ...pending, diff: [pending.diff] })) as SummaryAck
  expect(ack).toEqual({
    ...saved,
    memberID: d.ada.memberID,
    committedVersion: 1,
    seq: 1,
    requestID: "a",
    replayed: true,
  })
  const next = await d.update(d.ada, { version: ack.version, diff: range(1, 0, "B"), seq: 2, requestID: "b" })
  expect(next.text).toBe("XAB")
})

test("Send sees the whole replacement across a teammate's insert or none of it", async () => {
  for (const sendFirst of [true, false]) {
    await using d = await draft()
    const dog = await d.update(d.ada, { version: "", diff: range(0, 0, "dog") })
    const { version } = await d.update(d.bo, { version: dog.version, diff: range(1, 0, "!") })
    const edit = { version, diff: [range(0, 1, ""), range(2, 2, "cat")], seq: 1 }
    const replace = () => d.update(d.ada, edit)
    const send = () => d.server.call("send", { ...d.bo, draftID: d.draftID })
    const [a, b] = await Promise.all(sendFirst ? [send(), replace()] : [replace(), send()])
    const sent = sendFirst ? "d!og" : "!cat"
    expect(d.prompts).toEqual([`Room summary from Bo\n${sent}`])
    expect((await d.snapshot()).text).toBe(sent)
    if (sendFirst) expect(b).toMatchObject({ type: "draft_sent" })
    else expect(await replace()).toEqual({ ...(a as SummaryAck), replayed: true })
  }
})

test("invalid lists and an aggregate insert over 65,536 code points change nothing", async () => {
  await using d = await draft()
  const before = await d.update(d.ada, { version: "", diff: range(0, 0, "🦊ab") })
  const { version } = before
  const full = "🦊".repeat(65_536)
  const change = (diff: TextDiff[]) => d.update(d.bo, { version, diff, seq: 1 })
  const start = range(0, 2, "A")
  for (const invalid of [
    [],
    [start, range(1, 2, "")],
    [range(3, 0, "x"), start],
    [start, range(2, 3, "")],
    [start, range(3, -1, "x")],
    [start, range(2.5, 0, "")],
    [range(0, 0, "x"), range(1, 0, "")],
    [range(0, 1, "x"), range(2, 1, "")],
    [start, range(2, 0, "\ud800")],
    [start, range(2, 0, full)],
  ]) {
    expect(await change(invalid)).toMatchObject({ type: "invalid_update" })
    expect(await d.snapshot()).toEqual(before)
  }
  const ok = await change([start, range(2, 0, full.slice(2)), range(2, 2, "")])
  expect(ok.text).toBe(`A${full.slice(2)}`)
})

test("only a valid sequence number opts in to replay", async () => {
  await using d = await draft()
  const edit = { version: "", diff: range(0, 0, "A") }
  for (const seq of [undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, "1"]) {
    expect(await d.update(d.ada, { ...edit, seq, requestID: "id" })).toMatchObject({ type: "invalid_update" })
  }
  const summary = await d.update(d.ada, edit)
  expect(summary.text).toBe("A")
  expect(summary).not.toHaveProperty("replayed")
  expect(await d.update(d.ada, { ...edit, seq: 0 })).toMatchObject({ text: "AA", seq: 0, replayed: false })
})

test("gaps expire skipped numbers and simultaneous retries commit once", () =>
  hegel.testAsync(async (tc) => {
    const seq = tc.draw(gs.integers({ minValue: 2, maxValue: 100_000 }))
    const insert = tc.draw(point)
    await using d = await draft()
    const first = { version: "", diff: range(0, 0, "A"), seq: 0 }
    const original = await d.update(d.ada, first)
    const next = { version: original.version, diff: range(1, 0, insert), seq }
    const events = d.server.events.length
    const [saved, duplicate, changed] = await Promise.all([
      d.update(d.ada, next),
      d.update(d.ada, next),
      d.update(d.ada, { ...next, diff: range(1, 0, "!") }),
    ])
    expect(saved).toMatchObject({ seq, text: `A${insert}`, replayed: false })
    expect(duplicate).toEqual({ ...saved, replayed: true })
    expect(changed).toMatchObject({ type: "request_id_conflict" })
    const late = { version: saved.version, diff: range(0, 0, "?"), seq: seq - 1 }
    expect(await d.update(d.ada, late)).toMatchObject({ type: "request_expired" })
    expect(await d.update(d.ada, first)).toEqual({ ...original, replayed: true })
    expect((await d.snapshot()).text).toBe(`A${insert}`)
    expect(d.server.events).toHaveLength(events + 1)
  }))

test("sequence numbers belong to one draft and member and cover the base, condition and ranges", async () => {
  await using d = await draft()
  await d.update(d.ada, { version: "", diff: range(0, 0, ""), seq: 0 })
  const input = { version: "", diff: range(0, 0, "A"), seq: 1, requestID: "one" }
  const first = await d.update(d.ada, input)
  for (const change of [{ version: first.version }, { expectedVersion: "" }, { diff: range(0, 0, "B") }]) {
    expect(await d.update(d.ada, { ...input, ...change })).toMatchObject({ type: "request_id_conflict" })
  }
  expect(await d.update(d.ada, { ...input, update: first.update })).toMatchObject({ type: "version_mismatch" })
  expect(await d.update(d.ada, { ...input, requestID: "two" })).toEqual({ ...first, replayed: true })
  expect((await d.update(d.bo, input)).text).toBe("AA")
  expect((await d.update(d.ada, { ...input, seq: 2 })).text).toBe("AAA")
  await d.server.call("send", { ...d.ada, draftID: d.draftID })
  const next = (await d.server.call("open", d.ada)) as Summary
  expect(await d.update(d.ada, input)).toMatchObject({ type: "draft_sent" })
  expect(await d.update(d.ada, { ...input, draftID: next.draftID })).toMatchObject({ text: "A", replayed: false })
})

test("the next sequenced write keeps a departed seat's counter with its reply", async () => {
  await using d = await draft()
  const change = { version: "", diff: range(0, 0, ""), seq: 1 }
  await d.update(d.bo, change)
  await d.server.leave(d.bo)
  await d.update(d.ada, change)
  const stored = await d.server.storage.get(`summary/${d.ada.room}/`)
  expect(stored).toMatchObject({
    highest: { [d.ada.memberID]: 1, [d.bo.memberID]: 1 },
    recent: [
      { memberID: d.bo.memberID, seq: 1 },
      { memberID: d.ada.memberID, seq: 1 },
    ],
  })
})

test("Ada cannot reuse a sequence number for B after Bo evicts the reply for A", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), seq: 1 }
  const first = await d.update(d.ada, input)
  await d.noOps(first.version, 64)
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  const changed = { ...input, diff: range(0, 0, "B") }
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_expired" })
  expect(await d.snapshot()).toMatchObject({ text: "A", version: first.version })
})

test("evicted sequence numbers reject exact retries and changed edits", () =>
  hegel.testAsync(async (tc) => {
    const requestID = String(tc.draw(gs.integers({ minValue: 0, maxValue: 63 })))
    const insert = tc.draw(text)
    const count = tc.draw(gs.integers({ minValue: 64, maxValue: 319 }))
    await using d = await draft()
    const input = { version: "", diff: range(0, 0, insert), seq: 1, requestID }
    const first = await d.update(d.ada, input)
    await d.noOps(first.version, count)
    const before = await d.snapshot()
    const events = d.server.events.length
    for (const change of [{ diff: range(0, 0, `${insert}!`) }, { expectedVersion: "" }]) {
      expect(await d.update(d.ada, { ...input, ...change })).toMatchObject({ type: "request_expired" })
    }
    expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
    expect(await d.snapshot()).toEqual(before)
    expect(d.server.events).toHaveLength(events)
  }))

test("after 320 no-ops by Bo, Ada cannot reuse her sequence number for B or save on the empty base", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), seq: 1 }
  const first = await d.update(d.ada, input)
  await d.noOps(first.version, 320)
  const before = await d.snapshot()
  const events = d.server.events.length
  const changed = { ...input, diff: range(0, 0, "B") }
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, { ...changed, version: first.version })).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, { ...changed, seq: 2 })).toMatchObject({ type: "stale_base" })
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  expect(before.text).toBe("A")
  expect(await d.snapshot()).toEqual(before)
  expect(d.server.events).toHaveLength(events)
})

test("a missed condition still reserves its sequence number after 320 newer requests", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), seq: 1 }
  const first = await d.update(d.ada, input)
  const missed = { ...input, version: first.version, expectedVersion: "", seq: 2 }
  expect((await d.update(d.ada, missed)).committedVersion).toBeNull()
  await d.noOps(first.version, 319)
  expect(await d.update(d.ada, missed)).toMatchObject({ type: "request_expired" })
  const changed = { seq: 2, diff: range(1, 0, "B"), version: first.version }
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  await d.update(d.bo, { version: first.version, seq: 320, diff: range(0, 0, "") })
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, missed)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, { ...changed, seq: 3 })).toMatchObject({ text: "AB", replayed: false })
})

test("the last 64 identified replies include no-ops and missed conditions", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), seq: 1 }
  const first = await d.update(d.ada, input)
  const stale = { ...input, version: first.version, expectedVersion: "", seq: 2 }
  const missed = await d.update(d.ada, stale)
  expect(missed.committedVersion).toBeNull()
  await d.noOps(first.version, 62)
  expect(await d.update(d.ada, input)).toEqual({ ...first, replayed: true })
  await d.update(d.bo, { version: first.version, diff: range(1, 0, "B"), seq: 63 })
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, stale)).toEqual({ ...missed, replayed: true })
  expect((await d.snapshot()).text).toBe("AB")
  const sent = (await d.server.call("send", { ...d.bo, draftID: d.draftID })) as Summary
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, { ...input, seq: 3 })).toMatchObject({ type: "draft_sent" })
  expect(await d.snapshot()).toEqual(sent)
  expect(d.prompts).toEqual(["Room summary from Bo\nAB"])
})

test("the same save persists the ranges and the reply even if storage loses its acknowledgement", async () => {
  await using d = await draft()
  const { storage } = d.server
  const save = storage.set
  const input = { version: "", diff: [range(0, 0, "A"), range(0, 0, "B")], seq: 1, requestID: "save" }
  storage.set = async (key, value) => {
    await save(key, value)
    throw new Error("lost storage reply")
  }
  await expect(d.update(d.ada, input)).rejects.toThrow("lost storage reply")
  storage.set = save
  const saved = await d.snapshot()
  expect(saved.text).toBe("AB")
  await d.update(d.bo, { version: saved.version, diff: range(0, 0, "X") })
  expect(await d.update(d.ada, input)).toEqual({
    ...saved,
    seq: 1,
    requestID: "save",
    memberID: d.ada.memberID,
    committedVersion: 1,
    replayed: true,
  })
  expect((await d.snapshot()).text).toBe("XAB")
})

test("the horizon includes its oldest retained version and leaves legacy edits alone", async () => {
  await using d = await draft()
  const first = { version: "", diff: range(0, 0, "A"), seq: 1 }
  const a = await d.update(d.ada, first)
  const second = { version: a.version, diff: range(1, 0, "B"), seq: 0 }
  const b = await d.update(d.bo, second)
  const c = await d.update(d.bo, { version: b.version, diff: range(2, 0, "C"), seq: 1 })
  await d.noOps(c.version, 61, 1)
  const idle = { version: a.version, diff: range(0, 0, ""), seq: 2 }
  expect((await d.update(d.ada, idle)).text).toBe("ABC")
  expect(await d.update(d.bo, second)).toEqual({ ...b, replayed: true })
  const pending = { version: a.version, diff: range(0, 0, "X"), seq: 3 }
  expect(await d.update(d.ada, pending)).toMatchObject({ type: "stale_base" })
  expect(await d.update(d.ada, { ...pending, version: "unknown" })).toMatchObject({ type: "invalid_update" })
  const accepted = await d.update(d.ada, { ...pending, version: b.version })
  expect(accepted.text).toBe("XABC")
  const old = await d.update(d.ada, { version: a.version, diff: range(1, 0, "!") })
  expect(old.text).toContain("!")
  expect((await d.update(d.ada, { version: old.version, diff: range(0, 0, "Y") })).text).toBe(`Y${old.text}`)
})

test("the horizon and the evicting reply survive a lost storage acknowledgement together", async () => {
  await using d = await draft()
  const save = d.server.storage.set
  const first = { version: "", diff: range(0, 0, "A"), seq: 1 }
  const a = await d.update(d.ada, first)
  await d.noOps(a.version, 63)
  const next = { version: a.version, diff: range(1, 0, "B"), seq: 64 }
  d.server.storage.set = async () => {
    throw new Error("write failed")
  }
  await expect(d.update(d.bo, next)).rejects.toThrow("write failed")
  expect(await d.update(d.ada, first)).toEqual({ ...a, replayed: true })
  d.server.storage.set = async (key, value) => {
    await save(key, value)
    throw new Error("lost reply")
  }
  await expect(d.update(d.bo, next)).rejects.toThrow("lost reply")
  d.server.storage.set = save
  expect(await d.update(d.bo, next)).toMatchObject({ text: "AB", replayed: true })
  expect(await d.update(d.ada, { ...first, seq: 2 })).toMatchObject({ type: "stale_base" })
  expect(await d.update(d.ada, { ...first, version: a.version })).toMatchObject({ type: "request_expired" })
  expect((await d.snapshot()).text).toBe("AB")
})

test(
  "live draft operations stay fixed under decoding and restart",
  () =>
    hegel.testAsync(async (tc) => {
      const first = tc.draw(gs.sampledFrom(["legacy", "edit"]), "writes")
      const count = tc.draw(gs.integers({ minValue: 65, maxValue: 80 }), "edits")
      const action = gs.sampledFrom(["edit", "legacy", "no-op", "miss", "send", "rejoin", "restart"])
      await using d = await draft()
      const { room } = d.ada
      const seats = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")).get(room)
      const live = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")).live
      let draftID = d.draftID
      let version = ""
      let length = 0
      let highest: Record<string, number> = {}
      const replies: { memberID: string; seq: number; position: number }[] = []

      async function check() {
        const state = (await d.server.storage.get(`summary/${room}/`)) as State
        const retained = replies.slice(-64)
        const horizon = Math.max(0, length - 64, retained[0]?.position ?? 0)
        expect(state.version).toBe(length)
        expect(state.snapshot).toBe("x".repeat(length))
        expect(live.get(seats).horizon).toBe(horizon)
        expect(state.highest).toEqual(highest)
        expect(state.recent.map(({ memberID, seq, position }) => ({ memberID, seq, position }))).toEqual(retained)
        expect(live.get(seats).stored).toEqual(state)
        expect(decode(JSON.parse(JSON.stringify(state)))).toEqual({ stored: state, horizon })
      }

      async function restart() {
        const before = structuredClone(live.get(seats).stored)
        live.delete(seats)
        expect((await d.snapshot()).version).toBe(version)
        expect(live.get(seats).stored).toEqual(before)
        expect(live.get(seats).log).toEqual([])
      }

      async function write(seat: typeof d.ada, action: string) {
        const { memberID } = seat
        const insert = action === "no-op" ? "" : "x"
        const expectedVersion = action === "miss" ? "wrong" : undefined
        const seq = action === "legacy" ? undefined : (highest[memberID] ?? 0) + 1
        const ack = await d.update(seat, { draftID, version, diff: range(0, 0, insert), expectedVersion, seq })
        version = ack.version
        if (action === "edit" || action === "legacy") length++
        expect(ack.text).toBe("x".repeat(length))
        if (seq !== undefined) {
          expect(ack.committedVersion).toBe(action === "miss" ? null : length)
          highest[memberID] = seq
          replies.push({ memberID, seq, position: length })
        }
      }

      await check()
      // Cross the history limit before Send can open a new draft.
      for (let i = 0; i < count; i++) {
        await write(i % 2 ? d.bo : d.ada, first)
        await check()
      }
      await restart()
      const actions = tc.draw(
        gs.arrays(gs.record({ action, bo: gs.booleans() }), { minSize: 35, maxSize: 64 }),
        "steps",
      )
      for (const { action, bo } of actions) {
        const seat = bo ? d.bo : d.ada
        if (action === "restart") await restart()
        else if (action === "rejoin") {
          await d.server.leave(seat)
          await check()
          Object.assign(seat, await d.join(bo ? "Bo" : "Ada"))
        } else if (action === "send") {
          await d.server.call("send", { ...seat, draftID })
          await check()
          await restart()
          if (length) {
            const next = (await d.server.call("open", d.ada)) as Summary
            expect(next.draftID).not.toBe(draftID)
            draftID = next.draftID
            version = ""
            length = 0
            highest = {}
            replies.length = 0
          }
        } else await write(seat, action)
        await check()
      }
      await restart()
    }),
  60_000,
)
