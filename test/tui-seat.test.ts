import { afterEach, expect, test } from "bun:test"
import type { LocationRef } from "@opencode/client"
import { PALETTE } from "../src/palette.ts"
import type { ChatMessage, Joined, Member } from "../src/rpc.ts"
import { openSeat, type SeatRpc } from "../src/tui/seat.ts"
import type { View } from "../src/tui/view.ts"

const ROOM = "ses_room"
const LOCATION: LocationRef = { directory: "/work/proj" }
const AT = { location: LOCATION }
const UNAVAILABLE = { type: "rpc.unavailable", message: "RPC is unavailable: together" }
const NOT_MEMBER = { type: "not_member", message: "Not in this room; join again" }
const INVALID = { type: "invalid_text", message: "Say 1 to 2,000 characters" }

type Method = "join" | "leave" | "beat" | "say" | "snapshot"

/** A reply of undefined means the plain answer a healthy host would give. */
type Behaviour = {
  readonly join?: (attempt: number, input: { readonly room: string; readonly name?: string }) => unknown
  readonly leave?: (attempt: number) => unknown
  readonly beat?: (attempt: number) => unknown
  readonly say?: (attempt: number) => unknown
  readonly snapshot?: (attempt: number) => unknown
}

const member = (slot: number, name: string): Member => ({
  memberID: `m${slot}`,
  name,
  initial: name.slice(0, 1).toUpperCase(),
  ...PALETTE[slot % PALETTE.length],
})

const seatFor = (name: string | undefined, attempt: number): Joined => ({
  lifetime: "one",
  order: 1,
  room: ROOM,
  memberID: `m${attempt}`,
  secret: `s${attempt}`,
  members: [{ ...member(attempt, name ?? `Guest ${attempt}`), memberID: `m${attempt}` }],
  messages: [],
})

const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

function harness(behaviour: Behaviour = {}, options: { name?: string; beatMs?: number } = {}) {
  const log: { method: Method; input: unknown; where: unknown }[] = []
  const views: View[] = []
  const attempts: Record<Method, number> = { join: 0, leave: 0, beat: 0, say: 0, snapshot: 0 }
  const record = (method: Method, input: unknown, where: unknown) => {
    log.push({ method, input, where })
    return ++attempts[method]
  }
  const rpc: SeatRpc = {
    join: async (input, where) => {
      const attempt = record("join", input, where)
      return behaviour.join?.(attempt, input) ?? seatFor(input.name, attempt)
    },
    leave: async (input, where) => {
      const attempt = record("leave", input, where)
      return behaviour.leave?.(attempt) ?? {}
    },
    beat: async (input, where) => {
      const attempt = record("beat", input, where)
      return behaviour.beat?.(attempt) ?? {}
    },
    say: async (input, where) => {
      const attempt = record("say", input, where)
      return behaviour.say?.(attempt) ?? {}
    },
    snapshot: async (input, where) => {
      const attempt = record("snapshot", input, where)
      return behaviour.snapshot?.(attempt) ?? snapshot([], [])
    },
  }
  const seat = openSeat({
    rpc,
    room: ROOM,
    location: LOCATION,
    beatMs: 10_000,
    ...options,
    onView: (view) => void views.push(view),
  })
  stops.push(seat.stop)
  return {
    seat,
    log,
    views,
    attempts,
    methods: () => log.map((entry) => entry.method),
    statuses: () => views.map((view) => view.status),
    last: () => views.at(-1),
    joined: () => views.at(-1)?.status === "joined",
  }
}

const snapshot = (members: readonly Member[], messages: readonly ChatMessage[]) => ({ room: ROOM, members, messages })

const until = async (what: string, ready: () => boolean) => {
  for (let tick = 0; tick < 400; tick++) {
    if (ready()) return
    await Bun.sleep(5)
  }
  throw new Error(`timed out waiting for ${what}`)
}

test("a freshly loaded plugin is retried until it answers, then the seat is in the room", async () => {
  const room = harness(
    { join: (attempt) => (attempt === 1 ? Promise.reject(UNAVAILABLE) : undefined) },
    { name: "Ada" },
  )
  expect(room.statuses()).toEqual(["connecting"])
  await until("the join to succeed", room.joined)
  expect(room.methods()).toEqual(["join", "join"])
  expect(room.last()).toEqual({
    status: "joined",
    room: ROOM,
    me: "m2",
    members: [{ ...member(2, "Ada"), memberID: "m2" }],
    messages: [],
  })
  expect(room.log.map((entry) => entry.where)).toEqual([AT, AT])
})

test("a join that fails for any other reason reports the reason and stops there", async () => {
  const room = harness({ join: () => Promise.reject({ type: "rpc.internal", message: "the host fell over" }) })
  await until("the failure", () => room.last()?.status === "failed")
  expect(room.last()).toEqual({ status: "failed", room: ROOM, reason: "the host fell over" })
  expect(room.methods()).toEqual(["join"])
})

