import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { RoomRpc } from "../src/desktop.cjs"
import { createRoom, MAX_MESSAGES, mergeMessages, problemText, retryUnavailable, submitDraft } from "../src/desktop.cjs"
import type { ChatEvent, ChatMessage, Member, PresenceEvent } from "../src/rpc.ts"

test("the Desktop renderer can load the plugin without a process global", async () => {
  const bundle = await Bun.file(new URL("../src/desktop.cjs", import.meta.url)).text()
  const setup = runInNewContext(`${bundle}\nmodule.exports.default.setup`, { module: {}, require })
  expect(typeof setup).toBe("function")
})

const member = (name: string, memberID = name): Member => ({
  memberID,
  name,
  initial: name[0] ?? "?",
  icon: "🦊",
  colour: { dark: "#ffa657", light: "#a04100" },
})
const message = (id: string, at: number, text = id): ChatMessage => ({ id, at, from: member("Ada"), text })
type Input = Record<string, string>
const unavailable = { type: "rpc.unavailable", message: "RPC is unavailable: together" }

/** A stand-in for `server.client.rpc(Together)`: records calls, and lets a test fail or push events. */
function fakeRpc() {
  const calls: { method: string; input: Input; location: unknown }[] = []
  const handlers = new Map<string, Set<(event: { data: unknown }) => void>>()
  const fail: Record<string, unknown[]> = {}
  let seats = 0
  let roster = [member("Ada")]
  let history: ChatMessage[] = []
  const call = (method: string, result: (input: Input) => unknown) => async (input: Input, location: unknown) => {
    calls.push({ method, input, location })
    const error = fail[method]?.shift()
    if (error) throw error
    return result(input)
  }
  const rpc = {
    join: call("join", () => ({
      room: "s1",
      members: roster,
      messages: history,
      memberID: `seat${++seats}`,
      secret: `secret${seats}`,
    })),
    leave: call("leave", () => ({})),
    beat: call("beat", () => ({})),
    say: call("say", (input) => ({ message: message(`said-${input.text}`, 1_000, input.text) })),
    snapshot: call("snapshot", () => ({ room: "s1", members: roster, messages: history })),
    events: {
      on(name: string, handler: (event: { data: unknown }) => void) {
        const set = handlers.get(name) ?? new Set()
        handlers.set(name, set)
        set.add(handler)
        return () => set.delete(handler)
      },
    },
  }
  return {
    rpc: rpc as unknown as RoomRpc,
    calls,
    fail,
    emit: (name: string, data: PresenceEvent | ChatEvent) => {
      for (const handler of handlers.get(name) ?? []) handler({ data })
    },
    listening: () => [...handlers.values()].reduce((n, set) => n + set.size, 0),
    setRoom: (members: Member[], messages: ChatMessage[]) => {
      roster = members
      history = messages
    },
    count: (method: string) => calls.filter((c) => c.method === method).length,
  }
}

const location = { directory: "/somewhere" }
const BEAT = 10
const quick = { beatMs: BEAT, retry: <T>(call: () => Promise<T>) => call() }
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5)
  expect(done()).toBe(true)
}

test("joins the session's room with its own location and shows the roster", async () => {
  const fake = fakeRpc()
  fake.setRoom([member("Ada"), member("Bo")], [message("m1", 1)])
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  expect(room.state.status).toBe("connecting")
  room.start()
  await until(() => room.state.status === "joined")
  expect(fake.calls[0]).toEqual({ method: "join", input: { room: "s1" }, location })
  expect(room.state.members.map((m: Member) => m.name)).toEqual(["Ada", "Bo"])
  expect(room.state.messages.map((m: ChatMessage) => m.id)).toEqual(["m1"])
  await room.stop()
})

test("retries the first calls while the plugin is unavailable, saying only that it is connecting", async () => {
  const fake = fakeRpc()
  fake.fail.join = [unavailable, unavailable]
  const sleeps: number[] = []
  const room = createRoom({
    rpc: fake.rpc,
    room: "s1",
    location,
    retry: (call) => retryUnavailable(call, { sleep: async (ms) => void sleeps.push(ms) }),
  })
  room.start()
  expect(room.state.status).toBe("connecting")
  await until(() => room.state.status === "joined")
  expect(fake.count("join")).toBe(3)
  expect(sleeps).toEqual([250, 250])
  await room.stop()
})

