import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { OpenCode } from "@opencode/client"
import { join, leave, type Presence, type Seat } from "../../src/presence.ts"
import {
  decodeSummaryRequestID,
  type Summary,
  type SummaryAck,
  summaryRequestID,
  type TextDiff,
  Together,
} from "../../src/rpc.ts"
import { type DecisionRequest, stageDecision } from "../../src/summary-draft.ts"
import { summaryStorage } from "../../src/summary-storage.ts"
import { commitRoom } from "./support/isolated-room.ts"
import { fakeStorage, freshRoom, startRoom } from "./support/room.ts"
import { records } from "./support/summary-records.ts"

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
    expect(rest).toEqual({ draftID: d.draftID, log: [], highest: { [memberID]: 10_000 * step }, horizon: 0 })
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

test("decision IDs accept only canonical draft, seat and sequence tuples (seed 29381)", () =>
  new hegel.Hegel((tc) => {
    const draftID = `draft,"${tc.draw(text)}`
    const memberID = `seat]${tc.draw(text)}`
    const seq = tc.draw(gs.integers({ minValue: 0, maxValue: Number.MAX_SAFE_INTEGER }))
    const id = summaryRequestID(draftID, memberID, seq)
    expect(id).toBe(JSON.stringify(["v2", draftID, memberID, seq]))
    expect(decodeSummaryRequestID(id)).toEqual({ draftID, memberID, seq })
    for (const invalid of [
      id.slice(1),
      ` ${id}`,
      id.replace('"v2"', '"v1"'),
      id.replace(/\]$/, ",null]"),
      '["v2","d","m",1.0]',
      '["v2","d","m","1"]',
      '["v2",1,"m",1]',
      '["v2","d","",1]',
      "null",
    ]) {
      expect(decodeSummaryRequestID(invalid)).toBeUndefined()
    }
    for (const bad of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
      expect(() => summaryRequestID(draftID, memberID, bad)).toThrow()
      expect(decodeSummaryRequestID(JSON.stringify(["v2", draftID, memberID, bad]))).toBeUndefined()
    }
  })
    .settings({ seed: 29381 })
    .runSync())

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

