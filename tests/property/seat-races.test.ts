import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Joined } from "../../src/rpc.ts"
import { openSeat, type SeatRpc } from "../../src/tui/seat.ts"
import type { View } from "../../src/tui/view.ts"
import { stream } from "./support/rng.ts"
import { freshRoom, startRoom } from "./support/room.ts"
import { START } from "./support/schedule.ts"

// One terminal UI's seat, driven against the real room server. Renames and resyncs overlap, the seat expires
// under it, and every call to the host is delayed by a few turns of the event loop, so calls land out of order.

type Op =
  | { kind: "rename"; name: string | undefined }
  | { kind: "resync" }
  | { kind: "expire" }
  | { kind: "pause"; turns: number }
  | { kind: "settle" }
  | { kind: "stop" }

const op = gs.oneOf(
  gs.sampledFrom(["Ada", "Bob", undefined]).map((name): Op => ({ kind: "rename", name })),
  gs.just<Op>({ kind: "resync" }),
  gs.just<Op>({ kind: "expire" }),
  gs.integers({ minValue: 1, maxValue: 4 }).map((n): Op => ({ kind: "pause", turns: n })),
  gs.just<Op>({ kind: "settle" }),
  gs.just<Op>({ kind: "stop" }),
)

const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise((done) => setImmediate(done))
}

test("whatever overlaps, a settled seat holds exactly one place in the room under its latest name, and none once stopped", () =>
  hegel.testAsync(async (tc) => {
    const ops = tc.draw(gs.arrays(op, { maxSize: 10 }), "ops")
    const next = stream(tc.draw(gs.integers({ minValue: 0, maxValue: 2 ** 32 - 1 }), "delays"))
    const server = await startRoom(START)
    const room = freshRoom()
    const won = new Set<string>()
    // The host answers an error as a value; a real RPC client throws it.
    const call = async (reply: Promise<unknown>) => {
      await turns(Math.floor(next() * 4))
      const answer = await reply
      if (typeof answer === "object" && answer !== null && "type" in answer) throw answer
      return answer
    }
    const rpc: SeatRpc = {
      join: async (input) => {
        const joined = (await call(server.join(input.room, input.name))) as Joined
        won.add(joined.memberID)
        return joined
      },
      leave: (input) => call(server.leave(input)),
      beat: (input) => call(server.beat(input)),
      say: (input) => call(server.say(input, input.text)),
      snapshot: (input) => call(server.snapshot(input.room)),
    }
    let view = { status: "idle" } as View
    let wanted: string | undefined
    let stopped = false
    const pending: Promise<unknown>[] = []
    const seat = openSeat({
      rpc,
      room,
      location: { directory: "/project" },
      beatMs: 1e9,
      onView: (v) => {
        view = v
      },
    })
    const settle = async () => {
      await Promise.allSettled(pending.splice(0))
      await turns(20)
    }
    // Ours and still shown: in the room's roster now.
    const ours = async () => (await server.snapshot(room)).members.filter((member) => won.has(member.memberID))

    try {
      for (const o of ops) {
        if (o.kind === "rename") {
          wanted = o.name
          pending.push(seat.rename(o.name))
        } else if (o.kind === "resync") pending.push(seat.resync())
        else if (o.kind === "expire") server.clock.now += 16_000
        else if (o.kind === "pause") await turns(o.turns)
        else if (o.kind === "stop") {
          stopped = true
          pending.push(seat.stop())
        } else await settle()
        tc.note(JSON.stringify(o))
      }
      await settle()
      // A seat that found itself expired only learns so on its next beat, as it would from the interval.
      await seat.resync()
      await settle()

      const shown = await ours()
      tc.note(`view ${view.status}, shown ${JSON.stringify(shown.map((m) => m.name))}`)
      if (!stopped) {
        expect(view.status).toBe("joined")
        expect(shown.map((member) => member.memberID)).toEqual([view.status === "joined" ? view.me : ""])
        if (wanted !== undefined) expect(shown[0]?.name).toBe(wanted)
      }
      await seat.stop()
      await settle()
      expect(await ours()).toEqual([])
    } finally {
      await seat.stop()
      await server.stop()
    }
  }))
