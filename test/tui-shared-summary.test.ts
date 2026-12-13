import { expect, spyOn, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { SummaryEvent } from "../src/rpc.ts"
import { createPlugin } from "../src/server.ts"
import { openSeat, type SeatRpc } from "../src/tui/seat.ts"
import { createDraft, type DraftState, moveCursor } from "../src/tui/summary-diff.ts"
import { fakeStorage, freshRoom } from "../tests/property/support/room.ts"

type Terminal = Awaited<ReturnType<typeof terminal>>

async function terminal(room: string, name: string, rpc: SeatRpc, errors: unknown[]) {
  const joined = Promise.withResolvers<void>()
  const seat = openSeat({
    room,
    name,
    location: { directory: "project" },
    rpc,
    onView(view) {
      if (view.status === "joined") joined.resolve()
    },
  })
  await joined.promise
  const initial = await seat.open()
  let state: DraftState = { summary: initial, text: initial.text }
  const draft = createDraft(
    seat,
    initial,
    (next) => {
      state = next
    },
    (error) => errors.push(error),
  )
  seat.closeSummary = draft.stop
  return { seat, draft, read: () => state }
}

async function twoTerminals(
  run: (ada: Terminal, bo: Terminal, prompts: string[], sending: Promise<void>, errors: unknown[]) => Promise<void>,
  beforePrompt?: () => void,
) {
  const sending = Promise.withResolvers<void>()
  const room = freshRoom()
  const prompts: string[] = []
  const errors: unknown[] = []
  const terminals: Terminal[] = []
  let handlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {}
  const stop = await createPlugin().setup({
    storage: fakeStorage(),
    tool: { transform: async () => {} },
    session: {
      hook: async () => {},
      prompt: async ({ text }: { text: string }) => {
        beforePrompt?.()
        prompts.push(text)
        sending.resolve()
      },
    },
    rpc: {
      register: async (_: unknown, methods: typeof handlers) => {
        handlers = methods
        return {
          events: {
            emit: async (event: string, { summary }: SummaryEvent) => {
              if (event === "summary") for (const t of terminals) t.draft.receive(summary)
            },
          },
        }
      },
    },
  } as unknown as Plugin.Context)
  const call = (name: keyof SeatRpc) => (input: unknown) =>
    handlers[name](input, {
      error(type: string) {
        throw Object.assign(new Error(type), { type })
      },
    })
  const rpc: SeatRpc = {
    join: call("join"),
    beat: call("beat"),
    leave: call("leave"),
    say: call("say"),
    open: call("open"),
    update: call("update"),
    send: call("send"),
    snapshot: call("snapshot"),
  }
  try {
    for (const name of ["Ada", "Bo"]) terminals.push(await terminal(room, name, rpc, errors))
    await Bun.sleep(0)
    await run(terminals[0], terminals[1], prompts, sending.promise, errors)
    expect(errors).toEqual([])
  } finally {
    for (const t of terminals) {
      t.draft.stop()
      await t.seat.stop()
    }
    await stop?.()
  }
}

test("two terminals merge typing, show both editors and lock on a single Send", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    for (const t of [ada, bo]) expect(t.read().summary.editors.map((m) => m.name)).toEqual(["Ada", "Bo"])
    ada.draft.change("room")
    await Bun.sleep(0)
    const stale = bo.read().summary
    ada.draft.change("Hello room")
    bo.draft.change("room!")
    bo.draft.change("room!!")
    await Bun.sleep(0)
    bo.draft.receive(stale)
    await Bun.sleep(0)
    for (const t of [ada, bo]) expect(t.read().text).toBe("Hello room!!")
    ada.draft.send()
    bo.draft.send()
    await Bun.sleep(0)
    for (const t of [ada, bo]) {
      t.draft.change("too late")
      expect(t.read().text).toBe("Hello room!!")
      expect(t.read().summary.sentBy?.name).toBe("Ada")
    }
    expect(prompts).toEqual(["Room summary from Ada\nHello room!!"])
  })
})

test("prompt storage failure keeps both editors editing until OpenCode accepts Ada's Send", async () => {
  let offline = true
  await twoTerminals(
    async (ada, bo, prompts, _, errors) => {
      ada.draft.change("Plan")
      await Bun.sleep(0)
      ada.draft.send()
      await Bun.sleep(0)
      expect(errors.shift()).toEqual(new Error("prompt storage failed"))
      expect(prompts).toEqual([])
      for (const t of [ada, bo]) {
        expect(t.read().summary.sentBy).toBeUndefined()
        expect(t.read().summary.editors.map((m) => m.name)).toEqual(["Ada", "Bo"])
      }
      bo.draft.change("Plan B")
      await Bun.sleep(0)
      expect(bo.read().text).toBe("Plan B")
      expect(errors.shift()).toEqual(new Error("prompt storage failed"))
      expect(prompts).toEqual([])
      bo.draft.change("Plan")
      offline = false
      await bo.seat.snapshot()
      await Bun.sleep(0)
      expect(prompts).toEqual(["Room summary from Ada\nPlan"])
      for (const t of [ada, bo]) expect(t.read().summary.sentBy?.name).toBe("Ada")
    },
    () => {
      if (offline) throw new Error("prompt storage failed")
    },
  )
})

