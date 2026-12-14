import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Plugin } from "@opencode/plugin"
import { beat, expire, join, type Presence } from "../../src/presence.ts"
import type { PresenceEvent, SummaryEvent } from "../../src/rpc.ts"
import { summaryDrafts } from "../../src/summary-draft.ts"
import { fakeStorage, freshPlugin, freshRoom, startRoom } from "./support/room.ts"
import { records } from "./support/summary-records.ts"

type CatchUp = { lifetime: string; order: number; ops?: unknown[]; summary?: { text?: string } }
type Opened = { draftID: string; version: string }
type Edited = { version: string }

const registry = () =>
  Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as {
    owners: Map<string, string>
    positions: Map<string, { cursor: { lifetime: string; order: number } }>
    queue: Map<string, Promise<void> | undefined>
  }

async function sweptByOther() {
  const room = freshRoom()
  const home = await startRoom(0, undefined, "A", await freshPlugin())
  const original = globalThis.setInterval
  let sweep: (() => void) | undefined
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    sweep ??= fn
    return original(fn, ms)
  }) as typeof setInterval
  const other = await startRoom(0, undefined, "B", await freshPlugin())
  try {
    const seat = async () => {
      const joined = await home.join(room)
      return { room, memberID: joined.memberID, secret: joined.secret }
    }
    const a = await seat()
    const b = await seat()
    await seat()
    const opened = (await home.call("open", a)) as Opened
    const edit = (version: string, start: number, insert: string) =>
      home.call("update", {
        ...a,
        draftID: opened.draftID,
        version,
        diff: { start, remove: 0, insert },
      }) as Promise<Edited>
    const x = await edit("", 0, "X")
    home.clock.now = 10_000
    await home.beat(a)
    await home.beat(b)
    await home.reload()
    home.clock.now = 15_000
    other.clock.now = 15_000
    sweep?.()
    await registry().queue.get(room)
    const cursor = registry().positions.get(room)?.cursor
    if (!cursor) throw new Error("sweep left no position")
    await home.call("open", b)
    await seat()
    home.events.length = 0
    other.events.length = 0
    return { home, other, a, draftID: opened.draftID, version: x.version, cursor }
  } finally {
    globalThis.setInterval = original
  }
}

function broadcasts(home: Awaited<ReturnType<typeof startRoom>>, other: Awaited<ReturnType<typeof startRoom>>) {
  return [...home.events, ...other.events].filter((event) => {
    const data = event.data as { op?: unknown }
    return event.name === "summary" && data.op !== undefined
  })
}

test("foreign sweep then reload of the sweeping copy keeps the committed edit", async () => {
  const { home, other, a, draftID, version, cursor } = await sweptByOther()
  try {
    const set = home.storage.set
    home.storage.set = async (...args) => {
      await set(...args)
      await other.stop()
    }
    await home.call("update", { ...a, draftID, version, diff: { start: 1, remove: 0, insert: "Y" } })
    const reply = (await home.call("catchUp", { ...a, draftID, version })) as CatchUp
    expect(broadcasts(home, other)).toHaveLength(1)
    expect(reply.ops).toHaveLength(1)
    expect(reply.lifetime).toBe(cursor.lifetime)
  } finally {
    await home.stop()
    await other.stop()
  }
})

test("foreign sweep then reload of the room owner starts a new lifetime", async () => {
  const { home, other, a, draftID, version, cursor } = await sweptByOther()
  try {
    await home.call("update", { ...a, draftID, version, diff: { start: 1, remove: 0, insert: "Y" } })
    expect(broadcasts(home, other)).toHaveLength(1)
    await home.reload()
    const reply = (await home.call("catchUp", { ...a, draftID, version })) as CatchUp
    expect(reply.lifetime).not.toBe(cursor.lifetime)
    expect(reply.order).toBe(0)
    expect(reply.summary?.text).toBe("XY")
    expect(reply.ops ?? []).toHaveLength(0)
  } finally {
    await home.stop()
    await other.stop()
  }
})

