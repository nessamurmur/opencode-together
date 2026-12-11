import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import type { PresenceEvent } from "../../src/rpc.ts"
import { freshRoom, type Seat, startRoom } from "./support/room.ts"
import { Model, START, schedule } from "./support/schedule.ts"

test("the room server never shows a snapshot or roster event with a silent member, and never mixes rooms", () =>
  hegel.testAsync(async (tc) => {
    const steps = tc.draw(schedule, "schedule")
    const server = await startRoom(START)
    try {
      const rooms = [freshRoom(), freshRoom()] as const
      const model = new Model()
      const seats: Seat[] = []
      const ids = (members: readonly { memberID: string }[]) => members.map((member) => member.memberID)

      for (const step of steps) {
        const seen = server.events.length
        server.clock.now = model.now
        if (step.kind === "join") {
          const joined = await server.join(rooms[step.room], `P${seats.length}`)
          seats.push({ room: rooms[step.room], memberID: joined.memberID, secret: joined.secret })
          model.join(step.room)
          tc.note(`join ${rooms[step.room]} as member ${seats.length - 1}`)
        } else if (step.kind === "sweep") {
          // The server's own sweep never runs here, so this step just checks again that reading alone is right.
          tc.note("check again")
        } else if (step.kind === "tick") {
          model.now += step.ms
          server.clock.now = model.now
          tc.note(`wait ${step.ms} ms`)
        } else if (seats.length > 0) {
          const who = step.who % seats.length
          if (step.kind === "leave") {
            await server.leave(seats[who])
            model.members[who].left = true
            tc.note(`member ${who} leaves`)
          } else {
            const seat = step.otherRoom ? { ...seats[who], room: rooms[1 - model.members[who].room] } : seats[who]
            const reply = await server.beat(seat)
            const expected = !step.otherRoom && model.present(who)
            tc.note(`member ${who} beats${step.otherRoom ? " in the other room" : ""}: ${JSON.stringify(reply)}`)
            expect(reply).toEqual(expected ? {} : { type: "not_member", message: expect.any(String) })
            if (expected) model.members[who].lastSeen = model.now
          }
        }

        const snapshots = await Promise.all(rooms.map((room) => server.snapshot(room)))
        for (const room of [0, 1] as const) {
          expect(ids(snapshots[room].members)).toEqual(model.roster(room).map((index) => seats[index].memberID))
        }
        for (const event of server.events.slice(seen)) {
          if (event.name !== "presence") continue
          const { room, members } = event.data as PresenceEvent
          expect(ids(members)).toEqual(model.roster(rooms.indexOf(room) as 0 | 1).map((index) => seats[index].memberID))
        }
        const [a, b] = snapshots.map((snapshot) => new Set(ids(snapshot.members)))
        expect([...a].filter((id) => b.has(id))).toEqual([])
      }
    } finally {
      await server.stop()
    }
  }))
