import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import type { Plugin, StorageEntry, StorageScanOptions } from "@opencode/plugin"
import { PALETTE } from "../src/palette.ts"
import type { ChatEvent, ChatMessage, Joined, PresenceEvent, Snapshot } from "../src/rpc.ts"

type Json = StorageEntry["value"]
type Handler = (input: unknown, context: unknown) => Promise<unknown>
type Clock = { now: number }

const DAY = 24 * 60 * 60 * 1000

function fakeStorage(pageSize = 64) {
  const data = new Map<string, Json>()
  const locations = new Map<string, string>()
  return {
    data,
    locations,
    get: async (key: string) => data.get(key),
    set: async (key: string, value: Json) => void data.set(key, value),
    remove: async (key: string) => void data.delete(key),
    scan: async ({ prefix, after, limit = pageSize }: StorageScanOptions) => {
      const keys = [...data.keys()]
        .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
        .sort()
      const page = keys.slice(0, limit)
      const entries = page.map((key) => ({ key, value: data.get(key) as Json }))
      return keys.length > limit ? { entries, next: page.at(-1) } : { entries }
    },
  }
}

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

// OpenCode loads a separate copy of the plugin module for each project directory, so each test directory does too.
const moduleFor = (directory: string): Promise<typeof import("../src/server.ts")> =>
  import(`../src/server.ts?directory=${encodeURIComponent(directory)}`)

async function instance(
  directory: string,
  storage: ReturnType<typeof fakeStorage>,
  clock: Clock,
  sweepMs = 60_000,
  chatSweepMs = 60_000,
) {
  const { createPlugin } = await moduleFor(directory)
  const events: { name: string; data: unknown }[] = []
  let handlers: Record<string, Handler> = {}
  const ctx = {
    location: { directory },
    storage,
    tool: { transform: async () => {} },
    session: {
      hook: async () => {},
      get: async ({ sessionID }: { sessionID: string }) => {
        if (!storage.locations.has(sessionID)) storage.locations.set(sessionID, directory)
        return { location: { directory: storage.locations.get(sessionID) } }
      },
    },
    rpc: {
      register: async (_definition: unknown, registered: Record<string, Handler>) => {
        handlers = registered
        return {
          dispose: async () => {},
          events: { emit: async (name: string, data: unknown) => void events.push({ name, data }) },
        }
      },
    },
  }
  const cleanup = await createPlugin({ now: () => clock.now, sweepMs, chatSweepMs }).setup(
    ctx as unknown as Plugin.Context,
  )
  if (cleanup) cleanups.push(cleanup)
  const context = {
    signal: new AbortController().signal,
    error: (type: string, message: string) => ({ type, message }),
  }
  const call = (method: string, input: object) => handlers[method](input, context)
  return {
    events,
    join: (room: string, name?: string) => call("join", { room, name }) as Promise<Joined>,
    leave: (room: string, seat: Joined) => call("leave", { room, memberID: seat.memberID, secret: seat.secret }),
    beat: (room: string, seat: Joined) => call("beat", { room, memberID: seat.memberID, secret: seat.secret }),
    say: (room: string, seat: Joined, text: string) =>
      call("say", { room, memberID: seat.memberID, secret: seat.secret, text }),
    snapshot: (room: string) => call("snapshot", { room }) as Promise<Snapshot>,
    presence: (room: string) =>
      events.filter((e) => e.name === "presence" && (e.data as PresenceEvent).room === room).map((e) => e.data),
  }
}

const newRoom = () => `ses_${randomUUID().replaceAll("-", "")}`
const names = (snapshot: Snapshot) => snapshot.members.map((member) => member.name)

test("two plugin instances in different directories share one room", async () => {
  const storage = fakeStorage()
  const clock = { now: 1_800_000_000_000 }
  const a = await instance("/work/projA", storage, clock)
  const b = await instance("/work/projB", storage, clock)
  const room = newRoom()

  const ada = await a.join(room, "Ada")
  const bo = await b.join(room, "Bo")
  expect(names(ada)).toEqual(["Ada"])
  expect(names(bo)).toEqual(["Ada", "Bo"])
  expect(names(await a.snapshot(room))).toEqual(["Ada", "Bo"])
  expect(names(await b.snapshot(room))).toEqual(["Ada", "Bo"])
  expect(bo.members.map((member) => member.colour)).toEqual([PALETTE[0].colour, PALETTE[1].colour])

  clock.now += 1
  const { message } = (await b.say(room, bo, "hi Ada")) as { message: ChatMessage }
  expect(b.events.at(-1)).toEqual({ name: "chat", data: { room, message } satisfies ChatEvent })
  const seenByA = await a.snapshot(room)
  expect(seenByA.messages.map((m) => [m.from.name, m.text])).toEqual([["Bo", "hi Ada"]])
  expect((await a.join(room, "Cy")).messages).toEqual([message])
})

test("join and leave each announce the room's roster", async () => {
  const a = await instance("/work/projA", fakeStorage(), { now: 0 })
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  const bo = await a.join(room, "Bo")
  await a.leave(room, ada)
  const rosters = a.presence(room).map((event) => (event as PresenceEvent).members.map((member) => member.name))
  expect(rosters).toEqual([["Ada"], ["Ada", "Bo"], ["Bo"]])
  expect(bo.memberID).not.toBe(ada.memberID)
})

