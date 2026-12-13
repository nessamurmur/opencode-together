import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { OpenCode } from "@opencode/client"
import { saveSummaryEdit, Together } from "opencode-together/summary"
import type { Summary, SummaryAck, TextDiff } from "../../src/rpc.ts"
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
    ada,
    bo,
    draftID,
    prompts,
    update,
    async noOps(version: string, count: number) {
      for (let i = 0; i < count; i++) {
        const ack = await update(bo, { version, diff: range(0, 0, ""), requestID: String(i) })
        expect(ack.committedVersion).toBe(version)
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
    expect(drafts.evicted?.get(seats.get(memberID))?.ids.size ?? 0).toBe(0)
    expect(drafts.editors.get(room).size).toBe(1)
    expect(d.server.storage.data.size).toBe(1)
    expect(await d.server.storage.get(`summary/${room}/`)).toEqual(stored)
    expect(stored.log).toHaveLength(0)
    expect(stored.highest).toEqual({ [memberID]: 10_000 * step })
    expect(stored.recent.map((reply: { seq: number }) => reply.seq)).toEqual(
      Array.from({ length: 64 }, (_, i) => (9_937 + i) * step),
    )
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
  return { base: base + tail, result: result + tail, diff }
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
    const batch = () => d.update(d.ada, { ...guard, diff, requestID: "batch" })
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
      const merged = await d.update(d.ada, { version, diff, requestID: "merge" })
      expect(merged.text).toContain(insert)
      expect(merged.text.replace(insert, "")).toBe(result)
      expect((await d.snapshot()).text).toBe(merged.text)
    }
  }))

function roomClient(d: Awaited<ReturnType<typeof draft>>, drop?: (ack: SummaryAck) => void) {
  let attempts = 0
  return OpenCode.make({
    baseUrl: "file:///",
    fetch: (async (url, init) => {
      const { input } = JSON.parse(String(init?.body))
      const method = String(url).endsWith("/snapshot") ? "snapshot" : "update"
      const output = await d.server.call(method, input)
      if (drop && method === "update") {
        if (++attempts === 1) {
          drop(output as SummaryAck)
          throw new Error("lost reply")
        }
        if (attempts === 2) return new Response(null, { status: 503 })
      }
      if (output && typeof output === "object" && "type" in output)
        return Response.json({ _tag: "RpcError", ...output }, { status: 400 })
      return Response.json({ output })
    }) as typeof fetch,
  }).rpc(Together)
}

test("retry after a lost reply and HTTP 503 recovers the original commit once", () =>
  hegel.testAsync(async (tc) => {
    const { base, diff, result } = tc.draw(edit, "edit")
    const prefixes = tc.draw(gs.arrays(point, { minSize: 2, maxSize: 4 }), "teammate edits")
    await using d = await draft()
    const { version } = await d.update(d.ada, { version: "", diff: range(0, 0, base) })
    const input = { ...d.ada, draftID: d.draftID, version, diff, requestID: "save" }
    let original: SummaryAck | undefined
    const rpc = roomClient(d, (ack) => {
      original = ack
    })
    await expect(rpc.update(input)).rejects.toMatchObject({ reason: "Transport" })
    expect(original?.text).toBe(result)
    expect(original).toMatchObject({ requestID: "save", committedVersion: original?.version, replayed: false })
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
      const { base, diff, result } = tc.draw(edit, "edit")
      const prefix = `!${tc.draw(point)}`
      const count = tc.draw(gs.integers({ minValue: 320, maxValue: 400 }))
      await using d = await draft()
      const before = await d.update(d.ada, { version: "", diff: range(0, 0, base) })
      let original: SummaryAck | undefined
      const rpc = roomClient(d, (ack) => {
        original = ack
      })
      const request = { diff, requestID: "lost" }
      const save = () => saveSummaryEdit(rpc, d.ada, before, request)
      await expect(save()).rejects.toMatchObject({ reason: "Transport" })
      const saved = await d.snapshot()
      expect(original).toMatchObject({ text: result, committedVersion: saved.version, replayed: false })
      expect(saved.text).toBe(result)
      let version = saved.version
      for (let i = 0; i < count; i++) {
        const ack = await d.update(d.bo, { version, diff: range(0, 0, prefix), requestID: String(i) })
        version = ack.version
      }
      const latest = await d.snapshot()
      expect(latest.text).toBe(prefix.repeat(count) + result)
      const events = d.server.events.length
      await expect(save()).rejects.toMatchObject({ cause: { status: 503 } })
      expect(await save()).toEqual({ status: "request_expired", summary: latest })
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
        requestID,
        version: initial.version,
        diff: range(0, 0, insert),
        expectedVersion: conditional ? "" : undefined,
      }
      const first = await d.update(d.ada, original)
      expect(first.committedVersion).toBe(conditional ? null : first.version)
      await d.noOps(first.version, count)
      const latest = await d.update(d.bo, { version: first.version, diff: range(0, 0, "!"), requestID: "more" })
      const before = await d.snapshot()
      const events = d.server.events.length
      for (const version of ["", initial.version, first.version, latest.version]) {
        const change = { version, requestID, diff: range(0, 0, `${insert}?`) }
        expect(await d.update(d.ada, change)).toMatchObject({ type: "request_id_conflict" })
      }
      expect(await d.update(d.ada, original)).toMatchObject({ type: "request_expired" })
      expect(await d.snapshot()).toEqual(before)
      expect(d.server.events).toHaveLength(events)
    }),
  20_000,
)

