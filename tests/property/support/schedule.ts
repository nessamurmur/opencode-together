// A random schedule of people joining, beating, leaving and time passing in two rooms, and the model that says who
// should be in each room after every step. The limits are written out here on purpose: a test that imported
// EXPIRY_MS would follow the code if someone changed it.
import * as gs from "@hegeldev/hegel/generators"

export const SILENCE_LIMIT_MS = 15_000
export const START = 1_800_000_000_000

export type Op =
  | { kind: "join"; room: 0 | 1 }
  | { kind: "beat"; who: number; otherRoom: boolean }
  | { kind: "leave"; who: number }
  | { kind: "tick"; ms: number }
  | { kind: "sweep" }

// Gaps cluster around the 15 s limit, because that is where expiry goes wrong.
const gap = gs.oneOf(
  gs.integers({ minValue: 0, maxValue: 6_000 }),
  gs.sampledFrom([14_999, 15_000, 15_001, 15_999, 16_000]),
  gs.integers({ minValue: 0, maxValue: 40_000 }),
)

const KINDS = ["join", "join", "beat", "beat", "beat", "leave", "tick", "tick", "tick", "sweep"] as const

export const op = gs.composite<Op>((tc) => {
  const kind = tc.draw(gs.sampledFrom(KINDS))
  switch (kind) {
    case "join":
      return { kind, room: tc.draw(gs.sampledFrom([0, 1] as const)) }
    case "beat":
      return { kind, who: tc.draw(gs.integers({ minValue: 0, maxValue: 5 })), otherRoom: tc.draw(gs.booleans()) }
    case "leave":
      return { kind, who: tc.draw(gs.integers({ minValue: 0, maxValue: 5 })) }
    case "tick":
      return { kind, ms: tc.draw(gap) }
    case "sweep":
      return { kind }
  }
})

export const schedule = gs.arrays(op, { maxSize: 60 })

/** Who should be present: joined, not left, and heard from less than 15 s ago. */
export class Model {
  now = START
  readonly members: { room: 0 | 1; lastSeen: number; left: boolean }[] = []

  join(room: 0 | 1) {
    this.members.push({ room, lastSeen: this.now, left: false })
    return this.members.length - 1
  }

  present(index: number) {
    const member = this.members[index]
    return !member.left && this.now - member.lastSeen < SILENCE_LIMIT_MS
  }

  /** Member numbers in join order. */
  roster(room: 0 | 1) {
    return this.members.flatMap((member, index) => (member.room === room && this.present(index) ? [index] : []))
  }
}
