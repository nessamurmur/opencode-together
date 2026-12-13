import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { PALETTE } from "../src/palette.ts"
import type { ChatMessage, Member } from "../src/rpc.ts"
import { chatLayout, pickName, rosterOrder, step, type View } from "../src/tui/view.ts"

const ROOM = "ses_a"
const OTHER = "ses_b"

const member = (slot: number, name: string): Member => ({
  memberID: `m${slot}`,
  name,
  initial: name.slice(0, 1).toUpperCase(),
  ...PALETTE[slot % PALETTE.length],
})
const ada = member(0, "Ada")
const bo = member(1, "Bo")
const cy = member(2, "Cy")

const said = (id: string, at: number, from: Member = ada): ChatMessage => ({ id, at, from, text: `message ${id}` })

const IDLE: View = { status: "idle" }
const connecting = (room = ROOM) => step(IDLE, { type: "connecting", room })
const joined = (members: readonly Member[] = [ada, bo], messages: readonly ChatMessage[] = [], me = ada) =>
  step(connecting(), {
    type: "joined",
    joined: { lifetime: "one", order: 1, room: ROOM, memberID: me.memberID, secret: "secret", members, messages },
  })
const chat = (view: View, message: ChatMessage, room = ROOM) => step(view, { type: "chat", event: { room, message } })
const texts = (view: View) => (view.status === "joined" ? view.messages.map((message) => message.id) : undefined)

test("joining a room shows the roster, which member I am and the history so far", () => {
  expect(connecting()).toEqual({ status: "connecting", room: ROOM })
  expect(joined([ada, bo], [said("a", 2), said("b", 1)])).toEqual({
    status: "joined",
    room: ROOM,
    me: ada.memberID,
    members: [ada, bo],
    messages: [said("b", 1), said("a", 2)],
  })
})

test("with no session open, only connecting changes anything", () => {
  const steps = [
    {
      type: "joined",
      joined: {
        lifetime: "one",
        order: 1,
        room: ROOM,
        memberID: ada.memberID,
        secret: "s",
        members: [ada],
        messages: [],
      },
    },
    { type: "snapshot", snapshot: { lifetime: "one", order: 1, room: ROOM, members: [ada], messages: [] } },
    { type: "presence", event: { lifetime: "one", order: 1, room: ROOM, members: [ada] } },
    { type: "chat", event: { room: ROOM, message: said("a", 1) } },
    { type: "failed", reason: "nobody asked" },
    { type: "idle" },
  ] as const
  for (const next of steps) expect(step(IDLE, next)).toBe(IDLE)
})

test("a room only ever shows its own members and chat", () => {
  const view = connecting(ROOM)
  const elsewhere = {
    type: "joined",
    joined: { lifetime: "one", order: 1, room: OTHER, memberID: bo.memberID, secret: "s", members: [bo], messages: [] },
  } as const
  expect(step(view, elsewhere)).toBe(view)

  const mine = joined([ada], [said("a", 1)])
  expect(step(mine, { type: "presence", event: { lifetime: "one", order: 1, room: OTHER, members: [bo, cy] } })).toBe(
    mine,
  )
  expect(
    step(mine, {
      type: "snapshot",
      snapshot: { lifetime: "one", order: 1, room: OTHER, members: [bo], messages: [said("x", 9)] },
    }),
  ).toBe(mine)
  expect(chat(mine, said("x", 9, bo), OTHER)).toBe(mine)
})

test("presence and chat wait until I am in the room", () => {
  for (const view of [connecting(), step(connecting(), { type: "failed", reason: "no" })]) {
    expect(step(view, { type: "presence", event: { lifetime: "one", order: 1, room: ROOM, members: [ada, bo] } })).toBe(
      view,
    )
    expect(chat(view, said("a", 1))).toBe(view)
    expect(
      step(view, {
        type: "snapshot",
        snapshot: { lifetime: "one", order: 1, room: ROOM, members: [ada], messages: [] },
      }),
    ).toBe(view)
  }
})

test("presence replaces the roster and leaves the chat alone", () => {
  const view = step(joined([ada, bo], [said("a", 1)]), {
    type: "presence",
    event: { lifetime: "one", order: 1, room: ROOM, members: [ada, cy] },
  })
  expect(view).toMatchObject({ status: "joined", members: [ada, cy] })
  expect(texts(view)).toEqual(["a"])
})

test("chat shows oldest first, and a message that arrives twice shows once", () => {
  let view = joined([ada, bo], [said("a", 1)])
  view = chat(view, said("c", 3, bo))
  view = chat(view, said("b", 2))
  view = chat(view, said("c", 3, bo))
  expect(texts(view)).toEqual(["a", "b", "c"])
})