test("an offline edit rebases onto the snapshot without deleting a teammate's insert", () =>
  hegel.testAsync(async (tc) => {
    const { base, diff, result } = tc.draw(edit, "offline edit")
    const position = tc.draw(gs.integers({ minValue: 0, maxValue: [...base].length }))
    const offset = [...base].slice(0, position).join("").length
    await using d = await draft()
    const before = await d.update(d.ada, { version: "", diff: range(0, 0, base) })
    const after = await d.update(d.bo, { version: before.version, diff: range(offset, 0, "!"), requestID: "first" })
    await d.noOps(after.version, 64)
    const rpc = roomClient(d)
    const request = { diff, requestID: "offline" }
    const latest = await d.snapshot()
    const response = await saveSummaryEdit(rpc, d.ada, before, request)
    expect(response.status).toBe("stale_base")
    expect(response.summary).toEqual(latest)
    expect(await d.snapshot()).toEqual(latest)
    if (response.status !== "stale_base") throw new Error("Missing rebased edit")
    const retry = () => saveSummaryEdit(rpc, d.ada, response.summary, response.pending)
    const saved = await retry()
    expect(saved).toMatchObject({ status: "acknowledged", summary: { requestID: "offline", replayed: false } })
    expect(saved.summary.text).toContain("!")
    expect(saved.summary.text.replace("!", "")).toBe(result)
    expect(await retry()).toMatchObject({ summary: { text: saved.summary.text, replayed: true } })
    expect((await d.snapshot()).text).toBe(saved.summary.text)
  }))

test("lost A, a teammate's X prefix and then B save XAB", async () => {
  await using d = await draft()
  const pending = { version: "", diff: range(0, 0, "A"), requestID: "a" }
  await d.update(d.ada, pending)
  const saved = await d.snapshot()
  await d.update(d.bo, { version: saved.version, diff: range(0, 0, "X") })
  await d.server.call("open", d.bo)
  const ack = await d.update(d.ada, { ...pending, diff: [pending.diff] })
  expect(ack).toEqual({ ...saved, committedVersion: saved.version, requestID: "a", replayed: true })
  const next = await d.update(d.ada, { version: ack.committedVersion, diff: range(1, 0, "B"), requestID: "b" })
  expect(next.text).toBe("XAB")
})

