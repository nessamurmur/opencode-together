import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join as path } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { join, type Presence } from "../src/presence.ts"
import type { Summary } from "../src/rpc.ts"
import { SharedText } from "../src/shared-text.ts"
import { drainLegacySummaries, summaryDrafts } from "../src/summary-draft.ts"
import { summaryStorage } from "../src/summary-storage.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"
import { records } from "../tests/property/support/summary-records.ts"

const marker = { log: { format: 2 } }

async function draft(prompt?: () => Promise<void>) {
  const server = await startRoom(0, prompt)
  const room = `${freshRoom()}/draft %`
  const seat = await server.join(room)
  const { draftID } = (await server.call("open", seat)) as Summary
  const write = (version: string, insert: string, start: number) =>
    server.call("update", { ...seat, draftID, version, diff: { start, remove: 0, insert } }) as Promise<Summary>
  const a = await write("", "A", 0)
  return {
    ...server,
    presence: Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")) as Presence,
    room,
    seat,
    a,
    key: `summary/${encodeURIComponent(room)}/`,
    slot: `summary-v2/${encodeURIComponent(room)}/1`,
    append: () => write(a.version, "B", 1),
    async [Symbol.asyncDispose]() {
      await server.stop()
    },
  }
}

test.each(["staged", "marked", "marker alone"])(
  "downgrade refuses %s storage before a warm hit or cold load",
  async (state) => {
    await using d = await draft()
    if (state !== "marker alone") await d.storage.set(d.slot, { generation: 0 })
    if (state !== "staged") await d.storage.set(d.key, marker)
    const before = structuredClone([...d.storage.data])
    for (const cold of [false, true]) {
      if (cold) await d.reload()
      await expect(d.append()).rejects.toThrow(/migration/)
      await expect(d.snapshot(d.room)).rejects.toThrow(/migration/)
      await expect(d.call("open", d.seat)).rejects.toThrow(/migration/)
      await expect(d.call("catchUp", { ...d.seat, draftID: d.a.draftID, version: "" })).rejects.toThrow(/migration/)
      await expect(d.call("send", { ...d.seat, draftID: d.a.draftID })).rejects.toThrow(/migration/)
      expect([...d.storage.data]).toEqual(before)
    }
  },
)

test("downgrade still saves an unmarked draft in the original format", async () => {
  await using d = await draft()
  expect((await d.append()).text).toBe("AB")
  expect([...d.storage.data.keys()]).toEqual([d.key])
  expect(await d.storage.get(d.key)).toEqual({ draftID: d.a.draftID, log: [expect.anything(), expect.anything()] })
  await d.reload()
  expect((await d.snapshot(d.room)).summary?.text).toBe("AB")
})

function pause() {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  return {
    entered: entered.promise,
    release: resume.resolve,
    hold: async () => {
      entered.resolve()
      await resume.promise
    },
  }
}

function occupy(presence: Presence) {
  const room = freshRoom()
  const { member, secret } = join(presence, room, "Ada", 0)
  return { room, memberID: member.memberID, secret }
}

const registry = () => Reflect.get(globalThis, Symbol.for("opencode-together/summary@1"))

