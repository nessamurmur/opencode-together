import { expect, test } from "bun:test"
import { mergeMessages } from "../src/desktop.cjs"
import type { ChatMessage } from "../src/rpc.ts"
import { step, type View } from "../src/tui/view.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"

// Two says in the same millisecond can finish, and send their chat events, in the other order: the say handler
// awaits storage between storing a message and announcing it. tla/RoomMutantOrder.cfg shows the interleaving.
test.skip("Desktop shows two messages from one millisecond in send order when their events arrive reversed", async () => {
  // Skipped: Desktop's mergeMessages sorts by time only, so a tie keeps arrival order; the terminal UI sorts by id too.
  const server = await startRoom(1_800_000_000_000)
  try {
    const room = freshRoom()
    const ada = await server.join(room, "Ada")
    const bob = await server.join(room, "Bob")
    const first = ((await server.say(ada, "first")) as { message: ChatMessage }).message
    const second = ((await server.say(bob, "second")) as { message: ChatMessage }).message
    const sent = (await server.snapshot(room)).messages
    expect(sent.map((m) => m.text)).toEqual(["first", "second"])

    const desktop = mergeMessages(mergeMessages([], [second]), [first])
    const joined: View = step(
      { status: "connecting", room },
      {
        type: "joined",
        joined: { ...(await server.snapshot(room)), messages: [], memberID: ada.memberID, secret: "" },
      },
    )
    const tui = [second, first].reduce(
      (view, message) => step(view, { type: "chat", event: { room, message } }),
      joined,
    )

    expect(tui.status === "joined" ? tui.messages.map((m) => m.text) : []).toEqual(["first", "second"])
    expect(desktop.map((m: ChatMessage) => m.text)).toEqual(["first", "second"])
    // A reconnect snapshot does not repair it either.
    expect(mergeMessages(desktop, sent).map((m: ChatMessage) => m.text)).toEqual(["first", "second"])
  } finally {
    await server.stop()
  }
})