test("a snapshot after a reconnect merges with what the stream already delivered", () => {
  const view = step(joined([ada], [said("a", 1), said("b", 2)]), {
    type: "snapshot",
    snapshot: { lifetime: "one", order: 1, room: ROOM, members: [ada, bo], messages: [said("b", 2), said("c", 3, bo)] },
  })
  expect(view).toMatchObject({ status: "joined", members: [ada, bo] })
  expect(texts(view)).toEqual(["a", "b", "c"])
})

test("a failure keeps the room and its reason, and connecting or idle clears it", () => {
  const failed = step(connecting(), { type: "failed", reason: "RPC is unavailable: together" })
  expect(failed).toEqual({ status: "failed", room: ROOM, reason: "RPC is unavailable: together" })
  expect(step(joined(), { type: "failed", reason: "gone" })).toEqual({ status: "failed", room: ROOM, reason: "gone" })
  expect(step(failed, { type: "connecting", room: OTHER })).toEqual({ status: "connecting", room: OTHER })
  expect(step(joined(), { type: "idle" })).toEqual(IDLE)
})

const POOL = Array.from({ length: 700 }, (_, i) => said(`m${i}`, 1_700_000_000_000 + ((i * 7919) % 400)))
test("the newest 500 messages are kept, one copy each, in the order every client agrees on", () =>
  hegel.test((tc) => {
    // Enough distinct messages that the 500-message cap bites, with repeats landing anywhere in the stream.
    const distinct = tc.draw(gs.integers({ minValue: 400, maxValue: POOL.length }), "distinct")
    const repeats = tc.draw(
      gs.arrays(gs.integers({ minValue: 0, maxValue: distinct - 1 }), { maxSize: 300 }),
      "repeats",
    )
    const indexes = tc.draw(gs.permutations([...Array(distinct).keys(), ...repeats]), "arrivals")
    let view = joined()
    for (const index of indexes) view = chat(view, POOL[index])
    const expected = [...new Set(indexes)]
      .map((index) => POOL[index])
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(-500)
      .map((message) => message.id)
    expect(texts(view)).toEqual(expected)
  }))

test("the roster puts me first and keeps the host's join order after that", () => {
  expect(rosterOrder(joined([ada, bo, cy], [], bo)).map((member) => member.name)).toEqual(["Bo", "Ada", "Cy"])
  expect(rosterOrder(joined([ada, bo, cy], [], ada)).map((member) => member.name)).toEqual(["Ada", "Bo", "Cy"])
  expect(rosterOrder(connecting())).toEqual([])
  expect(rosterOrder(IDLE)).toEqual([])
})

test("my chosen name wins over the environment, and a blank name lets the host name me", () => {
  expect(pickName("Env", "Chosen")).toBe("Chosen")
  expect(pickName("Env", undefined)).toBe("Env")
  expect(pickName("  Env  ", "   ")).toBe("Env")
  expect(pickName("", undefined)).toBeUndefined()
  expect(pickName(" \t ", "")).toBeUndefined()
  expect(pickName(undefined, undefined)).toBeUndefined()
  expect(pickName(undefined, "  Ada  ")).toBe("Ada")
})

test("a crowded roster scrolls in a chat panel: it keeps me, a message row and the input", () =>
  hegel.test((tc) => {
    const panel = tc.draw(gs.integers({ minValue: 8, maxValue: 200 }), "panel rows")
    const people = tc.draw(gs.integers({ minValue: 0, maxValue: 500 }), "people")
    const { roster, messages } = chatLayout(panel, people)
    // The heading and me, however crowded the room is.
    expect(roster).toBeGreaterThanOrEqual(2)
    expect(roster).toBeLessThanOrEqual(1 + Math.max(1, people))
    expect(messages).toBeGreaterThanOrEqual(1)
    // Padding, gaps and the input line are the other 5 rows: everything fits the panel exactly.
    expect(roster + messages + 5).toBe(panel)
    // A roster that already fits inside 40% of the panel is not cut.
    if (1 + Math.max(1, people) <= Math.floor(panel * 0.4)) expect(roster).toBe(1 + Math.max(1, people))
  }))

test("8 people in a 12-row terminal keep a message row and the input; a small room is not cut", () => {
  // 12 terminal rows leave a panel of 11 once the header line is taken.
  expect(chatLayout(11, 8)).toEqual({ roster: 4, messages: 2 })
  expect(chatLayout(44, 3)).toEqual({ roster: 4, messages: 35 })
  expect(chatLayout(8, 50)).toEqual({ roster: 2, messages: 1 })
})
