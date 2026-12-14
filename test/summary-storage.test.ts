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

async function draft() {
  const server = await startRoom(0)
  const room = `${freshRoom()}/draft %`
  const seat = await server.join(room)
  const { draftID } = (await server.call("open", seat)) as Summary
  const write = (version: string, insert: string, start: number) =>
    server.call("update", { ...seat, draftID, version, diff: { start, remove: 0, insert } }) as Promise<Summary>
  const a = await write("", "A", 0)
  return {
    ...server,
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
    const setup = (directory: string, start = summaryDrafts) =>
      start(
        {
          storage: server.storage,
          session: { prompt: prompt.hold },
          location: { directory },
        } as unknown as Plugin.Context,
        presence,
        () => 0,
        async () => {},
      )
    const home = setup("home")
    delete require.cache[require.resolve("../src/summary-draft.ts")]
    const other = setup("other", (await import("../src/summary-draft.ts")).summaryDrafts)
    const a = occupy(presence)
    const b = occupy(presence)
    const c = occupy(presence)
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
