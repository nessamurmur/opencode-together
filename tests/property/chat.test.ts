import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { parseText, retain } from "../../src/chat.ts"
import type { ChatMessage, Member } from "../../src/rpc.ts"
import { stream } from "./support/rng.ts"
import { freshRoom, type Seat, startRoom } from "./support/room.ts"

// The limits are written out here on purpose: a test that imported them would follow the code if someone changed it.
const DAY = 24 * 60 * 60 * 1000
const MAX_MESSAGES = 500
const MAX_TEXT = 2_000
const NOW = 1_800_000_000_000
const from: Member = { memberID: "m", name: "Ada", initial: "A", icon: "🦊", colour: { dark: "#fff", light: "#000" } }

// One visible character of one, two or three UTF-16 units: the limit counts characters, not units.
const letter = gs.sampledFrom(["x", "é", "🦊"])
const textOf = (length: number, ch: string) => ch.repeat(length)

// How many to try: anything up to a little over the cap, with the edges of 499, 500 and 501 always in play.
const around = (max: number) =>
  gs.oneOf(
    gs.integers({ minValue: 0, maxValue: max }),
    gs.sampledFrom([499, 500, 501]),
    gs.integers({ minValue: 480, maxValue: 520 }),
  )

test("retention keeps the newest 500 messages under 7 days old, whatever order they arrive in", () =>
  hegel.test((tc) => {
    const freshCount = tc.draw(around(700), "freshCount")
    const staleCount = tc.draw(gs.integers({ minValue: 0, maxValue: 40 }), "staleCount")
    const seed = tc.draw(gs.integers({ minValue: 0, maxValue: 2 ** 32 - 1 }), "seed")
    // Ties and the exact 7 day line, where an off-by-one would show.
    const edges = tc.draw(gs.booleans(), "withEdges")
    const next = stream(seed)
    const fresh = Array.from({ length: freshCount }, () => NOW - Math.floor(next() * 7 * DAY))
    const stale = Array.from({ length: staleCount }, () => NOW - 7 * DAY - Math.floor(next() * 2 * DAY))
    if (edges) {
      fresh.push(NOW - 7 * DAY + 1)
      stale.push(NOW - 7 * DAY, NOW - 7 * DAY - 1)
    }
    const all = [...fresh, ...stale].map((at) => ({ at, order: next() })).sort((a, b) => a.order - b.order)
    const messages: ChatMessage[] = all.map(({ at }, i) => ({ id: `m${i}`, at, from, text: "hi" }))
    tc.note(`${fresh.length} messages under 7 days old and ${stale.length} older, in any order`)

    const { keep, drop } = retain(messages, NOW)

    // Nothing is lost or invented.
    expect([...keep, ...drop].map((m) => m.id).sort()).toEqual(messages.map((m) => m.id).sort())
    // At most 500, none 7 days old, oldest first.
    expect(keep.length).toBeLessThanOrEqual(MAX_MESSAGES)
    expect(keep.every((m) => m.at > NOW - 7 * DAY)).toBe(true)
    expect(keep.map((m) => m.at)).toEqual(keep.map((m) => m.at).sort((a, b) => a - b))
    // What stays is exactly the newest 500 of the fresh messages.
    expect(keep.map((m) => m.at)).toEqual([...fresh].sort((a, b) => a - b).slice(-MAX_MESSAGES))
  }))