test("downgrade drains held saves, queued edits, sweeps and prompts across copies before clearing occupied seats", async () => {
  const presence: Presence = new Map()
  const prompt = pause()
  const save = pause()
  const sweep = pause()
  const queued = pause()
  const server = await startRoom(0)
  try {
    const a = occupy(presence)
    const b = occupy(presence)
    const c = occupy(presence)
    const setup = (directory: string, start = summaryDrafts) =>
      start(
        {
          storage: server.storage,
          session: {
            get: async ({ sessionID }: { sessionID: string }) => ({
              location: { directory: sessionID === b.room ? "other" : "home" },
            }),
            prompt: prompt.hold,
          },
          location: { directory },
        } as unknown as Plugin.Context,
        presence,
        () => 0,
        async () => {},
      )
    const home = setup("home")
    delete require.cache[require.resolve("../src/summary-draft.ts")]
    const other = setup("other", (await import("../src/summary-draft.ts")).summaryDrafts)
    const { draftID } = (await home.act("open", a)) as Summary
    const sending = (await other.act("open", b)) as Summary
    await other.act("update", {
      ...b,
      draftID: sending.draftID,
      version: "",
      diff: { start: 0, remove: 0, insert: "X" },
    })
    await home.act("open", c)
    const { live, liveV2 } = registry()
    const occupied = [...presence.values()]
    expect(occupied.every((seats) => live.has(seats))).toBe(true)
    liveV2.set(occupied[0], "separate")
    const { set } = server.storage
    let writes = 0
    server.storage.set = async (key, value) => {
      if (key === `summary/${a.room}/`) await (++writes === 1 ? save : queued).hold()
      await set(key, value)
    }
    const send = other.act("send", { ...b, draftID: sending.draftID })
    const first = home.act("update", { ...a, draftID, version: "", diff: { start: 0, remove: 0, insert: "A" } })
    const second = other.act("update", { ...a, draftID, version: "", diff: { start: 0, remove: 0, insert: "B" } })
    home.own((room) => home.prune(room, sweep.hold))
    const timer = other.sweep(c.room)
    await Promise.all([save.entered, prompt.entered, sweep.entered])
    let drained = false
    const draining = drainLegacySummaries(presence)
    expect(drainLegacySummaries(presence)).toBe(draining)
    const done = draining.then(() => {
      drained = true
    })
    await expect(home.snapshot(a.room)).rejects.toThrow(/stopped/)
    await expect(other.act("open", c)).rejects.toThrow(/stopped/)
    save.release()
    await first
    await queued.entered
    expect(drained).toBe(false)
    sweep.release()
    await timer
    queued.release()
    await second
    expect(drained).toBe(false)
    prompt.release()
    await send
    await done
    expect(await server.storage.get(`sent/${b.room}/${sending.draftID}`)).toMatchObject({ text: "X" })
    expect(registry().live).toBe(live)
    expect(occupied.some((seats) => live.has(seats))).toBe(false)
    expect(liveV2.get(occupied[0])).toBe("separate")
    const next = setup("home")
    let calls = 0
    next.own(async () => {
      calls++
    })
    await other.sweep(c.room)
    await home.prune(c.room, async () => {
      calls++
    })
    expect(calls).toBe(0)
    await expect(home.act("open", a)).rejects.toThrow(/stopped/)
    expect((await next.snapshot(a.room)).summary?.text.split("").sort()).toEqual(["A", "B"])
    next.stop()
  } finally {
    for (const wait of [save, queued, prompt, sweep]) wait.release()
    await server.stop()
  }
})