test("the next sequenced write drops counters for departed seats", async () => {
  await using d = await draft()
  const change = { version: "", diff: range(0, 0, ""), seq: 1 }
  await d.update(d.bo, change)
  await d.server.leave(d.bo)
  await d.update(d.ada, change)
  const stored = await d.server.storage.get(`summary/${d.ada.room}/`)
  expect(stored).toMatchObject({ highest: { [d.ada.memberID]: 1 } })
  expect(stored).not.toHaveProperty(`highest.${d.bo.memberID}`)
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
  const missed = { ...input, expectedVersion: "", seq: 2 }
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
  const stale = { ...input, expectedVersion: "", seq: 2 }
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
  const idle = { version: "", diff: range(0, 0, ""), seq: 2 }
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

for (const [kind, seed] of [
  ["fence", 19327],
  ["edit", 52801],
] as const) {
  test(`outcome race saves only the held ${kind} when resolve races admission (seed ${seed})`, () =>
    new hegel.Hegel(async (tc) => {
      using d = await commitRoom()
      const { ada, bo, room, storage } = d
      const { resolve, outcome, recover } = d.other.drafts
      const seq = tc.draw(gs.integers({ minValue: 1, maxValue: 1000 }), "sequence")
      const a = d.edit(ada, "", 0, tc.draw(point, "insert"), seq)
      const { set } = storage
      const held = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      storage.set = async (key, value) => {
        held.resolve()
        await release.promise
        await set(key, value)
      }
      const fenced = kind === "fence"
      const first = fenced ? resolve(ada, a) : d.commit(a)
      try {
        await Promise.race([
          held.promise,
          first.then(() => {
            throw new Error("Expected a held save")
          }),
        ])
        const reads = d.home.io.length
        const second = fenced ? d.commit(a) : resolve(ada, a)
        const lookup = outcome(bo, a.requestID)
        await Bun.sleep(0)
        expect(d.home.io).toHaveLength(reads)
        release.resolve()
        const decision = await (fenced ? first : second)
        const edit = await (fenced ? second : first)
        expect(edit).toMatchObject({ reply: { kind, replayed: fenced, text: fenced ? "" : a.diff.insert } })
        expect(decision).toEqual(await lookup)
        const { suffix, retry, head } = await recover(room)
        expect(suffix.map((r) => r.kind)).toEqual(["create", kind])
        expect(decision).toMatchObject({ status: "record", proof: suffix[1] })
        expect(head).toMatchObject({ offset: 2, order: fenced ? 0 : 1, count: fenced ? 0 : 1 })
        expect(retry.highestV2).toEqual({ [ada.memberID]: seq })
        expect(retry.recent).toHaveLength(1)
        expect(d.other.io).toEqual([])
      } finally {
        release.resolve()
        storage.set = set
      }
    })
      .settings({ seed, testCases: 16 })
      .run())
}

test("outcome after a lost seat fences the departed key without consuming the new seat's sequence", async () => {
  using d = await commitRoom()
  const { ada, bo, room } = d
  const { resolve, outcome, recover } = d.other.drafts
  const prior = d.edit(ada, "", 0, "", 0)
  expect(await d.commit(prior)).toMatchObject({ reply: { kind: "noop", committedVersion: 0 } })
  const a = d.edit(ada, "", 0, "A")
  const before = d.bytes()
  expect(await resolve(bo, a)).toBe("invalid_update")
  expect(d.bytes()).toBe(before)
  expect(leave(d.presence, ada)).toBe(true)
  const next = d.join()
  expect(await resolve(next, prior)).toMatchObject({ status: "record", proof: { kind: "noop", offset: 2 } })
  expect(d.bytes()).toBe(before)
  const fence = await resolve(next, a)
  expect(fence).toMatchObject({
    status: "record",
    proof: { kind: "fence", seat: ada.memberID, writer: { memberID: next.memberID }, result: "fenced" },
  })
  const saved = d.bytes()
  expect(saved).not.toContain(ada.secret)
  expect(saved).not.toContain(next.secret)
  expect(await outcome(bo, a.requestID)).toEqual(fence)
  expect(await resolve(next, a)).toEqual(fence)
  expect(await d.commit(a)).toBe("not_member")
  expect(d.bytes()).toBe(saved)
  expect(await d.commit(d.edit(next, "", 0, "B"))).toMatchObject({ reply: { text: "B", replayed: false } })
  expect((await recover(room)).retry.highestV2).toEqual({ [ada.memberID]: 1, [next.memberID]: 1 })
})

test("outcome after a lost fence acknowledgement survives reload and rejects delayed or changed inputs", async () => {
  using d = await commitRoom()
  const { ada, storage } = d
  const { outcome, resolve } = d.other.drafts
  const a = d.edit(ada, "", 0, "A", 7)
  const { set } = storage
  storage.set = async (key, value) => {
    await set(key, value)
    throw new Error("lost acknowledgement")
  }
  await expect(resolve(ada, a)).rejects.toThrow("lost acknowledgement")
  storage.set = set
  const saved = d.bytes()
  d.home.start()
  const proof = await outcome(ada, a.requestID)
  expect(proof).toMatchObject({ status: "record", proof: { kind: "fence", offset: 2, result: "fenced" } })
  expect(await resolve(ada, a)).toEqual(proof)
  expect(await d.commit(a)).toMatchObject({ reply: { replayed: true, result: "fenced", text: "" } })
  const changed = { ...a, expectedVersion: "" }
  expect(await resolve(ada, changed)).toBe("request_id_conflict")
  expect(await d.commit(changed)).toBe("request_id_conflict")
  const skipped = d.edit(ada, "", 0, "A", 6)
  expect(await d.commit(skipped)).toBe("request_expired")
  expect(await resolve(ada, skipped)).toMatchObject({
    status: "unknown",
    admission: "impossible",
    barrier: { streamID: "stream", offset: 2, order: 0 },
  })
  expect(d.bytes()).toBe(saved)
})

test("outcome and resolve reject invalid credentials, expired callers and mismatched identities", async () => {
  using d = await commitRoom()
  const { ada, bo, draftID, storage } = d
  const { outcome, resolve } = d.other.drafts
  const a = d.edit(ada, "", 0, "A")
  const before = d.bytes()
  const wrong = { ...ada, secret: bo.secret }
  const reads = d.home.io.length
  expect(await outcome(wrong, a.requestID)).toBe("not_member")
  expect(await resolve(wrong, a)).toBe("not_member")
  expect(d.home.io).toHaveLength(reads)
  expect(await outcome(ada, ` ${a.requestID}`)).toBe("invalid_update")
  const mismatch = { ...a, seq: 2 }
  expect(await outcome(ada, mismatch)).toBe("invalid_update")
  expect(await outcome(ada, { protocol: "v2", draftID, memberID: ada.memberID, seq: -1 })).toBe("invalid_update")
  for (const changed of [{ seq: 2 }, { room: "other" }, { draftID: "other" }, { memberID: bo.memberID }])
    expect(await resolve(ada, { ...a, ...changed })).toBe("invalid_update")
  const { get } = storage
  storage.get = async (key) => {
    d.clock.now = 15_000
    return get(key)
  }
  expect(await resolve(ada, a)).toBe("not_member")
  expect(await outcome(ada, a.requestID)).toBe("not_member")
  expect(d.bytes()).toBe(before)
})

async function decisions() {
  const room = freshRoom()
  const storage = fakeStorage()
  const store = summaryStorage(storage, room, "home")
  const { create } = records(room)
  const { retry } = await store.initialize(create.streamID)
  await store.append([create], retry)
  const seats: Presence = new Map()
  const ada = join(seats, room, "Ada", 0)
  const bo = join(seats, room, "Bo", 0)
  function key(seat: Seat, seq: number) {
    const { memberID } = seat.member
    const { draftID } = create
    return {
      room,
      memberID,
      draftID,
      protocol: "v2" as const,
      seq,
      requestID: summaryRequestID(draftID, memberID, seq),
    }
  }
  function update(seat: Seat, seq: number, version: string, diff: TextDiff | TextDiff[]) {
    return { ...key(seat, seq), method: "update" as const, version, diff }
  }
  async function stage(seat: Seat, request: DecisionRequest, mode: "submit" | "fence" = "submit") {
    return stageDecision(await store.read(), seat, "live", request, [seat.member], mode)
  }
  async function save(seat: Seat, request: DecisionRequest, mode: "submit" | "fence" = "submit") {
    const staged = await stage(seat, request, mode)
    if (typeof staged === "string" || !staged.record)
      throw new Error(`Expected fresh decision: ${JSON.stringify(staged)}`)
    await store.append([staged.record], staged.retry)
    if (!("seq" in staged.reply)) throw new Error("Expected a sequenced reply")
    return { ...staged, reply: staged.reply }
  }
  return { storage, store, room, ada, bo, seats, key, update, stage, save }
}

test("decision retries bind method, base, condition and normalized ranges after Send (seed 61283)", () =>
  new hegel.Hegel(async (tc) => {
    const { base, diff, result, committedVersion } = tc.draw(edit, "ranges")
    const seq = tc.draw(gs.integers({ minValue: 2, maxValue: 1000 }), "sequence")
    const { ada, bo, key, update, stage, save, store } = await decisions()
    const first = update(ada, 0, "", range(0, 0, base))
    const a = await save(ada, first)
    const version = a.record.version
    const request = { ...update(ada, seq, version, diff), expectedVersion: version }
    const b = await save(ada, request)
    expect(b.reply).toMatchObject({ text: result, committedVersion, replayed: false })
    expect(b.record).toMatchObject({
      seat: ada.member.memberID,
      method: "update",
      base: version,
      condition: version,
      seq,
      requestID: request.requestID,
      previousVersion: version,
      version: b.reply.version,
      count: committedVersion,
    })
    expect(JSON.stringify(await store.read())).not.toContain(ada.secret)
    const c = await save(bo, update(bo, 0, b.reply.version, range(0, 0, "!")))
    const send = { ...key(ada, seq + 1), method: "send" as const, expectedVersion: c.reply.version }
    const frozen = await save(ada, send)
    expect(frozen.record.kind).toBe("freeze")
    const saved = await store.read()
    expect(saved.head.send).toMatchObject({ status: "frozen", text: `!${result}`, freeze: frozen.record })
    expect(await stage(ada, send)).toEqual({ reply: { ...frozen.reply, replayed: true } })
    expect(await stage(ada, { ...first, diff: [range(0, 0, base)] })).toEqual({ reply: { ...a.reply, replayed: true } })
    expect(await stage(ada, request)).toEqual({ reply: { ...b.reply, replayed: true } })
    for (const changed of [
      { ...request, version: "other" },
      { ...request, expectedVersion: undefined },
      { ...request, diff: [...diff, range(0, 0, "?")] },
      { ...key(ada, seq), method: "send" as const },
      { ...send, expectedVersion: "" },
    ])
      expect(await stage(ada, changed)).toBe("request_id_conflict")
    for (const change of [
      { draftID: "other" },
      { memberID: bo.member.memberID },
      { seq: 0 },
      { requestID: ` ${request.requestID}` },
    ])
      expect(await stage(ada, { ...request, ...change })).toBe("invalid_update")
    expect(await stage(ada, update(ada, seq - 1, "", diff))).toBe("request_expired")
    expect(await stage(ada, update(ada, seq + 2, "", diff))).toBe("draft_sent")
    expect(await store.read()).toEqual(saved)
  })
    .settings({ seed: 61283 })
    .run())

test("decision refusals, zero-count no-ops and fences reserve one sequence across update and Send", async () => {
  const { ada, key, update, save, store, stage } = await decisions()
  const empty = { ...key(ada, 0), method: "send" as const, expectedVersion: "" }
  const rejected = await save(ada, empty)
  expect(rejected.record).toMatchObject({ kind: "reject", result: "empty_draft" })
  expect(await stage(ada, update(ada, 0, "", range(0, 0, "A")))).toBe("request_id_conflict")
  const noop = await save(ada, update(ada, 1, "", range(0, 0, "")))
  expect(noop.reply).toMatchObject({ committedVersion: 0, kind: "noop" })
  const invalid = await save(ada, update(ada, 2, "", range(1, 0, "X")))
  expect(invalid.record).toMatchObject({ kind: "reject", result: "invalid_update" })
  const missed = await save(ada, { ...update(ada, 3, "", range(0, 0, "X")), expectedVersion: "other" })
  expect(missed.reply).toMatchObject({ committedVersion: null, kind: "condition" })
  const missing = await save(ada, update(ada, 4, "", []))
  expect(missing.record).toMatchObject({ kind: "reject", result: "invalid_update" })
  const request = update(ada, 5, "", range(0, 0, "X"))
  const fence = await save(ada, request, "fence")
  expect(fence.record).toMatchObject({ kind: "fence", result: "fenced", method: "resolve" })
  expect(await stage(ada, request)).toEqual({ reply: { ...fence.reply, replayed: true } })
  expect(await stage(ada, { ...request, diff: range(0, 0, "Y") })).toBe("request_id_conflict")
  expect(await stage(ada, empty)).toEqual({ reply: { ...rejected.reply, replayed: true } })
  const { head, retry } = await store.read()
  expect(head).toMatchObject({ offset: 7, order: 0, count: 0, version: "", log: [], send: null })
  expect(retry.recent).toHaveLength(6)
  expect(retry.highestV2).toEqual({ [ada.member.memberID]: 5 })
})

test(
  "decision 64/65 saves record, effect, reply, ceilings and horizon together or advances none (seed 48157)",
  () =>
    new hegel.Hegel(async (tc) => {
      const insert = tc.draw(point, "insert")
      const step = tc.draw(gs.integers({ minValue: 1, maxValue: 100 }), "sequence step")
      const { room, storage, store, ada, bo, seats, update, save, stage } = await decisions()
      const first = update(ada, 0, "", range(0, 0, "A"))
      const a = await save(ada, first)
      const second = { ...first, protocol: "v1" as const, version: a.reply.version, diff: range(1, 0, "B") }
      const b = await save(ada, second)
      expect(b.reply).toMatchObject({ text: "AB", requestID: first.requestID })
      expect(await stage(ada, { ...second, requestID: "changed" })).toEqual({ reply: { ...b.reply, replayed: true } })
      const { version } = b.reply
      const kinds = tc.draw(
        gs.arrays(gs.sampledFrom(["reject", "noop", "condition", "fence"] as const), { minSize: 1, maxSize: 8 }),
      )
      for (let i = 1; i <= 62; i++) {
        const kind = kinds[i % kinds.length]
        const request = update(bo, i * step, version, range(kind === "reject" ? 3 : 0, 0, ""))
        const staged = await save(
          bo,
          { ...request, expectedVersion: kind === "condition" ? "" : version },
          kind === "fence" ? "fence" : "submit",
        )
        expect(staged.record.kind).toBe(kind)
      }
      const before = await store.read()
      expect(before.head).toMatchObject({ offset: 65, order: 2, count: 2, version })
      expect(before.retry.recent).toHaveLength(64)
      expect(before.retry.horizon).toBe(0)
      expect(before.retry.highestV2).toEqual({ [first.memberID]: 0, [bo.member.memberID]: 62 * step })
      expect(await stage(ada, first)).toEqual({ reply: { ...a.reply, replayed: true } })
      expect(seats.get(room)?.delete(first.memberID)).toBe(true)
      const last = update(bo, 63 * step, version, range(2, 0, insert))
      const candidate = stageDecision(before, bo, "live", last, [bo.member])
      expect(candidate).toMatchObject({ record: { kind: "edit" }, retry: { horizon: 2 } })
      expect(before).toEqual(await store.read())
      const { set } = storage
      const bytes = JSON.stringify([...storage.data])
      storage.set = async () => {
        throw new Error("write failed")
      }
      await expect(save(bo, last)).rejects.toThrow("write failed")
      expect(JSON.stringify([...storage.data])).toBe(bytes)
      expect(await store.read()).toEqual(before)
      storage.set = async (key, value) => {
        await set(key, JSON.parse(JSON.stringify(value)))
        throw new Error("lost acknowledgement")
      }
      await expect(save(bo, last)).rejects.toThrow("lost acknowledgement")
      const after = await summaryStorage(storage, room, "home").read()
      expect(after.generation).toBe(before.generation + 1)
      const record = after.suffix.at(-1)
      expect(record).toMatchObject({
        offset: 66,
        order: 3,
        count: 3,
        ranges: [last.diff],
        requestID: last.requestID,
        kind: "edit",
      })
      if (!record?.delta) throw new Error("Missing edit")
      expect(after.head.log).toEqual([...before.head.log, record.delta])
      expect(after.retry.highestV2).toEqual({ [first.memberID]: 0, [last.memberID]: 63 * step })
      expect(after.retry.highest).toEqual({ [first.memberID]: 0 })
      expect(after.retry.horizon).toBe(2)
      expect(after.retry.recent).toHaveLength(64)
      expect(after.retry.recent.slice(0, -1)).toEqual(before.retry.recent.slice(1))
      expect(after.retry.recent.at(-1)).toMatchObject({
        requestID: last.requestID,
        logLength: 3,
        hash: record.fingerprint,
      })
      expect(stageDecision(after, ada, "later", first, [])).toEqual({ historical: after.suffix[1] })
      expect(stageDecision(after, ada, "later", { ...first, expectedVersion: "" }, [])).toBe("request_id_conflict")
      expect(await stage(bo, last)).toMatchObject({
        reply: { text: `AB${insert}`, replayed: true, offset: 66, committedVersion: 3 },
      })
      expect(await stage(bo, update(bo, 64 * step, a.reply.version, range(0, 0, "")))).toMatchObject({
        record: { kind: "reject", result: "stale_base" },
      })
      expect(await stage(bo, update(bo, 64 * step, version, range(0, 0, "")))).toMatchObject({
        record: { kind: "noop" },
      })
      expect(await store.read()).toEqual(after)
    })
      .settings({ seed: 48157, testCases: 8 })
      .run(),
  15000,
)

test("decision staging preserves legacy edit hashes without using a reply slot", async () => {
  const { ada, store, stage, key } = await decisions()
  const { draftID, memberID, room } = key(ada, 0)
  const request = {
    protocol: "v1" as const,
    method: "update" as const,
    room,
    memberID,
    draftID,
    version: "",
    diff: range(0, 0, "A"),
  }
  const staged = await stage(ada, request)
  if (typeof staged === "string" || !staged.record || "seq" in staged.reply) throw new Error("Expected legacy edit")
  const saved = await store.append([staged.record], staged.retry)
  expect(saved.retry).toEqual({ highest: {}, recent: [], horizon: 0 })
  expect(await stage(ada, request)).toEqual({ reply: staged.reply })
  expect(await stage(ada, { ...request, requestID: "label" })).toBe("invalid_update")
  expect(await stage(ada, { ...request, seq: 0 })).toMatchObject({ record: { kind: "edit" }, reply: { text: "AA" } })
})

type OutcomeRoom = Awaited<ReturnType<typeof commitRoom>>

async function both(d: OutcomeRoom, key: ReturnType<OutcomeRoom["request"]>) {
  const { protocol, draftID, memberID, seq, requestID } = key
  const { outcome } = d.other.drafts
  const byID = await outcome(d.bo, requestID)
  expect(await outcome(d.bo, { protocol, draftID, memberID, seq })).toEqual(byID)
  return byID
}

async function legacyEdits(d: OutcomeRoom, draftID: string, version: string) {
  for (let i = 0; i < 256; i++) {
    const edit = { ...d.bo, draftID, protocol: "v1", method: "update", version, diff: range(0, 0, "x") } as const
    const next = await d.commit(edit)
    if (typeof next === "string" || !next.record || next.record.kind !== "edit") throw new Error("Expected edit")
    version = next.record.version
  }
}

test("outcome by both keys with both copies, only a reply after 256 legacy edits, then neither after 64 no-ops", async () => {
  using d = await commitRoom()
  const { ada, bo, draftID, room } = d
  const a = d.edit(ada, "", 0, "A")
  const { recover, resolve } = d.other.drafts
  expect(await both(d, a)).toEqual({ status: "unknown" })
  const first = await d.commit(a)
  if (typeof first === "string" || !first.record) throw new Error("Missing edit")
  const { record, reply } = first
  if (!("seq" in reply)) throw new Error("Missing sequenced reply")
  expect(await both(d, a)).toEqual({ status: "record", proof: record })
  await legacyEdits(d, draftID, record.version)
  const { head, suffix, retry } = await recover(room)
  expect(head).toMatchObject({ offset: 258, order: 257 })
  expect(suffix.every((r) => r.protocol === "v1" && r.kind === "edit")).toBe(true)
  expect(retry.recent).toHaveLength(1)
  const historic = await both(d, a)
  expect(historic).toMatchObject({
    status: "historical",
    proof: {
      room,
      draftID,
      seat: ada.memberID,
      seq: 1,
      requestID: a.requestID,
      protocol: "v2",
      method: "update",
      streamID: "stream",
      offset: 2,
      order: 1,
      version: record.version,
      count: 1,
      kind: "edit",
      fingerprint: record.fingerprint,
      result: { committedVersion: 1 },
    },
  })
  expect(await resolve(ada, a)).toEqual(historic)
  expect(await d.commit(a)).toEqual({ reply: { ...reply, replayed: true } })
  const changed = { ...a, expectedVersion: "changed" }
  expect(await d.commit(changed)).toBe("request_id_conflict")
  for (let i = 1; i <= 64; i++)
    expect(await d.commit(d.edit(bo, head.version ?? "", 0, "", i))).toMatchObject({ reply: { kind: "noop" } })
  const bytes = d.bytes()
  expect(await both(d, a)).toEqual({ status: "unknown" })
  expect(await d.commit(a)).toBe("request_expired")
  expect(await d.commit(changed)).toBe("request_expired")
  expect(await resolve(ada, a)).toMatchObject({
    status: "unknown",
    admission: "impossible",
    barrier: { streamID: "stream", offset: 322, order: 257 },
  })
  expect(d.bytes()).toBe(bytes)
}, 60000)

test(
  "outcome by both keys ignores colliding legacy labels before admission and with only the record after 64 no-ops (seed 70139)",
  () =>
    new hegel.Hegel(async (tc) => {
      using d = await commitRoom()
      const { ada, bo, room } = d
      const seq = tc.draw(gs.integers({ minValue: 0, maxValue: 999 }), "sequence")
      const a = d.edit(ada, "", 0, tc.draw(point, "insert"), seq)
      const legacy = { ...a, protocol: "v1" as const, diff: range(0, 0, "") }
      expect(await d.commit(legacy)).toMatchObject({ reply: { committedVersion: 0, requestID: a.requestID } })
      expect(await both(d, a)).toEqual({ status: "unknown" })
      const first = await d.commit(a)
      if (typeof first === "string" || !first.record) throw new Error("Missing edit")
      const { record } = first
      for (let i = 1; i <= 64; i++) {
        const noop = { ...legacy, ...bo, seq: i, version: record.version }
        expect(await d.commit(noop)).toMatchObject({ record: { kind: "noop" } })
      }
      const { retry } = await d.other.drafts.recover(room)
      expect(retry.recent).toHaveLength(64)
      const saved = d.bytes()
      expect(await both(d, a)).toEqual({ status: "record", proof: record })
      expect(await d.other.drafts.resolve(ada, a)).toEqual({ status: "record", proof: record })
      expect(await d.commit(a)).toEqual({ historical: record })
      expect(await d.commit({ ...a, diff: range(0, 0, "?changed") })).toBe("request_id_conflict")
      expect(d.bytes()).toBe(saved)
    })
      .settings({ seed: 70139, testCases: 5 })
      .run(),
  15000,
)

test("outcome follows Send through close and replacement while old edits and delayed requests stay in their draft", async () => {
  using d = await commitRoom()
  const { ada, bo, room, commit } = d
  const { recover, append, resolve } = d.other.drafts
  const a = d.edit(ada, "", 0, "A")
  const send = { ...d.request(ada, 2), method: "send" as const }
  const delayed = d.edit(ada, "", 0, "B", 3)
  await commit(a)
  await commit(send)
  const { suffix, retry } = await recover(room)
  const freeze = suffix[2]
  async function blocked(offset: number) {
    const before = d.bytes()
    expect(await resolve(ada, delayed)).toMatchObject({
      status: "unknown",
      admission: "impossible",
      barrier: { streamID: "stream", order: 1, offset },
    })
    expect(await commit(delayed)).toBe("draft_sent")
    expect(d.bytes()).toBe(before)
  }
  expect(await both(d, send)).toEqual({ status: "record", proof: { ...freeze, sendStatus: "frozen" } })
  await blocked(3)
  const attempt = { ...freeze, kind: "attempt" as const, offset: 4, result: null }
  await append(room, [attempt], retry)
  expect(await both(d, send)).toEqual({ status: "record", proof: { ...freeze, sendStatus: "attempted" } })
  await append(room, [{ ...attempt, kind: "close", offset: 5, result: "delivery_unknown" }], retry)
  const closed = await recover(room)
  expect(closed.suffix.at(-1)).toMatchObject({ kind: "close", freeze })
  expect(closed.retry.recent.at(-1)).toMatchObject({ sendStatus: "delivery_unknown" })
  expect(await commit(send)).toMatchObject({ reply: { replayed: true, offset: 3, sendStatus: "delivery_unknown" } })
  await blocked(5)
  const opened = await d.open(bo)
  if (typeof opened === "string" || !opened.reply) throw new Error("Missing successor")
  const { draftID } = opened.reply
  expect(draftID).not.toBe(a.draftID)
  await blocked(6)
  const before = d.bytes()
  expect(await commit(a)).toEqual({ historical: suffix[1] })
  expect(await commit({ ...a, expectedVersion: "" })).toBe("request_id_conflict")
  expect(await both(d, a)).toEqual({ status: "record", proof: suffix[1] })
  const proof = { ...freeze, sendStatus: "delivery_unknown" } as const
  expect(await both(d, send)).toEqual({ status: "record", proof })
  expect(await commit(send)).toEqual({ historical: proof })
  expect(d.bytes()).toBe(before)
  for (let seq = 1; seq <= 256; seq++) {
    const noop = { ...d.edit(ada, "", 0, "", seq), draftID, requestID: summaryRequestID(draftID, ada.memberID, seq) }
    expect(await commit(noop)).toMatchObject({ reply: { kind: "noop", replayed: false } })
  }
  d.home.start()
  const saved = d.bytes()
  expect(await both(d, a)).toEqual({ status: "unknown" })
  expect(await commit(a)).toBe("draft_sent")
  expect(await resolve(ada, a)).toMatchObject({ status: "unknown", barrier: { offset: 262 } })
  expect(await both(d, send)).toEqual({ status: "historical", proof })
  expect(await resolve(ada, send)).toEqual(await both(d, send))
  expect(await commit(send)).toEqual({ historical: proof })
  expect(await commit({ ...send, expectedVersion: "" })).toBe("request_id_conflict")
  expect(d.bytes()).toBe(saved)
}, 15000)