test("a remote edit before the cursor keeps it on the local word even after an emoji", () => {
  const local = "🍏 orange plum"
  const cursor = "🍏 ora".length
  const prefix = "日\n"
  expect(moveCursor(local, prefix + local, cursor)).toBe(prefix.length + cursor)
  expect(moveCursor(prefix + local, local, prefix.length + cursor)).toBe(cursor)
  expect(moveCursor(local, `${local}🍒`, cursor)).toBe(cursor)
})

test("a late update gets a new draft and a visible note without another prompt", async () => {
  await twoTerminals(async (ada, bo, prompts, sending) => {
    ada.draft.change("Plan")
    await Bun.sleep(0)
    ada.draft.send()
    await sending
    bo.draft.change("Plan🦊")
    bo.draft.change("Plan🦊!")
    await Bun.sleep(0)
    expect(ada.read().summary.sentBy?.name).toBe("Ada")
    expect(bo.read().note).toContain("Your edit moved to a new draft")
    expect(bo.read().summary.draftID).not.toBe(ada.read().summary.draftID)
    expect((await bo.seat.snapshot()).summary?.text).toBe("🦊!")
    expect(prompts).toEqual(["Room summary from Ada\nPlan"])
  })
})

test("Send waits for pending edits but excludes typing that follows Enter", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    ada.draft.change("A")
    ada.draft.change("AB")
    ada.draft.send()
    ada.draft.change("ABC")
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\nAB"])
    expect(bo.read().summary.sentBy?.name).toBe("Ada")
    expect(ada.read().note).toContain("Your edit moved to a new draft")
    expect(ada.read().text).toBe("C")
  })
})

test("leaving the session drains queued typing before the old seat leaves", async () => {
  await twoTerminals(async (ada, bo) => {
    ada.draft.change("A")
    ada.draft.change("AB")
    await ada.seat.stop()
    const latest = await bo.seat.snapshot()
    expect(latest.summary?.text).toBe("AB")
    expect(latest.members.map((m) => m.name)).toEqual(["Bo"])
  })
})

test("a queued insertion stays between two remote changes in one reply", async () => {
  const initial = { draftID: "one", text: "Plan.", version: "v1", editors: [], update: "" }
  const changes: unknown[] = []
  const unexpected = (): never => {
    throw new Error("Unexpected call")
  }
  const editor = createDraft(
    {
      open: unexpected,
      snapshot: unexpected,
      send: unexpected,
      update: async (_, change) => {
        changes.push(change)
        return { ...initial, text: changes.length === 1 ? "New Plan A!" : "New Plan AB!", version: "v2" }
      },
    },
    initial,
    () => {},
    unexpected,
  )
  editor.change("Plan A.")
  editor.change("Plan AB.")
  await editor.stop()
  expect(changes[1]).toEqual({ version: "v2", diff: { start: 10, remove: 0, insert: "B" } })
  expect(moveCursor("Plan A.", "New Plan A!", 6)).toBe(10)
})

test("Enter checks for a newer draft before sending even when the event has not arrived", async () => {
  const initial = { draftID: "one", text: "Monday", version: "v1", editors: [], update: "" }
  const latest = { ...initial, text: "Friday", version: "v2" }
  let state: DraftState | undefined
  const prompts: string[] = []
  const unexpected = (): never => {
    throw new Error("Unexpected call")
  }
  const editor = createDraft(
    {
      open: unexpected,
      update: unexpected,
      send: async () => {
        prompts.push(latest.text)
        return latest
      },
      snapshot: async () => ({ lifetime: "one", order: 1, room: "room", members: [], messages: [], summary: latest }),
    },
    initial,
    (next) => {
      state = next
    },
    unexpected,
  )
  editor.send()
  await editor.stop()
  expect(state?.text).toBe("Friday")
  expect(state?.note).toContain("Review")
  expect(prompts).toEqual([])
})

test("Send requires another review when an edit lands after the final snapshot", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    ada.draft.change("Monday")
    await Bun.sleep(0)
    const send = ada.seat.send
    spyOn(ada.seat, "send").mockImplementationOnce(async (...args) => {
      const { draftID, version } = bo.read().summary
      await bo.seat.update(draftID, { version, diff: { start: 0, remove: 6, insert: "Friday" } })
      return send(...args)
    })
    ada.draft.send()
    await Bun.sleep(0)
    expect(prompts).toEqual([])
    expect(ada.read().text).toBe("Friday")
    expect(ada.read().note).toContain("Review")
    ada.draft.send()
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\nFriday"])
  })
})

test("two generated summaries based on the same empty draft save only the first", async () => {
  await twoTerminals(async (ada, bo) => {
    const { draftID, version } = ada.read().summary
    const generate = (t: Terminal, insert: string) =>
      t.seat.update(draftID, { version, expectedVersion: version, diff: { start: 0, remove: 0, insert } })
    const [first, second] = await Promise.all([generate(ada, "Monday"), generate(bo, "Friday")])
    expect(first.text).toBe("Monday")
    expect(second.text).toBe("Monday")
    expect((await bo.seat.snapshot()).summary?.text).toBe("Monday")
  })
})