test("Send sees the whole replacement across a teammate's insert or none of it", async () => {
  for (const sendFirst of [true, false]) {
    await using d = await draft()
    const dog = await d.update(d.ada, { version: "", diff: range(0, 0, "dog") })
    const { version } = await d.update(d.bo, { version: dog.version, diff: range(1, 0, "!") })
    const edit = { version, diff: [range(0, 1, ""), range(2, 2, "cat")], requestID: "replace" }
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
  const change = (diff: TextDiff[]) => d.update(d.bo, { version, diff, requestID: "edit" })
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

test("request IDs belong to one draft and member and cover the base, condition and ranges", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), requestID: "one" }
  const first = await d.update(d.ada, input)
  for (const change of [{ version: first.version }, { expectedVersion: "" }, { diff: range(0, 0, "B") }]) {
    expect(await d.update(d.ada, { ...input, ...change })).toMatchObject({ type: "request_id_conflict" })
  }
  expect(await d.update(d.ada, { ...input, update: first.update })).toMatchObject({ type: "version_mismatch" })
  expect((await d.update(d.bo, input)).text).toBe("AA")
  expect((await d.update(d.ada, { ...input, requestID: "two" })).text).toBe("AAA")
  await d.server.call("send", { ...d.ada, draftID: d.draftID })
  const next = (await d.server.call("open", d.ada)) as Summary
  expect(await d.update(d.ada, input)).toMatchObject({ type: "draft_sent" })
  expect(await d.update(d.ada, { ...input, draftID: next.draftID })).toMatchObject({ text: "A", replayed: false })
})

test("Ada cannot reuse an ID for B after Bo evicts the reply for A", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), requestID: "save" }
  const first = await d.update(d.ada, input)
  await d.noOps(first.version, 64)
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  const changed = { ...input, diff: range(0, 0, "B") }
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_id_conflict" })
  expect(await d.snapshot()).toMatchObject({ text: "A", version: first.version })
})

test("evicted request IDs distinguish exact retries from changed edits", () =>
  hegel.testAsync(async (tc) => {
    const requestID = String(tc.draw(gs.integers({ minValue: 0, maxValue: 63 })))
    const insert = tc.draw(text)
    const count = tc.draw(gs.integers({ minValue: 64, maxValue: 319 }))
    await using d = await draft()
    const input = { version: "", diff: range(0, 0, insert), requestID }
    const first = await d.update(d.ada, input)
    await d.noOps(first.version, count)
    const before = await d.snapshot()
    const events = d.server.events.length
    for (const change of [{ diff: range(0, 0, `${insert}!`) }, { expectedVersion: "" }]) {
      expect(await d.update(d.ada, { ...input, ...change })).toMatchObject({ type: "request_id_conflict" })
    }
    expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
    expect(await d.snapshot()).toEqual(before)
    expect(d.server.events).toHaveLength(events)
  }))

test("after 320 no-ops by Bo, Ada cannot reuse her ID for B or save on the empty base", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), requestID: "save" }
  const first = await d.update(d.ada, input)
  await d.noOps(first.version, 320)
  const before = await d.snapshot()
  const events = d.server.events.length
  const changed = { ...input, diff: range(0, 0, "B") }
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_id_conflict" })
  expect(await d.update(d.ada, { ...changed, version: first.version })).toMatchObject({ type: "request_id_conflict" })
  expect(await d.update(d.ada, { ...changed, requestID: "new" })).toMatchObject({ type: "stale_base" })
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  expect(before.text).toBe("A")
  expect(await d.snapshot()).toEqual(before)
  expect(d.server.events).toHaveLength(events)
})

test("a missed condition still reserves its ID after 320 newer requests", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), requestID: "save" }
  const first = await d.update(d.ada, input)
  const missed = { ...input, expectedVersion: "", requestID: "miss" }
  expect((await d.update(d.ada, missed)).committedVersion).toBeNull()
  await d.noOps(first.version, 319)
  expect(await d.update(d.ada, missed)).toMatchObject({ type: "request_expired" })
  const changed = { requestID: "miss", diff: range(1, 0, "B"), version: first.version }
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_id_conflict" })
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  await d.update(d.bo, { version: first.version, requestID: "last", diff: range(0, 0, "") })
  expect(await d.update(d.ada, changed)).toMatchObject({ type: "request_id_conflict" })
  expect(await d.update(d.ada, missed)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, { ...changed, requestID: "new" })).toMatchObject({ text: "AB", replayed: false })
})

