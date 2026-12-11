import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { DARK, LIGHT, PALETTE } from "../../src/palette.ts"
import { join, leave, type Presence, roster } from "../../src/presence.ts"
import { contrast } from "./support/wcag.ts"

const TEXT_CONTRAST = 4.5
const MARK_CONTRAST = 3
const MIN_ENTRIES = 8

test("the palette has at least 8 entries and each one is a 6-digit colour pair and an icon", () => {
  expect(PALETTE.length).toBeGreaterThanOrEqual(MIN_ENTRIES)
  for (const entry of PALETTE) {
    expect(entry.colour.dark).toMatch(/^#[0-9a-f]{6}$/)
    expect(entry.colour.light).toMatch(/^#[0-9a-f]{6}$/)
    expect(entry.icon.trim()).not.toBe("")
  }
})

test("every palette entry is readable on every supported background", () =>
  hegel.test((tc) => {
    const entry = tc.draw(gs.sampledFrom(PALETTE), "entry")
    const dark = tc.draw(gs.booleans(), "onDark")
    const background = tc.draw(gs.sampledFrom(dark ? DARK : LIGHT), "background")
    const colour = dark ? entry.colour.dark : entry.colour.light
    const ratio = contrast(colour, background)
    tc.note(`${entry.icon} ${colour} on ${background} is ${ratio.toFixed(2)}:1`)
    expect(ratio).toBeGreaterThanOrEqual(TEXT_CONTRAST)
    expect(ratio).toBeGreaterThanOrEqual(MARK_CONTRAST)
  }))

test("the contrast calculation is symmetric, between 1 and 21, and 1 for equal colours", () =>
  hegel.test((tc) => {
    const hex = gs.integers({ minValue: 0, maxValue: 0xffffff }).map((n) => `#${n.toString(16).padStart(6, "0")}`)
    const a = tc.draw(hex, "a")
    const b = tc.draw(hex, "b")
    expect(contrast(a, b)).toBeCloseTo(contrast(b, a), 10)
    expect(contrast(a, b)).toBeGreaterThanOrEqual(1)
    expect(contrast(a, b)).toBeLessThanOrEqual(21.0000001)
    expect(contrast(a, a)).toBeCloseTo(1, 10)
  }))

type Step = { kind: "join" | "leave"; who: number }

// Join and leave in one room. A joiner must not take an icon or colour that someone present already has while one is free.
function joinersGetFreeEntries(tc: hegel.TestCase, fullRoomsAllowed: boolean) {
  // A crowd comes first, then people come and go, because repeats only show after the room has been over full.
  const crowd = tc.draw(gs.integers({ minValue: 0, maxValue: 14 }), "crowd")
  const later = tc.draw(
    gs.arrays(
      gs.oneOf<Step>(
        gs.just({ kind: "join", who: 0 }),
        gs.record({ kind: gs.just("leave"), who: gs.integers({ minValue: 0, maxValue: 14 }) }),
      ),
      { maxSize: 20 },
    ),
    "later",
  )
  const steps = [...Array.from({ length: crowd }, (): Step => ({ kind: "join", who: 0 })), ...later]
  const presence: Presence = new Map()
  const seats: { room: string; memberID: string; secret: string }[] = []
  for (const step of steps) {
    if (step.kind === "join") {
      const before = roster(presence, "room", 0)
      // The spec promises distinct entries up to the palette size, so the first property never asks for more people.
      if (!fullRoomsAllowed && before.length >= PALETTE.length) continue
      const seat = join(presence, "room", `P${seats.length}`, 0)
      seats.push({ room: "room", memberID: seat.member.memberID, secret: seat.secret })
      tc.note(`join as member ${seats.length - 1}, with ${before.length} already in the room`)
      if (before.length < PALETTE.length) {
        const { icon, colour } = seat.member
        expect(before.map((member) => member.icon)).not.toContain(icon)
        expect(before.map((member) => member.colour.dark)).not.toContain(colour.dark)
        expect(before.map((member) => member.colour.light)).not.toContain(colour.light)
      }
    } else if (seats.length > 0) {
      const who = step.who % seats.length
      leave(presence, seats[who])
      tc.note(`member ${who} leaves`)
    }
  }
}

test("people in one room get distinct icons and colours up to the palette size", () =>
  hegel.test((tc) => joinersGetFreeEntries(tc, false)))

// Known bug, found by this property: past 8 joiners a later joiner can repeat an entry although one is free. Remove
// `.failing` when it is fixed.
test.failing("a joiner gets a free icon and colour whenever the room has one, even after a crowd came and went", () =>
  hegel.test((tc) => joinersGetFreeEntries(tc, true), { testCases: 1_000 }))