function isolatedRoom() {
  const room = freshRoom()
  const presence: Presence = new Map()
  const clock = { now: 0 }
  const setups: ReturnType<typeof summaryDrafts>[] = []
  function copy(directory: string) {
    const location = { directory: "home" }
    const events: (PresenceEvent | SummaryEvent)[] = []
    const prompts: string[] = []
    const io: string[] = []
    const kv = fakeStorage()
    const storage = {
      ...kv,
      async get(key: string) {
        io.push(key)
        return kv.get(key)
      },
      async scan(options: Parameters<typeof kv.scan>[0]) {
        io.push(options.prefix)
        return kv.scan(options)
      },
      async set(...args: Parameters<typeof kv.set>) {
        io.push(args[0])
        await kv.set(...args)
      },
    }
    const session = {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location }),
      prompt: async ({ text }: { text: string }) => void prompts.push(text),
    }
    const emit = async (event: PresenceEvent | SummaryEvent) => void events.push(event)
    function start() {
      const ctx = { location: { directory }, storage, session } as unknown as Plugin.Context
      const drafts = summaryDrafts(ctx, presence, () => clock.now, emit)
      drafts.own((room) => drafts.prune(room, emit))
      setups.push(drafts)
      return drafts
    }
    return { location, storage, io, events, prompts, session, emit, start, drafts: start() }
  }
  return {
    room,
    presence,
    clock,
    home: copy("home"),
    other: copy("other"),
    join() {
      const { member, secret } = join(presence, room, "Ada", clock.now)
      return { room, memberID: member.memberID, secret }
    },
    [Symbol.dispose]() {
      for (const setup of setups) setup.stop()
    },
  }
}

for (const [first, seed] of [
  ["home", 53719],
  ["other", 82653],
] as const) {
  test(`isolated copies use only home through vacancy, ${first} sweeps first (seed ${seed})`, () =>
    new hegel.Hegel(async (tc) => {
      using r = isolatedRoom()
      const { home, other, room } = r
      const writer = r.join()
      await other.drafts.prune(room, other.emit)
      const { draftID } = (await other.drafts.act("open", writer)) as Opened
      expect(home.storage.data.has(`summary/${room}/`)).toBe(true)
      let text = ""
      let version = ""
      const edit = gs.record({
        via: gs.sampledFrom(["home", "other"] as const),
        insert: gs.sampledFrom(["X", "日", "🦊"]),
      })
      for (const { via, insert } of tc.draw(gs.arrays(edit, { minSize: 1, maxSize: 6 }), "edits")) {
        const result = (await r[via].drafts.act("update", {
          ...writer,
          draftID,
          version,
          diff: { start: text.length, remove: 0, insert },
        })) as Edited
        version = result.version
        text += insert
      }
      expect(await other.drafts.act("catchUp", { ...writer, draftID, version: "" })).toMatchObject({ version })
      r.clock.now += 15_000
      const before = home.events.length
      for (const copy of first === "home" ? [home, other] : [other, home]) {
        for (const expired of expire(r.presence, r.clock.now)) await copy.drafts.sweep(expired)
      }
      expect(home.events.slice(before)).toMatchObject([{ members: [] }, { summary: { text, editors: [] } }])
      const reader = r.join()
      await other.drafts.prune(room, other.emit)
      expect(await other.drafts.snapshot(room)).toMatchObject({ summary: { draftID, text, version } })
      await other.drafts.act("send", { ...reader, draftID })
      expect(home.prompts).toEqual([`Room summary from Ada\n${text}`])
      expect(home.storage.data.get(`sent/${room}/${draftID}`)).toMatchObject({ text })
      expect(other.io).toEqual([])
      expect(other.events).toEqual([])
      expect(other.prompts).toEqual([])
    })
      .settings({ seed })
      .run())
}

