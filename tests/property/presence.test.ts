import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { authenticate, beat, type Credentials, expire, join, leave, type Presence, roster } from "../../src/presence.ts"
import { Model, schedule } from "./support/schedule.ts"

const ROOMS = ["room-a", "room-b"] as const

test("whoever is silent for 15 s is off the roster, whoever beat within 15 s is on it, and leave is at once", () =>
  hegel.test((tc) => {
    const steps = tc.draw(schedule, "schedule")
    const presence: Presence = new Map()
    const model = new Model()
    const seats: Credentials[] = []

    for (const step of steps) {
      if (step.kind === "join") {
        const seat = join(presence, ROOMS[step.room], `P${seats.length}`, model.now)
        seats.push({ room: ROOMS[step.room], memberID: seat.member.memberID, secret: seat.secret })
        model.join(step.room)
        tc.note(`join ${ROOMS[step.room]} as member ${seats.length - 1}`)
      } else if (step.kind === "tick") {
        model.now += step.ms
        tc.note(`wait ${step.ms} ms`)
      } else if (step.kind === "sweep") {
        expire(presence, model.now)
        tc.note("sweep")
      } else if (seats.length > 0) {
        const who = step.who % seats.length
        if (step.kind === "leave") {
          leave(presence, seats[who])
          model.members[who].left = true
          tc.note(`member ${who} leaves`)
        } else {
          const credentials = step.otherRoom ? { ...seats[who], room: ROOMS[1 - model.members[who].room] } : seats[who]
          const accepted = beat(presence, credentials, model.now)
          const expected = !step.otherRoom && model.present(who)
          tc.note(`member ${who} beats${step.otherRoom ? " in the other room" : ""}: ${accepted}`)
          expect(accepted).toBe(expected)
          if (expected) model.members[who].lastSeen = model.now
        }
      }

      for (const room of [0, 1] as const) {
        const ids = roster(presence, ROOMS[room], model.now).map((member) => member.memberID)
        expect(ids).toEqual(model.roster(room).map((index) => seats[index].memberID))
      }
      const everyone = seats.map((seat) => seat.memberID)
      expect(new Set(everyone).size).toBe(everyone.length)
      if (step.kind === "sweep") {
        // A sweep frees what it drops: nothing but present members stays in memory.
        for (const room of [0, 1] as const) {
          expect(presence.get(ROOMS[room])?.size ?? 0).toBe(model.roster(room).length)
        }
      }
    }
  }))

test("a member's secret works only in its own room", () =>
  hegel.test((tc) => {
    const names = tc.draw(gs.arrays(gs.text({ maxSize: 10 }), { minSize: 1, maxSize: 6 }), "names")
    const presence: Presence = new Map()
    const seats = names.map((name, i) => {
      const room = ROOMS[i % 2]
      const seat = join(presence, room, name, 0)
      return { room, memberID: seat.member.memberID, secret: seat.secret }
    })
    for (const seat of seats) {
      const other = seat.room === ROOMS[0] ? ROOMS[1] : ROOMS[0]
      expect(authenticate(presence, seat, 1)).toBeDefined()
      expect(authenticate(presence, { ...seat, room: other }, 1)).toBeUndefined()
    }
  }))