test("a heartbeat the host rejects as a stranger joins again", async () => {
  const room = harness({ beat: (attempt) => (attempt === 1 ? Promise.reject(NOT_MEMBER) : undefined) }, { beatMs: 5 })
  await until("the second join", () => room.attempts.join === 2)
  expect(room.methods().slice(0, 4)).toEqual(["join", "beat", "leave", "join"])
  expect(room.last()).toMatchObject({ status: "joined", me: "m2" })
})

test("renaming leaves the room and joins it again under the new name", async () => {
  const room = harness({}, { name: "Ada" })
  await until("the first join", room.joined)
  await room.seat.rename("Bo")
  expect(room.methods()).toEqual(["join", "leave", "join"])
  expect(room.log[0].input).toEqual({ room: ROOM, name: "Ada" })
  expect(room.log[1].input).toEqual({ room: ROOM, memberID: "m1", secret: "s1" })
  expect(room.log[2].input).toEqual({ room: ROOM, name: "Bo" })
  expect(room.statuses()).toEqual(["connecting", "joined", "connecting", "joined"])
  expect(room.last()).toMatchObject({ members: [expect.objectContaining({ name: "Bo" })] })
})

test("a seat with no name lets the host name it", async () => {
  const room = harness()
  await until("the join", room.joined)
  expect(room.log[0].input).toEqual({ room: ROOM })
  expect(room.last()).toMatchObject({ members: [expect.objectContaining({ name: "Guest 1" })] })
})

test("stopping leaves the room", async () => {
  const room = harness()
  await until("the join", room.joined)
  await room.seat.stop()
  expect(room.methods()).toEqual(["join", "leave"])
  expect(room.last()).toEqual({ status: "idle" })
})

test("a seat won after stopping is given up, not shown", async () => {
  let answer: (joined: Joined) => void = () => {}
  const room = harness({ join: () => new Promise<Joined>((done) => (answer = done)) })
  await until("the join to be sent", () => room.attempts.join === 1)
  await room.seat.stop()
  expect(room.statuses()).toEqual(["connecting", "idle"])
  answer(seatFor("Ada", 1))
  await until("the late seat to be given up", () => room.attempts.leave === 1)
  expect(room.statuses()).toEqual(["connecting", "idle"])
  expect(room.log[1].input).toEqual({ room: ROOM, memberID: "m1", secret: "s1" })
})

test("a message refused because the seat expired is sent again after joining", async () => {
  const room = harness({ say: (attempt) => (attempt === 1 ? Promise.reject(NOT_MEMBER) : undefined) })
  await until("the join", room.joined)
  await room.seat.say("hi Bo")
  expect(room.methods()).toEqual(["join", "say", "leave", "join", "say"])
  expect(room.log.at(-1)?.input).toEqual({ room: ROOM, memberID: "m2", secret: "s2", text: "hi Bo" })
  expect(room.log.at(-1)?.where).toEqual(AT)
})

test("any other refusal comes back to the caller to show", async () => {
  const room = harness({ say: () => Promise.reject(INVALID) })
  await until("the join", room.joined)
  await expect(room.seat.say("")).rejects.toBe(INVALID)
  expect(room.methods()).toEqual(["join", "say"])
})

test("a reconnected stream takes a fresh snapshot", async () => {
  const heard: ChatMessage = { id: "c1", at: 7, from: member(1, "Bo"), text: "while you were away" }
  const room = harness({ snapshot: () => snapshot([member(0, "Ada"), member(1, "Bo")], [heard]) })
  await until("the join", room.joined)
  await room.seat.resync()
  expect(room.methods()).toEqual(["join", "beat", "snapshot"])
  expect(room.last()).toMatchObject({ status: "joined", messages: [heard] })
})

test("a reconnected stream after the host restarted joins again", async () => {
  const room = harness({ beat: () => Promise.reject(NOT_MEMBER) })
  await until("the join", room.joined)
  await room.seat.resync()
  expect(room.methods()).toEqual(["join", "beat", "leave", "join"])
  expect(room.last()).toMatchObject({ status: "joined", me: "m2" })
})

test("events handed to the seat reach the view", async () => {
  const room = harness()
  await until("the join", room.joined)
  room.seat.apply({
    type: "presence",
    event: { lifetime: "one", order: 1, room: ROOM, members: [member(0, "Ada"), member(1, "Bo")] },
  })
  expect(room.last()).toMatchObject({ members: [expect.objectContaining({ name: "Ada" }), { name: "Bo" }] })
  room.seat.apply({ type: "presence", event: { lifetime: "one", order: 1, room: "ses_other", members: [] } })
  expect(room.last()).toMatchObject({ members: [{ name: "Ada" }, { name: "Bo" }] })
})
