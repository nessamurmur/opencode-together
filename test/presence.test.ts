import { expect, test } from "bun:test"
import fc from "fast-check"
import { PALETTE } from "../src/palette.ts"
import { beat, expire, join, leave, type Presence, roster, sanitizeName } from "../src/presence.ts"

const SILENCE_LIMIT = 15_000
const ROOM = "room"

const gap = fc.oneof(fc.integer({ min: 0, max: 30_000 }), fc.constantFrom(14_999, 15_000, 15_001))

test("a member stays while every silence is under 15 s, and a beat after that fails", () => {
  fc.assert(
    fc.property(
      fc.array(fc.record({ gap, sweep: fc.boolean() }), { maxLength: 20 }),
      gap,
      fc.boolean(),
      (beats, queryGap, sweepAtQuery) => {
        const presence: Presence = new Map()
        let now = 1_000_000
        const seat = join(presence, ROOM, "Ada", now)
        const credentials = { room: ROOM, memberID: seat.member.memberID, secret: seat.secret }
        let present = true
        for (const step of beats) {
          now += step.gap
          if (step.sweep) expire(presence, now)
          present &&= step.gap < SILENCE_LIMIT
          expect(beat(presence, credentials, now)).toBe(present)
        }
        now += queryGap
        if (sweepAtQuery) expire(presence, now)
        present &&= queryGap < SILENCE_LIMIT
        expect(roster(presence, ROOM, now).map((member) => member.memberID)).toEqual(
          present ? [credentials.memberID] : [],
        )
      },
    ),
  )
})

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

const NOT_ALLOWED = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u
const invisible = fc.constantFrom(
  "\u0000",
  "\u001b",
  "\u007f",
  "\u0085",
  "\n",
  "\t",
  "\r",
  " ",
  "\u00a0",
  "\u3000",
  "\u200e",
  "\u200f",
  "\u202a",
  "\u202e",
  "\u2066",
  "\u2069",
  "\ud83e",
)
const unit = fc.oneof(
  fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
  invisible,
  fc.constantFrom("a", "Z", "é", "e\u0301", "🦊", "👩‍💻", "\u001b[31m", "\udd8a"),
)
const rawName = fc.oneof(
  fc.constant(undefined),
  fc.array(unit, { maxLength: 60, size: "max" }).map((units) => units.join("")),
)
const slot = fc.nat({ max: 50 })

test("a cleaned name is safe to show, short, trimmed, non-empty and stable", () => {
  fc.assert(
    fc.property(rawName, slot, (raw, n) => {
      const name = sanitizeName(raw, n)
      expect(name).not.toMatch(NOT_ALLOWED)
      expect(name.isWellFormed()).toBe(true)
      expect([...name].length).toBeLessThanOrEqual(24)
      expect(name).toBe(name.trim())
      expect(name).not.toBe("")
      expect(sanitizeName(name, n)).toBe(name)
    }),
  )
})

test("a name with nothing visible becomes Guest and the slot number", () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.constant(undefined),
        fc.array(invisible).map((units) => units.join("")),
      ),
      slot,
      (raw, n) => {
        expect(sanitizeName(raw, n)).toBe(`Guest ${n + 1}`)
      },
    ),
  )
})

test("names keep their visible text", () => {
  expect(sanitizeName("  Ada   Lovelace ", 0)).toBe("Ada Lovelace")
  expect(sanitizeName("  Bo\u001b[31m  ", 1)).toBe("Bo")
  expect(sanitizeName("\u202eevil\u202c name", 0)).toBe("evil name")
  expect(sanitizeName("🦊".repeat(30), 0)).toBe("🦊".repeat(24))
  expect(sanitizeName(`${"a".repeat(23)} b`, 0)).toBe("a".repeat(23))
})
