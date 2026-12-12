import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { desktopLayout, roster as desktopRoster, unread as desktopUnread } from "../../src/desktop.cjs"
import { PALETTE } from "../../src/palette.ts"
import { join, type Presence } from "../../src/presence.ts"
import { senderLabels, terminalLayout, roster as tuiRoster, unread as tuiUnread } from "../../src/tui/view.ts"

test("terminal labels are unique even when names and palette entries repeat", () =>
  hegel.test((tc) => {
    const name = gs.oneOf(gs.sampledFrom(["Sam", "Sam 2", "Sam (fox)", "Sam (you)"]), gs.text({ maxSize: 24 }))
    const slot = gs.integers({ minValue: 0, maxValue: PALETTE.length - 1 })
    const room = tc.draw(gs.arrays(gs.record({ name, slot }), { minSize: 2, maxSize: 32 }), "room")
    const seats: Presence = new Map()
    const members = room.map(({ name, slot }) => ({ ...join(seats, "room", name, 0).member, ...PALETTE[slot] }))
    const index = tc.draw(gs.integers({ minValue: 0, maxValue: members.length - 1 }), "me")
    const label = senderLabels(members, members[index].memberID)
    const labels = members.map((member) => label(member))
    tc.note(labels.join(", "))
    expect(new Set(labels).size).toBe(members.length)
  }))

test("Desktop uses the full width on mobile and until both minima fit", () => {
  for (const width of [390, 767, 768, 799])
    expect(desktopLayout(width)).toEqual({ session: 0, chat: width, divider: 0 })
  expect(desktopLayout(800)).toEqual({ session: 480, chat: 320, divider: 0 })
  expect(desktopLayout(1280)).toEqual({ session: 920, chat: 360, divider: 0 })
  expect(desktopLayout(1280, 260).chat).toBe(320)
  expect(desktopLayout(1280, 500).chat).toBe(420)
})

test("terminal uses every cell up to 107, then reserves a divider and at least 50 session cells", () => {
  for (const width of [80, 107]) expect(terminalLayout(width)).toEqual({ session: 0, chat: width, divider: 0 })
  expect(terminalLayout(108, 75)).toEqual({ session: 50, chat: 57, divider: 1 })
  expect(terminalLayout(120)).toEqual({ session: 85, chat: 34, divider: 1 })
})

test("the panes fit without overlap and the session keeps its minimum on every split", () =>
  hegel.test((tc) => {
    const width = tc.draw(gs.integers({ minValue: 1, maxValue: 8192 }), "width")
    const preferred = tc.draw(gs.integers({ minValue: 1, maxValue: 1024 }), "preferred")
    for (const [layout, threshold, floor, gap] of [
      [desktopLayout, 800, 480, 0],
      [terminalLayout, 108, 50, 1],
    ] as const) {
      const { session, chat, divider } = layout(width, preferred)
      expect(session + divider + chat).toBe(width)
      if (width < threshold) {
        expect(chat).toBe(width)
        expect(session).toBe(0)
        expect(divider).toBe(0)
      } else {
        expect(session).toBeGreaterThanOrEqual(floor)
        expect(divider).toBe(gap)
        expect(chat).toBeGreaterThanOrEqual(gap ? 24 : 320)
        if (!gap) expect(chat).toBeLessThanOrEqual(420)
      }
    }
  }))

for (const [client, roster, unread] of [
  ["Desktop", desktopRoster, desktopUnread],
  ["TUI", tuiRoster, tuiUnread],
] as const) {
  test(`${client} only others add unread while hidden or reading back, and reaching the bottom clears it`, () => {
    const hidden = unread(0, false, false)
    expect(hidden).toBe(1)
    const scrolledUp = unread(hidden, false, false)
    expect(scrolledUp).toBe(2)
    expect(unread(scrolledUp, true, false)).toBe(2)
    expect(unread(scrolledUp, false, true)).toBe(0)
    expect(unread(0, true, true)).toBe(0)
  })

  test(`${client} the roster puts you first, keeps join order and expands the remaining 18 in place`, () => {
    const seats: Presence = new Map()
    const members = Array.from({ length: 24 }, (_, i) => join(seats, "room", String(i), 0).member)
    const me = members[10]
    const others = members.filter((member) => member !== me)
    expect(roster(members, me.memberID)).toEqual({ people: [me, ...others.slice(0, 5)], more: 18 })
    expect(roster(members, me.memberID, true)).toEqual({ people: [me, ...others], more: 0 })
    expect(roster([me], me.memberID)).toEqual({ people: [me], more: 0 })
  })
}
