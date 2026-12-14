import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Plugin } from "@opencode/plugin"
import { type Credentials, expire, join, leave, type Presence } from "../../src/presence.ts"
import type { SummaryEvent } from "../../src/rpc.ts"
import { summaryDrafts } from "../../src/summary-draft.ts"
import { freshRoom } from "./support/room.ts"

test("summary events and snapshots list each live editor once across joins, leaves and reopens", () =>
  hegel.testAsync(async (tc) => {
    const actions = tc.draw(
      gs.arrays(
        gs.tuples(gs.integers({ minValue: 0, maxValue: 2 }), gs.sampledFrom(["open", "leave", "rejoin", "expire"])),
        { maxSize: 30 },
      ),
      "actions",
    )
    const room = freshRoom()
    const presence: Presence = new Map()
    const seats = new Map<number, Credentials>()
    const expected = new Set<string>()
    const events: SummaryEvent[] = []
    let now = 0
    let value: unknown
    const storage = {
      scan: async () => ({ entries: value ? [{ value }] : [] }),
      set: async (_key: string, draft: unknown) => {
        value = draft
      },
    }
    const drafts = summaryDrafts(
      {
        storage,
        location: { directory: room },
        session: { get: async () => ({ location: { directory: room } }) },
      } as unknown as Plugin.Context,
      presence,
      () => now,
      async (event) => {
        events.push(event)
      },
    )
    function enter(i: number) {
      const { member, secret } = join(presence, room, "Alex", now)
      const seat = { room, memberID: member.memberID, secret }
      seats.set(i, seat)
      return seat
    }
    for (const [i, action] of [[0, "open"], [0, "open"], ...actions, [0, "expire"]] as const) {
      const before = new Set(expected)
      const seat = seats.get(i)
      if (action === "open") {
        const editor = seat ?? enter(i)
        await drafts.act("open", editor)
        expected.add(editor.memberID)
      } else if (action === "expire") {
        now += 15_000
        expire(presence, now)
        seats.clear()
        expected.clear()
        await drafts.prune(room)
      } else {
        if (seat) {
          leave(presence, seat)
          seats.delete(i)
          expected.delete(seat.memberID)
        }
        if (action === "rejoin") enter(i)
        await drafts.prune(room)
      }
      const { summary } = await drafts.snapshot(room)
      if (!summary) throw new Error("Missing draft")
      expect(summary.editors.map((m) => m.memberID).sort()).toEqual([...expected].sort())
      expect(events.splice(0)).toMatchObject(before.size === expected.size ? [] : [{ room, summary }])
    }
  }))
