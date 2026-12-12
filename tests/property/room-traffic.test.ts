import { expect, test } from "bun:test"
import type { TestCase } from "@hegeldev/hegel"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { ChatEvent, ChatMessage, Joined } from "../../src/rpc.ts"
import { freshRoom, type Seat, startRoom } from "./support/room.ts"
import { Model, START } from "./support/schedule.ts"

// People with clashing names join two rooms, beat, talk, leave and go quiet, and some calls come with the wrong
// secret or the wrong room. Each test below replays the same kind of run and checks one promise of the server.

type Who = { who: number }
type Step =
  | { kind: "join"; room: 0 | 1; name: string | undefined }
  | ({ kind: "say"; as: "self" | "wrong secret" | "other room"; text: string } & Who)
  | ({ kind: "beat" } & Who)
  | ({ kind: "leave"; as: "self" | "wrong secret" } & Who)
  | { kind: "tick"; ms: number }

// Texts and whether chat accepts them, decided here rather than by parseText.
const TEXTS: Record<string, string | undefined> = {
  hi: "hi",
  "  hi  ": "hi",
  "": undefined,
  "   ": undefined,
  "\u0000": undefined,
  ["x".repeat(2_001)]: undefined,
  ["🦊".repeat(2_000)]: "🦊".repeat(2_000),
}
const who = gs.integers({ minValue: 0, maxValue: 5 })
const step = gs.oneOf(
  gs.composite<Step>((tc) => ({
    kind: "join",
    room: tc.draw(gs.sampledFrom([0, 1] as const)),
    name: tc.draw(gs.sampledFrom(["Ada", "Ada", " Ada ", "ada", "Bob", undefined])),
  })),
  gs.composite<Step>((tc) => ({
    kind: "say",
    who: tc.draw(who),
    as: tc.draw(gs.sampledFrom(["self", "self", "wrong secret", "other room"] as const)),
    text: tc.draw(gs.sampledFrom(Object.keys(TEXTS))),
  })),
  who.map((n): Step => ({ kind: "beat", who: n })),
  gs.composite<Step>((tc) => ({
    kind: "leave",
    who: tc.draw(who),
    as: tc.draw(gs.sampledFrom(["self", "wrong secret"] as const)),
  })),
  gs.sampledFrom([1_000, 9_000, 16_000]).map((ms): Step => ({ kind: "tick", ms })),
)

type Event = { name: string; data: unknown }
type Observe = (seen: {
  step: Step
  model: Model
  seats: Seat[]
  rooms: readonly [string, string]
  /** Events the server emitted during this step. */
  events: Event[]
  /** What the caller got back from this step's call, if there was one. */
  reply: unknown
  snapshots: readonly [Awaited<ReturnType<Server["snapshot"]>>, Awaited<ReturnType<Server["snapshot"]>>]
}) => void
type Server = Awaited<ReturnType<typeof startRoom>>

async function drive(tc: TestCase, observe: Observe) {
  const steps = tc.draw(gs.arrays(step, { maxSize: 40 }), "steps")
  const server = await startRoom(START)
  try {
    const rooms = [freshRoom(), freshRoom()] as const
    const model = new Model()
    const seats: Seat[] = []
    const other = (seat: Seat) => (seat.room === rooms[0] ? rooms[1] : rooms[0])

    for (const s of steps) {
      const before = server.events.length
      server.clock.now = model.now
      let reply: unknown
      if (s.kind === "join") {
        const joined = await server.join(rooms[s.room], s.name)
        reply = joined
        seats.push({ room: rooms[s.room], memberID: joined.memberID, secret: joined.secret })
        model.join(s.room)
        tc.note(`member ${seats.length - 1} joins room ${s.room} as ${JSON.stringify(s.name)}`)
      } else if (s.kind === "tick") {
        model.now += s.ms
        server.clock.now = model.now
        tc.note(`wait ${s.ms} ms`)
      } else if (seats.length > 0) {
        const n = s.who % seats.length
        const seat = seats[n]
        // Another member's secret, or a made-up one when there is nobody else.
        const wrong = { ...seat, secret: n + 1 < seats.length ? seats[n + 1].secret : "0".repeat(64) }
        if (s.kind === "beat") {
          reply = await server.beat(seat)
          if (model.present(n)) model.members[n].lastSeen = model.now
        } else if (s.kind === "leave") {
          reply = await server.leave(s.as === "self" ? seat : wrong)
          if (s.as === "self") model.members[n].left = true
        } else {
          const as = s.as === "self" ? seat : s.as === "wrong secret" ? wrong : { ...seat, room: other(seat) }
          reply = await server.say(as, s.text)
        }
        tc.note(`member ${n} ${s.kind}s${"as" in s && s.as !== "self" ? ` with the ${s.as}` : ""}`)
      }
      const snapshots = [await server.snapshot(rooms[0]), await server.snapshot(rooms[1])] as const
      observe({ step: s, model, seats, rooms, events: server.events.slice(before), reply, snapshots })
    }
  } finally {
    await server.stop()
  }
}

test("people with the same name keep separate seats: each joiner is listed, and one leaving keeps the rest", () =>
  hegel.testAsync((tc) =>
    drive(tc, ({ model, seats, snapshots }) => {
      for (const room of [0, 1] as const) {
        expect(snapshots[room].members.map((m) => m.memberID)).toEqual(model.roster(room).map((i) => seats[i].memberID))
      }
    }),
  ))

test("a member's secret is in its own join reply and nowhere else: no event, snapshot, reply or other join", () =>
  hegel.testAsync((tc) =>
    drive(tc, ({ step, seats, events, reply, snapshots }) => {
      const shown = JSON.stringify([
        events,
        snapshots,
        step.kind === "join" ? { ...(reply as Joined), secret: "" } : reply,
      ])
      for (const { secret } of seats) expect(shown.includes(secret)).toBe(false)
    }),
  ))

test("an accepted say is announced once, in its own room, and kept in send order; a refused say changes nothing", () => {
  const said: Record<string, ChatMessage[]> = {}
  return hegel.testAsync((tc) =>
    drive(tc, ({ step, model, seats, rooms, events, reply, snapshots }) => {
      for (const room of rooms) said[room] ??= []
      const chats = events.filter((event) => event.name === "chat").map((event) => event.data as ChatEvent)
      if (step.kind === "say" && seats.length > 0) {
        const n = step.who % seats.length
        const text = TEXTS[step.text]
        const accepted = step.as === "self" && model.present(n) && text !== undefined
        if (accepted) {
          const message = (reply as { message: ChatMessage }).message
          expect(message.text).toBe(text)
          expect(message.from.memberID).toBe(seats[n].memberID)
          expect(chats).toEqual([{ room: seats[n].room, message }])
          said[seats[n].room].push(message)
        } else {
          expect(reply).toEqual({
            type: step.as === "self" && model.present(n) ? "invalid_text" : "not_member",
            message: expect.any(String),
          })
          expect(chats).toEqual([])
        }
        expect(events.filter((event) => event.name === "presence")).toEqual([])
      } else {
        expect(chats).toEqual([])
      }
      // History is every accepted say in its room, in the order they were sent; nothing else.
      for (const room of [0, 1] as const) {
        expect(snapshots[room].messages).toEqual(said[rooms[room]])
      }
    }),
  )
})
