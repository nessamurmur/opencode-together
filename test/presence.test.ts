import { expect, test } from "bun:test"
import { PALETTE } from "../src/palette.ts"
import { beat, join, leave, type Presence, roster, sanitizeName } from "../src/presence.ts"

const ROOM = "room"

test("a beat with a wrong secret fails and does not keep the member", () => {
  const presence: Presence = new Map()
  const seat = join(presence, ROOM, "Ada", 0)
  expect(beat(presence, { room: ROOM, memberID: seat.member.memberID, secret: "0".repeat(64) }, 10_000)).toBe(false)
  expect(roster(presence, ROOM, 15_000)).toEqual([])
})

test("members get the lowest free slot, and a slot is free again after its member leaves", () => {
  const presence: Presence = new Map()
  const ada = join(presence, ROOM, "Ada", 0)
  const bo = join(presence, ROOM, "Bo", 0)
  expect([ada.member.colour, bo.member.colour]).toEqual([PALETTE[0].colour, PALETTE[1].colour])
  expect([ada.member.icon, bo.member.icon]).toEqual([PALETTE[0].icon, PALETTE[1].icon])

  expect(leave(presence, { room: ROOM, memberID: ada.member.memberID, secret: ada.secret })).toBe(true)
  const cy = join(presence, ROOM, "Cy", 0)
  expect(cy.member.colour).toEqual(PALETTE[0].colour)
  expect(roster(presence, ROOM, 0).map((member) => member.name)).toEqual(["Bo", "Cy"])
})

test("an expired member's slot is free for the next joiner", () => {
  const presence: Presence = new Map()
  join(presence, ROOM, "Ada", 0)
  const bo = join(presence, ROOM, "Bo", 15_000)
  expect(bo.member.colour).toEqual(PALETTE[0].colour)
})

test("the palette wraps after its last entry", () => {
  const presence: Presence = new Map()
  const seats = Array.from({ length: PALETTE.length + 1 }, (_, i) => join(presence, ROOM, `P${i}`, 0))
  expect(seats.at(-1)?.member.icon).toBe(PALETTE[0].icon)
})

test("every member has a name, an icon, a colour and an upper-case initial", () => {
  const presence: Presence = new Map()
  const names = ["ada", "émile", "👩‍💻 dev", undefined]
  const members = names.map((name) => join(presence, ROOM, name, 0).member)
  expect(members.map((member) => member.initial)).toEqual(["A", "É", "👩‍💻", "G"])
  for (const member of members) {
    expect(member.icon).not.toBe("")
    expect(member.colour.dark).toMatch(/^#[0-9a-f]{6}$/)
  }
})

test("names keep their visible text", () => {
  expect(sanitizeName("  Ada   Lovelace ", 0)).toBe("Ada Lovelace")
  expect(sanitizeName("  Bo\u001b[31m  ", 1)).toBe("Bo")
  expect(sanitizeName("\u202eevil\u202c name", 0)).toBe("evil name")
  expect(sanitizeName("🦊".repeat(30), 0)).toBe("🦊".repeat(24))
  expect(sanitizeName(`${"a".repeat(23)} b`, 0)).toBe("a".repeat(23))
})