test("say and beat with a wrong secret are refused", async () => {
  const storage = fakeStorage()
  const a = await instance("/work/projA", storage, { now: 0 })
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  const forged = { ...ada, secret: "0".repeat(64) }
  expect(await a.say(room, forged, "pretending")).toEqual({ type: "not_member", message: expect.any(String) })
  expect(await a.beat(room, forged)).toEqual({ type: "not_member", message: expect.any(String) })
  expect(await a.beat(room, ada)).toEqual({})
  expect((await a.snapshot(room)).messages).toEqual([])
  expect(a.events.some((event) => event.name === "chat")).toBe(false)
})

test("empty and over-long chat text is refused", async () => {
  const a = await instance("/work/projA", fakeStorage(), { now: 0 })
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  expect(await a.say(room, ada, " \n ")).toMatchObject({ type: "invalid_text" })
  expect(await a.say(room, ada, "x".repeat(2_001))).toMatchObject({ type: "invalid_text" })
  expect((await a.snapshot(room)).messages).toEqual([])
})

test("leave removes a member at once and frees their colour", async () => {
  const a = await instance("/work/projA", fakeStorage(), { now: 0 })
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  await a.join(room, "Bo")

  expect(await a.leave(room, { ...ada, secret: "0".repeat(64) })).toEqual({})
  expect(names(await a.snapshot(room))).toEqual(["Ada", "Bo"])

  expect(await a.leave(room, ada)).toEqual({})
  expect(names(await a.snapshot(room))).toEqual(["Bo"])
  expect(await a.leave(room, ada)).toEqual({})
  expect(a.presence(room)).toHaveLength(3)

  const cy = await a.join(room, "Cy")
  expect(cy.members.find((member) => member.name === "Cy")?.colour).toEqual(PALETTE[0].colour)
})

test("after 15 s of silence the sweep drops a member once, across instances", async () => {
  const storage = fakeStorage()
  const clock = { now: 0 }
  const a = await instance("/work/projA", storage, clock, 5)
  const b = await instance("/work/projB", storage, clock, 5)
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  const bo = await b.join(room, "Bo")

  const [seenByA, seenByB] = [a.presence(room).length, b.presence(room).length]

  clock.now = 10_000
  expect(await b.beat(room, bo)).toEqual({})
  await Bun.sleep(30)
  expect([a.presence(room).length, b.presence(room).length]).toEqual([seenByA, seenByB])

  clock.now = 15_000
  await Bun.sleep(30)
  const announced = [...a.presence(room).slice(seenByA), ...b.presence(room).slice(seenByB)]
  expect(announced).toEqual([{ room, lifetime: expect.any(String), order: 3, members: [bo.members[1]] }])
  expect(await a.beat(room, ada)).toMatchObject({ type: "not_member" })
  expect(names(await a.snapshot(room))).toEqual(["Bo"])
})

test("after 503 messages only the newest 500 are kept", async () => {
  const storage = fakeStorage()
  const clock = { now: 1_800_000_000_000 }
  const a = await instance("/work/projA", storage, clock)
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  for (let i = 0; i < 503; i++) {
    clock.now += 1
    await a.say(room, ada, `message ${i}`)
  }
  expect([...storage.data.keys()].filter((key) => key.startsWith(`chat/${room}/`))).toHaveLength(500)
  const { messages } = await a.snapshot(room)
  expect(messages).toHaveLength(500)
  expect(messages[0].text).toBe("message 3")
  expect(messages.at(-1)?.text).toBe("message 502")
})

test("messages older than 7 days are dropped from history and storage", async () => {
  const storage = fakeStorage()
  const clock = { now: 1_800_000_000_000 }
  const a = await instance("/work/projA", storage, clock)
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  await a.say(room, ada, "old news")
  clock.now += 7 * DAY - 1
  expect((await a.snapshot(room)).messages.map((message) => message.text)).toEqual(["old news"])
  clock.now += 1
  expect((await a.snapshot(room)).messages).toEqual([])
  expect([...storage.data.keys()].filter((key) => key.startsWith(`chat/${room}/`))).toEqual([])
})

test("an idle room loses chat older than 7 days without anyone opening it", async () => {
  const storage = fakeStorage()
  const clock = { now: 1_800_000_000_000 }
  const a = await instance("/work/projA", storage, clock, 60_000, 5)
  const room = newRoom()
  const ada = await a.join(room, "Ada")
  await a.say(room, ada, "old news")
  await a.leave(room, ada)
  const stored = () => [...storage.data.keys()].filter((key) => key.startsWith(`chat/${room}/`))

  clock.now += 7 * DAY - 1
  await Bun.sleep(30)
  expect(stored()).toHaveLength(1)
  clock.now += 1
  await Bun.sleep(30)
  expect(stored()).toEqual([])
})

test("a room never sees another room's chat, even when one key starts with the other", async () => {
  const a = await instance("/work/projA", fakeStorage(), { now: 0 })
  const room = newRoom()
  const nested = `${room}/inner`
  await a.join(room, "Ada")
  const bo = await a.join(nested, "Bo")
  await a.say(nested, bo, "only for the inner room")
  expect((await a.snapshot(room)).messages).toEqual([])
  expect((await a.snapshot(nested)).messages.map((message) => message.text)).toEqual(["only for the inner room"])
})