test("the last 64 identified replies include no-ops and missed conditions", async () => {
  await using d = await draft()
  const input = { version: "", diff: range(0, 0, "A"), requestID: "first" }
  const first = await d.update(d.ada, input)
  const stale = { ...input, expectedVersion: "", requestID: "conditional" }
  const missed = await d.update(d.ada, stale)
  expect(missed.committedVersion).toBeNull()
  await d.noOps(first.version, 62)
  expect(await d.update(d.ada, input)).toEqual({ ...first, replayed: true })
  await d.update(d.bo, { version: first.version, diff: range(1, 0, "B"), requestID: "last" })
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, stale)).toEqual({ ...missed, replayed: true })
  expect((await d.snapshot()).text).toBe("AB")
  const sent = (await d.server.call("send", { ...d.bo, draftID: d.draftID })) as Summary
  expect(await d.update(d.ada, input)).toMatchObject({ type: "request_expired" })
  expect(await d.update(d.ada, { ...input, requestID: "new" })).toMatchObject({ type: "draft_sent" })
  expect(await d.snapshot()).toEqual(sent)
  expect(d.prompts).toEqual(["Room summary from Bo\nAB"])
})

test("the same save persists the ranges and the reply even if storage loses its acknowledgement", async () => {
  await using d = await draft()
  const { storage } = d.server
  const save = storage.set
  const input = { version: "", diff: [range(0, 0, "A"), range(0, 0, "B")], requestID: "save" }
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
    requestID: "save",
    committedVersion: saved.version,
    replayed: true,
  })
  expect((await d.snapshot()).text).toBe("XAB")
})

test("the horizon includes its oldest retained version and leaves legacy edits alone", async () => {
  await using d = await draft()
  const first = { version: "", diff: range(0, 0, "A"), requestID: "a" }
  const a = await d.update(d.ada, first)
  const second = { version: a.version, diff: range(1, 0, "B"), requestID: "b" }
  const b = await d.update(d.bo, second)
  const c = await d.update(d.bo, { version: b.version, diff: range(2, 0, "C"), requestID: "c" })
  await d.noOps(c.version, 61)
  const idle = { version: "", diff: range(0, 0, ""), requestID: "idle" }
  expect((await d.update(d.ada, idle)).text).toBe("ABC")
  expect(await d.update(d.bo, second)).toEqual({ ...b, replayed: true })
  const pending = { version: a.version, diff: range(0, 0, "X"), requestID: "fresh" }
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
  const first = { version: "", diff: range(0, 0, "A"), requestID: "a" }
  const a = await d.update(d.ada, first)
  await d.noOps(a.version, 63)
  const next = { version: a.version, diff: range(1, 0, "B"), requestID: "b" }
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
  expect(await d.update(d.ada, { ...first, requestID: "new" })).toMatchObject({ type: "stale_base" })
  expect(await d.update(d.ada, { ...first, version: a.version })).toMatchObject({ type: "request_id_conflict" })
  expect((await d.snapshot()).text).toBe("AB")
})

test("rebasing does not relax a condition or move an offline edit to another draft", async () => {
  await using d = await draft()
  const base = await d.snapshot()
  const saved = await d.update(d.bo, { version: "", diff: range(0, 0, "human"), requestID: "save" })
  await d.noOps(saved.version, 64)
  const rpc = roomClient(d)
  const edit = { requestID: "generate", expectedVersion: "", diff: range(0, 0, "generated") }
  const response = await saveSummaryEdit(rpc, d.ada, base, edit)
  if (response.status !== "stale_base") throw new Error("Missing rebased edit")
  const result = await saveSummaryEdit(rpc, d.ada, response.summary, response.pending)
  expect(result).toMatchObject({ status: "acknowledged", summary: { committedVersion: null, text: "human" } })
  const rollover = {
    update: rpc.update,
    async snapshot() {
      await d.server.call("send", { ...d.bo, draftID: d.draftID })
      await d.server.call("open", d.bo)
      return rpc.snapshot(d.ada)
    },
  }
  await expect(saveSummaryEdit(rollover, d.ada, base, { ...edit, requestID: "late" })).rejects.toMatchObject({
    type: "draft_sent",
  })
  expect((await d.snapshot()).text).toBe("")
})
