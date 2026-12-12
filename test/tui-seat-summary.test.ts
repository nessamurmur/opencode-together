import { expect, test } from "bun:test"
import { diff } from "../src/rpc.ts"
import { openSeat, type SeatRpc } from "../src/tui/seat.ts"

test("summary calls use the current seat after expiry and stop with it", async () => {
  const room = "room"
  const location = { directory: "project" }
  const joined = Promise.withResolvers<void>()
  const change = { version: "v1", diff: diff("", "edited") }
  const draftID = "draft"
  const summary = { draftID, version: "v1", text: "", update: "", editors: [] }
  let joins = 0
  const rpc: SeatRpc = {
    join: async () => ({ room, memberID: String(++joins), secret: String(joins), members: [], messages: [] }),
    beat: async () => ({}),
    leave: async () => ({}),
    say: async () => ({}),
    open: async (input, at) => {
      expect(at).toEqual({ location })
      expect(input).toEqual({ room, memberID: String(joins), secret: String(joins) })
      if (joins === 1) throw { type: "not_member" }
      return summary
    },
    update: async (input, at) => {
      expect(at).toEqual({ location })
      expect(input).toEqual({ room, memberID: "2", secret: "2", draftID, ...change })
      return { ...summary, text: "edited" }
    },
    send: async (input, at) => {
      expect(at).toEqual({ location })
      expect(input).toEqual({ room, memberID: "2", secret: "2", draftID, expectedVersion: "v1" })
      throw { type: "draft_sent" }
    },
    snapshot: async (input, at) => {
      expect(at).toEqual({ location })
      expect(input).toEqual({ room, memberID: "2", secret: "2" })
      return { room, summary, members: [], messages: [] }
    },
  }
  const seat = openSeat({
    rpc,
    room,
    location,
    onView(view) {
      if (view.status === "joined") joined.resolve()
    },
  })
  try {
    await joined.promise
    expect(await seat.open()).toEqual(summary)
    expect((await seat.update(draftID, change)).text).toBe("edited")
    expect((await seat.snapshot()).summary?.draftID).toBe(draftID)
    await expect(seat.send(draftID, summary.version)).rejects.toMatchObject({ type: "draft_sent" })
    expect(joins).toBe(2)
  } finally {
    await seat.stop()
  }
  await expect(seat.open()).rejects.toThrow("Not in the room yet")
  await expect(seat.snapshot()).rejects.toThrow("Not in the room yet")
})