test("a mismatched location or unavailable home refuses work before draft I/O", async () => {
  using r = isolatedRoom()
  const { home, other, room } = r
  const seat = r.join()
  await home.drafts.snapshot(room)
  home.io.length = 0
  other.location.directory = "other"
  for (const available of [true, false]) {
    if (!available) {
      other.location.directory = "home"
      home.drafts.stop()
    }
    await expect(other.drafts.act("open", seat)).rejects.toThrow()
    await expect(other.drafts.snapshot(room)).rejects.toThrow()
    await expect(other.drafts.recover(room)).rejects.toThrow()
    await expect(other.drafts.migrate(room, "stream")).rejects.toThrow()
    for (const copy of [home, other]) {
      expect(copy.io).toEqual([])
      expect(copy.events).toEqual([])
      expect(copy.prompts).toEqual([])
    }
  }
})

test.each(["save", "prompt", "vacancy"])("home drains a held operation before takeover (%s)", async (hold) => {
  using r = isolatedRoom()
  const { home, other, room } = r
  const seat = r.join()
  const { draftID } = (await home.drafts.act("open", seat)) as Opened
  const edit = { ...seat, draftID, version: "", seq: 1, diff: { start: 0, remove: 0, insert: "X" } }
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const pause = async () => {
    entered.resolve()
    await resume.promise
  }
  if (hold === "prompt") {
    await home.drafts.act("update", edit)
    const prompt = home.session.prompt
    home.session.prompt = async (request) => {
      await prompt(request)
      await pause()
    }
  } else {
    const set = home.storage.set
    home.storage.set = async (...args) => {
      await set(...args)
      await pause()
    }
  }
  home.events.length = 0
  const pending = hold === "prompt" ? other.drafts.act("send", { ...seat, draftID }) : other.drafts.act("update", edit)
  try {
    expect(await Promise.race([entered.promise.then(() => true), pending.then(() => false)])).toBe(true)
    const reads = home.io.length
    if (hold === "vacancy") {
      r.clock.now += 15_000
      expire(r.presence, r.clock.now)
      other.location.directory = "other"
    }
    home.drafts.stop()
    const next = home.start()
    const mismatch = hold === "vacancy" && other.drafts.snapshot(room).catch((error) => error)
    const snapshot = next.snapshot(room)
    await Bun.sleep(0)
    expect(home.io).toHaveLength(reads)
    resume.resolve()
    await pending
    if (mismatch) expect(await mismatch).toBeInstanceOf(Error)
    expect(await snapshot).toMatchObject({ summary: { draftID, text: "X" } })
    expect(home.events).toEqual([])
    expect(other.events).toEqual([])
    expect(other.io).toEqual([])
    if (hold === "save") {
      expect(await other.drafts.act("update", edit)).toMatchObject({ replayed: true, text: "X", committedVersion: 1 })
    } else if (hold === "prompt") {
      expect(home.storage.data.get(`sent/${room}/${draftID}`)).toMatchObject({ text: "X" })
      expect(home.prompts).toEqual(["Room summary from Ada\nX"])
      expect(other.prompts).toEqual([])
    }
  } finally {
    resume.resolve()
  }
})