const previous = "de63a305ba64a63649311b9cfe44cc68932be482"
// A shallow checkout can lack the previous release. The drain and guard tests above need no history.
test.skipIf(!Bun.which("git") || Bun.spawnSync(["git", "cat-file", "-e", previous]).exitCode !== 0)(
  "downgrade to the previous release with cached A and live seats cannot replace the marker with B",
  async () => {
    const dir = mkdtempSync(path(tmpdir(), "summary-"))
    const server = await startRoom(0)
    try {
      await Bun.$`git archive ${previous} src | tar -x -C ${dir}`
      symlinkSync(path(import.meta.dir, "../vendor"), path(dir, "vendor"), "junction")
      const { summaryDrafts: previousDrafts } = (await import(
        path(dir, "src/summary-draft.ts")
      )) as typeof import("../src/summary-draft.ts")
      const presence: Presence = new Map()
      const seat = occupy(presence)
      const ctx = { storage: server.storage } as unknown as Plugin.Context
      const reload = () =>
        previousDrafts(
          ctx,
          presence,
          () => 0,
          async () => {},
        )
      const old = reload()
      const { draftID } = (await old.act("open", seat)) as Summary
      const a = (await old.act("update", {
        ...seat,
        draftID,
        version: "",
        diff: { start: 0, remove: 0, insert: "A" },
      })) as Summary
      expect(a.text).toBe("A")
      const seats = presence.get(seat.room)
      expect(registry().live.has(seats)).toBe(true)
      old.stop()
      expect(registry().live.has(seats)).toBe(true)
      await drainLegacySummaries(presence)
      const key = `summary/${seat.room}/`
      await server.storage.set(key, marker)
      const rollback = reload()
      expect(presence.get(seat.room)).toBe(seats)
      await expect(
        rollback.act("update", { ...seat, draftID, version: a.version, diff: { start: 1, remove: 0, insert: "B" } }),
      ).rejects.toThrow(/iterable/)
      expect(await server.storage.get(key)).toEqual(marker)
      rollback.stop()
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

const retry = { highest: {}, recent: [], horizon: 0 }

async function initialized() {
  const server = await startRoom(0)
  const { storage } = server
  const room = `${freshRoom()}/draft %`
  const prefix = `summary-v2/${encodeURIComponent(room)}/`
  const store = summaryStorage(storage, room, "home")
  const fixture = records(room)
  await store.initialize("stream")
  await store.append([fixture.create, fixture.first], retry)
  return {
    ...fixture,
    storage,
    store,
    prefix,
    room,
    server,
    async [Symbol.asyncDispose]() {
      await server.stop()
    },
  }
}

test("slots allow torn inactive fallback only with a complete predecessor", async () => {
  await using d = await initialized()
  const { storage, prefix, store } = d
  const saved = await store.read()
  expect([...storage.data.keys()]).toEqual([`${prefix}0`, `${prefix}1`])
  await expect(d.server.snapshot(d.room)).rejects.toThrow(/migration/)
  await storage.remove(`${prefix}0`)
  expect(await store.read()).toEqual(saved)
  const next = await store.append([d.freeze], retry)
  expect(next.generation).toBe(2)
  await storage.set(`${prefix}0`, { ...next, retry: { ...retry, horizon: 1 } })
  expect(await store.read()).toEqual(saved)
  await storage.set(`${prefix}1`, { schema: 2 })
  await expect(store.read()).rejects.toThrow()
  await expect(store.append([d.freeze], retry)).rejects.toThrow()
  await expect(store.initialize("new")).rejects.toThrow()
})

test.each([0, 1])("unreadable JSON stops reads and writes even with a complete peer to slot %i", async (index) => {
  await using d = await initialized()
  const { storage, prefix, store } = d
  const before = structuredClone([...storage.data])
  const { get } = storage
  storage.get = async (key) => (key === prefix + index ? JSON.parse("{") : get(key))
  await expect(store.read()).rejects.toThrow(SyntaxError)
  await expect(store.append([d.freeze], retry)).rejects.toThrow(SyntaxError)
  await expect(store.initialize("new")).rejects.toThrow(SyntaxError)
  expect([...storage.data]).toEqual(before)
})

test("slots refuse unknown schema, foreign home, broken chains and a marker without slots", async () => {
  await using d = await initialized()
  const { storage, prefix, store } = d
  await expect(summaryStorage(storage, d.room, "other").read()).rejects.toThrow()
  const { checksum, ...body } = await store.read()
  for (const broken of [
    { ...body, parent: checksum },
    { ...body, head: { ...body.head, log: [] } },
    { ...body, head: { ...body.head, order: 0 } },
    { ...body, suffix: [d.create, { ...d.first, previousVersion: "missing" }] },
    { ...body, suffix: [d.create, { ...d.first, ranges: [] }] },
  ]) {
    const checksum = createHash("sha256").update(JSON.stringify(broken)).digest("hex")
    await storage.set(`${prefix}1`, { ...broken, checksum })
    await expect(store.read()).rejects.toThrow()
    await expect(store.append([d.freeze], retry)).rejects.toThrow()
  }
  await storage.set(`${prefix}1`, { schema: 3 })
  await expect(store.read()).rejects.toThrow()
  await expect(store.append([d.freeze], retry)).rejects.toThrow()
  storage.data.clear()
  await storage.set(`summary/${encodeURIComponent(d.room)}/`, marker)
  await expect(store.read()).rejects.toThrow()
  await expect(store.initialize("new")).rejects.toThrow()
  await expect(store.append([d.create], retry)).rejects.toThrow()
  expect([...storage.data.values()]).toEqual([marker])
})

test("D1 floor folds through D2 with its own Yjs log and frozen Send", async () => {
  await using d = await initialized()
  const { store, freeze, attempt, close, next, second, noop } = d
  await store.append([freeze, attempt, close, next, second], retry)
  await store.append(
    Array.from({ length: 249 }, (_, i) => noop(i + 8)),
    retry,
  )
  const full = await store.read()
  expect(full.checkpoint).toMatchObject({ offset: 0, draftID: null, order: 0, version: null })
  expect(full.suffix).toHaveLength(256)
  for (const [offset, record] of [d.create, d.first, freeze, attempt, close, next, second].entries()) {
    await store.append([noop(257 + offset)], retry)
    const { checkpoint, suffix, head } = await store.read()
    expect(checkpoint).toMatchObject({
      offset: record.offset,
      order: record.order,
      draftID: record.draftID,
      version: record.version,
      count: record.count,
    })
    const status = ([null, null, "frozen", "attempted", "delivered", null, null] as const)[offset]
    expect(checkpoint.send).toEqual(status ? { freeze, status, text: "A" } : null)
    expect(new SharedText(checkpoint.log).view.text).toBe(record.count ? (record.draftID === "D1" ? "A" : "X") : "")
    expect(suffix).toHaveLength(256)
    expect(suffix[0].offset).toBe(checkpoint.offset + 1)
    expect(head).toMatchObject({ draftID: "D2", count: 1, order: 2, send: null, log: [second.delta] })
  }
})

test("a broken edit or Send link cannot advance either slot", async () => {
  await using d = await initialized()
  const { store, freeze, attempt, close, next } = d
  const before = structuredClone([...d.storage.data])
  for (const invalid of [
    [next],
    [freeze, next],
    [freeze, close],
    [freeze, { ...attempt, sendID: "other" }],
    [freeze, attempt, { ...close, version: "" }],
    [freeze, attempt, close, { ...next, previousDraftID: null }],
    [freeze, attempt, close, next, { ...d.second, count: 2 }],
    [freeze, attempt, close, next, { ...d.second, order: 1 }],
    [freeze, attempt, close, next, { ...d.second, ranges: d.first.ranges }],
  ]) {
    await expect(store.append(invalid, retry)).rejects.toThrow()
    expect([...d.storage.data]).toEqual(before)
  }
})

// Recorded with df5b9a6. Each version is the request hash for a single edit.
const oldLog = [
  {
    version: "a2672791ce4ef0f9b87b604f6757e0d6159117bf48fe0f05ec2fefa20879ef1f",
    update: "AQGFv764BQAEAQR0ZXh0BUHwn6aKAA==",
  },
  {
    version: "88432614365701261897169384bd7e009696f146e572b398138c11e15667db6a",
    update: "AQGFv764BQPEhb++uAUAhb++uAUBAUIBhb++uAUBAAE=",
  },
  {
    version: "fa42a4c8aa0e38f2961b89e80f228d603d4166eab6df46c46c6fb68bcb88c7ab",
    update: "AAGFv764BQEAAw==",
  },
]

test("migration of df5b9a6 keeps request hashes and derives every snapshot version", async () => {
  await using d = await draft()
  await d.storage.set(d.key, { draftID: "original", log: oldLog })
  const store = summaryStorage(d.storage, d.room, "home")
  const { head } = await store.migrate("stream", d.presence)
  expect(head).toMatchObject({ draftID: "original", count: 3, version: new SharedText(oldLog).view.version })
  for (const [i, { update, version: request }] of oldLog.entries()) {
    const { version, text } = new SharedText(oldLog.slice(0, i + 1)).view
    expect(text).toBe(["A🦊", "B🦊", "B"][i])
    expect(head.log[i]).toEqual({ version, request, update })
  }
  const seat = join(new Map(), d.room, "Ada", 0)
  const original = { ...seat, member: { ...seat.member, memberID: "former" } }
  const doc = new SharedText(head.log)
  const duplicate = { version: "", diff: { start: 0, remove: 0, insert: "A🦊" } }
  expect(doc.append(head.log, original, duplicate)).toBe(head.log)
  expect(doc.view.text).toBe("B")
})

test("migration of #87 preserves the retry window, ceiling, horizon, original labels and hashes", async () => {
  await using d = await draft()
  const { draftID, version } = d.a
  for (let seq = 0; seq <= 64; seq++) {
    await d.call("update", {
      ...d.seat,
      draftID,
      version,
      seq,
      requestID: "original",
      expectedVersion: seq === 64 ? "" : version,
      diff: { start: 1, remove: 0, insert: seq === 63 ? "B" : "" },
    })
  }
  const source = await d.storage.get(d.key)
  const store = summaryStorage(d.storage, d.room, "home")
  const saved = await store.migrate("stream", d.presence)
  expect(saved.sourceDigest).toBe(createHash("sha256").update(JSON.stringify(source)).digest("hex"))
  expect(source).toEqual({ draftID, log: saved.head.log, ...saved.retry })
  expect(saved.retry.highest).toEqual({ [d.seat.memberID]: 64 })
  expect(saved.retry.horizon).toBe(1)
  expect(saved.retry.recent).toHaveLength(64)
  expect(saved.retry.recent.at(-1)).toMatchObject({ seq: 64, requestID: "original", committedVersion: null })
  expect(saved.head.log).toHaveLength(2)
  expect(saved.head.log[0].request).toBeString()
  expect(saved.head.log[1].request).toBeUndefined()
  expect(await store.read()).toEqual(saved)
  await d.reload()
  await expect(d.append()).rejects.toThrow(/migration/)
})

test.each(["absent", "different", "matching"])("migration of a sent draft with receipt %s", async (receipt) => {
  let prompts = 0
  await using d = await draft(async () => {
    prompts++
  })
  const { draftID, text, update, version, editors } = d.a
  const sent = { draftID, text, update, version, sentBy: editors[0] }
  await d.call("send", { ...d.seat, draftID })
  const key = `sent/${encodeURIComponent(d.room)}/${draftID}`
  if (receipt === "absent") await d.storage.remove(key)
  if (receipt === "different") await d.storage.set(key, { sentBy: sent.sentBy, text: "B" })
  const store = summaryStorage(d.storage, d.room, "home")
  const saved = await store.migrate("stream", d.presence)
  expect(saved.head.send).toEqual({ status: receipt === "matching" ? "delivered" : "attempted", legacy: sent, text })
  expect(await store.read()).toEqual(saved)
  expect(prompts).toBe(1)
})

test("migration refuses divergence before marking and after restart, without exposing the prepared draft", async () => {
  await using d = await draft()
  const store = summaryStorage(d.storage, d.room, "home")
  const original = await d.storage.get(d.key)
  const { set } = d.storage
  const changed = { draftID: d.a.draftID, log: oldLog }
  d.storage.set = async (key, value) => {
    await set(key, value)
    if (key !== d.key) await set(d.key, changed)
  }
  await expect(store.migrate("stream", d.presence)).rejects.toThrow()
  expect(await d.storage.get(d.key)).toEqual(changed)
  const before = structuredClone([...d.storage.data])
  await expect(store.read()).rejects.toThrow()
  await expect(store.append([records(d.room).first], retry)).rejects.toThrow()
  await expect(store.migrate("new", d.presence)).rejects.toThrow()
  expect([...d.storage.data]).toEqual(before)
  if (!original) throw new Error("Missing draft")
  await set(d.key, original)
  expect((await store.migrate("new", d.presence)).streamID).toBe("stream")
})

test("migration repairs only a torn marker tied to a verified import", async () => {
  await using d = await draft()
  const store = summaryStorage(d.storage, d.room, "home")
  const { set } = d.storage
  d.storage.set = async (key, value) => {
    if (key === d.key && value && typeof value === "object" && "log" in value) {
      const { sourceDigest } = value.log as { sourceDigest: string }
      return set(key, { log: { format: 2, sourceDigest } })
    }
    await set(key, value)
  }
  await expect(store.migrate("stream", d.presence)).rejects.toThrow()
  d.storage.set = set
  const torn = await d.storage.get(d.key)
  const slot = `summary-v2/${encodeURIComponent(d.room)}/0`
  const saved = await d.storage.get(slot)
  if (!torn || !saved) throw new Error("Missing preparation")
  for (const value of [marker, { log: { sourceDigest: "other" } }, { log: { format: 3 } }]) {
    await set(d.key, value)
    await expect(store.migrate("other", d.presence)).rejects.toThrow()
    expect(await d.storage.get(d.key)).toEqual(value)
  }
  await set(d.key, torn)
  await set(slot, { schema: 2 })
  await expect(store.migrate("other", d.presence)).rejects.toThrow()
  expect(await d.storage.get(d.key)).toEqual(torn)
  await set(slot, saved)
  const active = await store.migrate("other", d.presence)
  expect(saved).toEqual(await store.read())
  if (!active.sourceDigest) throw new Error("Missing source digest")
  expect(await d.storage.get(d.key)).toEqual({
    log: { format: 2, sourceDigest: active.sourceDigest, streamID: "stream" },
  })
})

test("migration stops on unreadable data before either write", async () => {
  await using d = await draft()
  const store = summaryStorage(d.storage, d.room, "home")
  const { get } = d.storage
  const before = structuredClone([...d.storage.data])
  for (const bad of [d.slot, d.key]) {
    d.storage.get = async (key) => (key === bad ? JSON.parse("{") : get(key))
    await expect(store.migrate("stream", d.presence)).rejects.toThrow(SyntaxError)
    expect([...d.storage.data]).toEqual(before)
  }
  d.storage.get = get
  await d.storage.set(d.key, { draftID: "draft", log: oldLog.slice(1) })
  await expect(store.migrate("stream", d.presence)).rejects.toThrow()
  expect([...d.storage.data.keys()]).toEqual([d.key])
})