test("after any run of appends the room holds at most 500 messages, newest kept in order, and long texts are refused", () =>
  hegel.test((tc) => {
    const count = tc.draw(around(1_200), "appends")
    const seed = tc.draw(gs.integers({ minValue: 0, maxValue: 2 ** 32 - 1 }), "seed")
    // How often time jumps by up to two days (so the age limit hits as well as the cap) and how often a text is odd.
    const jumps = tc.draw(gs.sampledFrom([0, 0.002, 0.01]), "jumps")
    const odd = tc.draw(gs.sampledFrom([0, 0.1, 0.5]), "odd")
    const next = stream(seed)

    let now = NOW
    let kept: ChatMessage[] = []
    const accepted: ChatMessage[] = []
    for (let i = 0; i < count; i++) {
      now += Math.floor(next() * (next() < jumps ? 2 * DAY : 1_000))
      const length = next() < odd ? [0, 1_999, 2_000, 2_001, 3_000][Math.floor(next() * 5)] : 1 + Math.floor(next() * 5)
      const text = parseText(textOf(length, ["x", "é", "🦊"][Math.floor(next() * 3)]))
      expect(text !== undefined).toBe(length >= 1 && length <= MAX_TEXT)
      if (text === undefined) continue
      const message: ChatMessage = { id: `m${i}`, at: now, from, text }
      accepted.push(message)
      kept = retain([...kept, message], now).keep

      const expected = accepted.filter((m) => m.at > now - 7 * DAY).slice(-MAX_MESSAGES)
      expect(kept.length).toBeLessThanOrEqual(MAX_MESSAGES)
      expect(kept.map((m) => m.id)).toEqual(expected.map((m) => m.id))
    }
    tc.note(`${count} appends, ${accepted.length} accepted, ${kept.length} kept`)
  }))

test("chat touches only chat storage and the room's own events, never the session", () =>
  hegel.testAsync(async (tc) => {
    const steps = tc.draw(
      gs.arrays(
        gs.record({
          wait: gs.oneOf(
            gs.integers({ minValue: 0, maxValue: 1_000 }),
            gs.integers({ minValue: 0, maxValue: 10 * DAY }),
          ),
          length: gs.oneOf(gs.integers({ minValue: 0, maxValue: 5 }), gs.sampledFrom([1_999, 2_000, 2_001])),
          letter,
        }),
        { maxSize: 15 },
      ),
      "says",
    )
    const server = await startRoom(NOW)
    try {
      const room = freshRoom()
      let ada: Seat = await server.join(room, "Ada")
      const accepted: { at: number; text: string }[] = []
      for (const { wait, length, letter } of steps) {
        server.clock.now += wait
        // A long wait drops Ada from the room, so she joins again, as a client does after a failed beat.
        if ("type" in ((await server.beat(ada)) as object)) ada = await server.join(room, "Ada")
        const text = textOf(length, letter)
        const said = (await server.say(ada, text)) as { message?: ChatMessage; type?: string }
        if (length >= 1 && length <= MAX_TEXT) {
          expect(said.message?.text).toBe(text)
          accepted.push({ at: server.clock.now, text })
        } else {
          expect(said.type).toBe("invalid_text")
        }
      }

      expect(server.touched).toEqual([])
      expect([...server.storage.data.keys()].every((key) => key.startsWith(`chat/${room}/`))).toBe(true)
      const now = server.clock.now
      const expected = accepted.filter((m) => m.at > now - 7 * DAY)
      const shown = (await server.snapshot(room)).messages
      // Oldest first. Messages from the same millisecond may swap: see the known bug below.
      expect(shown.map((m) => m.at)).toEqual(expected.map((m) => m.at))
      const keyed = (list: readonly { at: number; text: string }[]) => list.map((m) => `${m.at}|${m.text}`).sort()
      expect(keyed(shown)).toEqual(keyed(expected))
    } finally {
      await server.stop()
    }
  }))

// Known bug, found by this property: history is read back in storage key order, and the key ends in a random id, so
// messages from the same millisecond can come back in any order. Remove `.failing` when it is fixed.
test.failing("messages sent in the same millisecond come back in the order they were sent", () =>
  hegel.testAsync(async (tc) => {
    const count = tc.draw(gs.integers({ minValue: 2, maxValue: 10 }), "messages")
    const server = await startRoom(NOW)
    try {
      const room = freshRoom()
      const ada: Seat = await server.join(room, "Ada")
      for (let i = 0; i < count; i++) await server.say(ada, `message ${i}`)
      const shown = (await server.snapshot(room)).messages.map((m) => m.text)
      expect(shown).toEqual(Array.from({ length: count }, (_, i) => `message ${i}`))
    } finally {
      await server.stop()
    }
  }))