test("keeps trying after the retries run out, and flags that the host has no room", async () => {
  const fake = fakeRpc()
  fake.fail.join = [unavailable, unavailable]
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  room.start()
  await until(() => room.state.unavailable)
  expect(room.state.status).toBe("connecting")
  await until(() => room.state.status === "joined")
  expect(room.state.unavailable).toBe(false)
  await room.stop()
})

test("sends a heartbeat with the seat every interval", async () => {
  const fake = fakeRpc()
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  room.start()
  await until(() => fake.count("beat") >= 3)
  const beat = fake.calls.find((c) => c.method === "beat")
  expect(beat).toEqual({ method: "beat", input: { room: "s1", memberID: "seat1", secret: "secret1" }, location })
  await room.stop()
})

test("follows presence and chat events for its own room only, and never doubles a message", async () => {
  const fake = fakeRpc()
  fake.setRoom([member("Ada")], [message("m1", 1)])
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  room.start()
  await until(() => room.state.status === "joined")
  fake.emit("presence", { lifetime: "one", order: 1, room: "other", members: [member("Zed")] })
  fake.emit("chat", { room: "other", message: message("x", 5) })
  expect(room.state.members.map((m: Member) => m.name)).toEqual(["Ada"])
  fake.emit("presence", { lifetime: "one", order: 1, room: "s1", members: [member("Ada"), member("Bo")] })
  fake.emit("chat", { room: "s1", message: message("m2", 2) })
  fake.emit("chat", { room: "s1", message: message("m2", 2) })
  fake.emit("chat", { room: "s1", message: message("m1", 1) })
  expect(room.state.members.map((m: Member) => m.name)).toEqual(["Ada", "Bo"])
  expect(room.state.messages.map((m: ChatMessage) => m.id)).toEqual(["m1", "m2"])
  await room.stop()
})

test("say sends as this seat and shows the message at once; a host error reaches the caller", async () => {
  const fake = fakeRpc()
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  await expect(room.say("too early")).rejects.toThrow()
  room.start()
  await until(() => room.state.status === "joined")
  await room.say("hello")
  expect(fake.calls.find((c) => c.method === "say")?.input).toEqual({
    room: "s1",
    memberID: "seat1",
    secret: "secret1",
    text: "hello",
  })
  expect(room.state.messages.map((m: ChatMessage) => m.text)).toEqual(["hello"])
  const rejected = { type: "invalid_text", message: "Say 1 to 2,000 characters" }
  fake.fail.say = [rejected]
  await expect(room.say("")).rejects.toBe(rejected)
  await room.stop()
})

test("joins again when the host no longer knows the seat", async () => {
  const fake = fakeRpc()
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  room.start()
  await until(() => room.state.status === "joined")
  fake.fail.beat = [{ type: "not_member", message: "Not in this room; join again" }]
  await until(() => fake.count("join") === 2)
  await until(() => fake.calls.some((c) => c.method === "beat" && c.input.memberID === "seat2"))
  expect(room.state.status).toBe("joined")
  await room.stop()
})

test("goes offline when the heartbeat fails, then reads the room again once it works", async () => {
  const fake = fakeRpc()
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  room.start()
  await until(() => room.state.status === "joined")
  fake.fail.beat = [new Error("fetch failed"), new Error("fetch failed")]
  await until(() => room.state.status === "offline")
  fake.setRoom([member("Ada"), member("Cy")], [message("late", 9)])
  await until(() => room.state.status === "joined")
  expect(fake.count("snapshot")).toBe(1)
  expect(room.state.members.map((m: Member) => m.name)).toEqual(["Ada", "Cy"])
  expect(room.state.messages.map((m: ChatMessage) => m.id)).toEqual(["late"])
  expect(fake.count("join")).toBe(1)
  await room.stop()
})

test("stop leaves the room, stops listening and stops the heartbeat", async () => {
  const fake = fakeRpc()
  const room = createRoom({ rpc: fake.rpc, room: "s1", location, ...quick })
  room.start()
  await until(() => room.state.status === "joined")
  expect(fake.listening()).toBe(2)
  await room.stop()
  expect(fake.calls.at(-1)).toEqual({
    method: "leave",
    input: { room: "s1", memberID: "seat1", secret: "secret1" },
    location,
  })
  expect(fake.listening()).toBe(0)
  const beats = fake.count("beat")
  await Bun.sleep(BEAT * 4)
  expect(fake.count("beat")).toBe(beats)
})

