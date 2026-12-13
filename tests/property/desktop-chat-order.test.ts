import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { mergeMessages } from "../../src/desktop.cjs"
import type { ChatMessage, Member } from "../../src/rpc.ts"
import { step, type View } from "../../src/tui/view.ts"

// Desktop and the terminal UI must show chat in send order, whatever order snapshots and live events arrive in.
// Messages here share timestamps on purpose: ids are the server's zero-padded counter plus a UUID, so they rise in
// send order, and the same millisecond is where arrival order and send order can differ.
const from: Member = { memberID: "m", name: "Ada", initial: "A", icon: "🦊", colour: { dark: "#fff", light: "#000" } }
const room = "room"
const START = 1_800_000_000_000

type Arrival = { kind: "snapshot" | "event"; indexes: number[] }

test("Desktop and the terminal UI show chat in send order for any mix of snapshots, live events, repeats and reversals, with timestamps tied", () =>
  hegel.test((tc) => {
    // Gaps of 0 make ties; send order is the array order.
    const gaps = tc.draw(gs.arrays(gs.sampledFrom([0, 0, 0, 1]), { minSize: 1, maxSize: 12 }), "gaps")
    const cards = tc.draw(gs.arrays(gs.booleans(), { minSize: gaps.length, maxSize: gaps.length }), "cards")
    const sent: ChatMessage[] = gaps.map((_, i) => ({
      id: `${String(i).padStart(10, "0")}-00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      at: START + gaps.slice(0, i + 1).reduce((total, gap) => total + gap, 0),
      from: cards[i] ? { ...from, memberID: "ses_bot_one", name: "Scout" } : from,
      ...(cards[i] ? { reportTitle: `Report ${i}` } : {}),
      text: `m${i}`,
    }))
    const arrival = gs.arrays(
      gs.record({
        kind: gs.sampledFrom(["snapshot", "event"] as const),
        indexes: gs.arrays(gs.integers({ minValue: 0, maxValue: sent.length - 1 }), { maxSize: 6 }),
      }),
      { maxSize: 12 },
    )
    const arrivals: Arrival[] = tc.draw(arrival, "arrivals")
    // Every message arrives at least once, after whatever else came first; repeats and reversals come from the draws.
    const reversed = tc.draw(gs.booleans(), "reversed")
    arrivals.push({ kind: "snapshot", indexes: [] }, { kind: "event", indexes: [...sent.keys()] })
    if (reversed) arrivals.push({ kind: "event", indexes: [...sent.keys()].reverse() })
    const seen = (a: Arrival) => a.indexes.map((i) => sent[i] as ChatMessage)

    let desktop: ChatMessage[] = []
    let tui: View = step(
      { status: "connecting", room },
      {
        type: "joined",
        joined: { lifetime: "one", order: 1, room, members: [], messages: [], memberID: "m", secret: "" },
      },
    )
    for (const a of arrivals) {
      const batch = seen(a)
      // A snapshot is sorted history; a live event is one message at a time.
      if (a.kind === "snapshot") {
        const history = [...batch].sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1))
        desktop = mergeMessages(desktop, history)
        tui = step(tui, {
          type: "snapshot",
          snapshot: { lifetime: "one", order: 1, room, members: [], messages: history },
        })
      } else {
        for (const message of batch) {
          desktop = mergeMessages(desktop, [message])
          tui = step(tui, { type: "chat", event: { room, message } })
        }
      }
    }

    expect(desktop).toEqual(sent)
    expect(tui.status === "joined" ? tui.messages : []).toEqual(sent)
  }))