test("startup recovery checks the stored home and replays a held commit after vacancy", async () => {
  using r = isolatedRoom()
  const { room, home, other } = r
  const { retry } = await other.drafts.initialize(room, "stream")
  const { create, first } = records(room)
  r.join()
  await other.drafts.prune(room, other.emit)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const set = home.storage.set
  home.storage.set = async (...args) => {
    await set(...args)
    entered.resolve()
    await resume.promise
  }
  const commit = other.drafts.append(room, [create, first], retry)
  try {
    expect(await Promise.race([entered.promise.then(() => true), commit.then(() => false)])).toBe(true)
    r.clock.now += 15_000
    expire(r.presence, r.clock.now)
    const sweep = other.drafts.sweep(room)
    home.drafts.stop()
    const next = home.start()
    const recovery = next.recover(room)
    resume.resolve()
    await Promise.all([commit, sweep])
    const saved = await recovery
    expect(saved).toMatchObject({ home: "home", suffix: [create, first], head: { version: first.version, count: 1 } })
    expect(other.io).toEqual([])
    next.stop()
    expect(registry().owners.has(room)).toBe(false)
    const restarted = home.start()
    expect(await other.drafts.recover(room)).toEqual(saved)
    expect(other.io).toEqual([])
    const before = structuredClone([...home.storage.data])
    for (const [key, value] of before) other.storage.data.set(key, value)
    other.location.directory = "other"
    await expect(other.drafts.recover(room)).rejects.toThrow("Broken summary chain")
    expect([...other.storage.data]).toEqual(before)
    await expect(restarted.snapshot(room)).rejects.toThrow(/migration/)
  } finally {
    resume.resolve()
  }
})

test("import drains the legacy queue and startup reads only the verified home", async () => {
  using r = isolatedRoom()
  const { home, other, room } = r
  const seat = r.join()
  const { draftID } = (await home.drafts.act("open", seat)) as Opened
  const edit = (await other.drafts.act("update", {
    ...seat,
    draftID,
    seq: 1,
    version: "",
    diff: { start: 0, remove: 0, insert: "A" },
  })) as Edited
  const imported = await other.drafts.migrate(room, "stream")
  expect(imported).toMatchObject({ home: "home", head: { draftID, version: edit.version, count: 1 } })
  await expect(home.drafts.snapshot(room)).rejects.toThrow(/stopped/)
  const caller = other.start()
  const reads = home.io.length
  await expect(caller.recover(room)).rejects.toThrow(/unavailable/)
  expect(home.io).toHaveLength(reads)
  home.start()
  expect(await caller.recover(room)).toEqual(imported)
  await expect(caller.snapshot(room)).rejects.toThrow(/migration/)
  expect(other.io).toEqual([])
})

test("a stopped setup cannot unregister home or publish from a stale callback", async () => {
  using r = isolatedRoom()
  const { room, home, other } = r
  const seat = r.join()
  await home.drafts.act("open", seat)
  const next = home.start()
  home.drafts.stop()
  let calls = 0
  home.drafts.own(async () => {
    calls++
  })
  home.events.length = 0
  await home.drafts.sweep(room)
  await expect(home.drafts.act("open", seat)).rejects.toThrow(/stopped/)
  expect(home.events).toEqual([])
  await other.drafts.sweep(room)
  expect(calls).toBe(0)
  expect(home.events).toMatchObject([{ members: [{ name: "Ada" }], order: 1 }])
  expect(await next.snapshot(room)).toMatchObject({ members: [{ name: "Ada" }], order: 1 })
  expect(other.events).toEqual([])
})

test("home changes after a worktree move only when the last heartbeat expires", async () => {
  using r = isolatedRoom()
  const { home, other, room } = r
  const reader = r.join()
  await home.drafts.act("open", reader)
  home.location.directory = other.location.directory = "other"
  home.io.length = home.events.length = 0
  r.clock.now = 10_000
  expect(beat(r.presence, reader, r.clock.now)).toBe(true)
  r.join()
  await expect(other.drafts.prune(room, other.emit)).rejects.toThrow(/mismatch/)
  await expect(other.drafts.snapshot(room)).rejects.toThrow(/mismatch/)
  r.clock.now += 15_000
  expect(expire(r.presence, r.clock.now)).toEqual([room])
  await other.drafts.sweep(room)
  for (const copy of [home, other]) {
    expect(copy.io).toEqual([])
    expect(copy.events).toEqual([])
  }
  r.join()
  await other.drafts.prune(room, other.emit)
  expect(await other.drafts.snapshot(room)).toMatchObject({ order: 1, members: [{ name: "Ada" }] })
  expect(other.io).toContain(`summary/${room}/`)
  expect(home.io).toEqual([])
})