test("stopping while the join is still in flight leaves straight after it", async () => {
  const fake = fakeRpc()
  fake.fail.join = [unavailable]
  const room = createRoom({
    rpc: fake.rpc,
    room: "s1",
    location,
    retry: (call) => retryUnavailable(call, { delayMs: 20 }),
  })
  room.start()
  await room.stop()
  await until(() => fake.count("leave") === 1)
  expect(fake.calls.find((c) => c.method === "leave")?.input.memberID).toBe("seat1")
})

test("merging messages keeps them in time order, drops repeats and keeps the newest 500", () =>
  hegel.test((tc) => {
    const batch = gs.arrays(gs.integers({ minValue: 0, maxValue: 900 }), { maxSize: 700 })
    const a = tc.draw(batch, "a")
    const b = tc.draw(batch, "b")
    // The same id always carries the same message, as in a real room.
    const make = (ids: number[]) => ids.map((id) => message(`m${id}`, id * 10 + (id % 7)))
    const merged: ChatMessage[] = mergeMessages(mergeMessages([], make(a)), make(b))
    const ids = merged.map((m) => m.id)
    const union = new Set([...make(a), ...make(b)].map((m) => m.id))
    expect(new Set(ids).size).toBe(ids.length)
    expect(merged.length).toBe(Math.min(union.size, MAX_MESSAGES))
    expect(merged.every((m, i) => i === 0 || (merged[i - 1] as ChatMessage).at <= m.at)).toBe(true)
    expect(mergeMessages(merged, merged)).toEqual(merged)
  }))

test("a draft typed while a send is pending is kept; the sent text is not sent twice", async () => {
  const field = { value: "  Is this ready?  " }
  const sent: string[] = []
  let finish = () => {}
  const pending = submitDraft(field, (text) => {
    sent.push(text)
    return new Promise<void>((done) => {
      finish = done
    })
  })
  expect(field.value).toBe("")
  field.value = "I can review it"
  finish()
  expect(await pending).toBeUndefined()
  expect(sent).toEqual(["Is this ready?"])
  expect(field.value).toBe("I can review it")
})

test("a failed send puts the text back, unless something new was typed meanwhile", async () => {
  const failing = () => Promise.reject({ type: "invalid_text" })
  const untouched = { value: "hello" }
  expect(await submitDraft(untouched, failing)).toEqual({ type: "invalid_text" })
  expect(untouched.value).toBe("hello")

  const edited = { value: "hello" }
  const result = submitDraft(edited, () => {
    edited.value = "newer draft"
    return Promise.reject({ type: "not_member" })
  })
  await result
  expect(edited.value).toBe("newer draft")
  expect(await submitDraft({ value: "   " }, failing)).toBeUndefined()
})

test("says what went wrong in plain words", () => {
  expect(problemText({ type: "not_member" })).toContain("dropped")
  expect(problemText({ type: "invalid_text" })).toContain("2,000")
  expect(problemText(new Error("fetch failed"))).toBe("Could not send that message.")
})

test("a failed send keeps the draft after switching sessions", async () => {
  const values: Record<string, string> = { first: "hello", second: "other room" }
  const saved = { key: "first", drafts: { update: (edit: (state: typeof values) => void) => edit(values) } }
  const field = { value: values.first }
  const send = Promise.withResolvers<void>()
  const pending = submitDraft(field, () => send.promise, saved)
  expect(field.value).toBe("")
  expect(values.first).toBe("hello")
  send.reject(new Error("offline"))
  expect(await pending).toBeInstanceOf(Error)
  expect(values).toEqual({ first: "hello", second: "other room" })
})

test("a successful send clears only its original draft, even after navigating away", async () => {
  const values: Record<string, string> = { first: "hello", second: "other room" }
  const saved = { key: "first", drafts: { update: (edit: (state: typeof values) => void) => edit(values) } }
  const pending = submitDraft({ value: values.first }, async () => {}, saved)
  values.first = "next"
  await pending
  expect(values.first).toBe("next")
  await submitDraft({ value: values.first }, async () => {}, saved)
  expect(values).toEqual({ second: "other room" })
})

test("a paste of 2,000 code points fits after dropping control characters and surrounding whitespace", async () => {
  const text = "🦊".repeat(2000)
  const sent: string[] = []
  await submitDraft({ value: ` \u0007${text}\n` }, async (value) => {
    sent.push(value)
  })
  expect(sent).toEqual([text])
})
