import { expect, spyOn, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { SummaryEvent } from "../src/rpc.ts"
import { createPlugin } from "../src/server.ts"
import { openSeat, type SeatRpc } from "../src/tui/seat.ts"
import { createDraft, type DraftState, moveCursor } from "../src/tui/summary-diff.ts"
import { freshRoom } from "../tests/property/support/room.ts"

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
  run: (ada: Terminal, bo: Terminal, prompts: string[], sending: Promise<void>) => Promise<void>,
) {
  const sending = Promise.withResolvers<void>()
  const room = freshRoom()
  const prompts: string[] = []
  const errors: unknown[] = []
  const terminals: Terminal[] = []
  let handlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {}
  const location = { directory: "project" }
  const stop = await createPlugin().setup({
    location,
    storage: { scan: async () => ({ entries: [] }), set: async () => {} },
    tool: { transform: async () => {} },
    session: {
      get: async () => ({ location }),
      hook: async () => {},
      prompt: async ({ text }: { text: string }) => {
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
    await run(terminals[0], terminals[1], prompts, sending.promise)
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

test("logged draft waits for an explicit same-seat retry and keeps later typing separate", async () => {
  const initial = { logged: true, draftID: "one", version: "", text: "", update: "", editors: [] } as const
  const calls: unknown[] = []
  const errors: unknown[] = []
  let latest: DraftState["summary"] = initial
  let state: DraftState = { summary: initial, text: "" }
  let memberID = "ada"
  const draft = createDraft(
    {
      get memberID() {
        return memberID
      },
      async update(id, change, member) {
        calls.push([id, change, member])
        if (calls.length === 1) throw new Error("lost acknowledgement")
        latest = { ...initial, version: change.diff.insert, text: latest.text + change.diff.insert }
        return latest
      },
      async snapshot() {
        return { lifetime: "one", order: 1, room: "room", members: [], messages: [], summary: latest }
      },
      async open() {
        return initial
      },
      async send() {
        throw new Error("Send should be disabled")
      },
    },
    initial,
    (next) => {
      state = next
    },
    (error) => errors.push(error),
  )
  draft.change("A")
  await Bun.sleep(0)
  draft.resync()
  draft.receive(initial)
  draft.change("AB")
  draft.send()
  await Bun.sleep(0)
  expect(calls).toHaveLength(1)
  expect(state.note).toContain("retry")
  memberID = "bo"
  draft.retryOrRefresh()
  await Bun.sleep(0)
  expect(calls).toHaveLength(1)
  memberID = "ada"
  draft.retryOrRefresh()
  await Bun.sleep(0)
  expect(calls).toEqual([
    ["one", { version: "", diff: { start: 0, remove: 0, insert: "A" } }, "ada"],
    calls[0],
    ["one", { version: "A", diff: { start: 1, remove: 0, insert: "B" } }, "ada"],
  ])
  expect(state.text).toBe("AB")
  latest = { ...latest, text: "ABC" }
  draft.retryOrRefresh()
  await Bun.sleep(0)
  expect(state.text).toBe("ABC")
  expect(errors).toHaveLength(1)
  await draft.stop()
})

for (const type of ["rpc.invalid_input", "invalid_update"]) {
  test(`a logged draft can correct a rejected paste after ${type}`, async () => {
    const initial = { logged: true, draftID: "one", version: "", text: "", update: "", editors: [] } as const
    const calls: number[] = []
    const errors: unknown[] = []
    let state: DraftState = { summary: initial, text: "" }
    const draft = createDraft(
      {
        memberID: "ada",
        async update(_, { diff }) {
          calls.push(diff.insert.length)
          if (diff.insert.length > 65_536) throw { type }
          return { ...initial, version: "saved", text: diff.insert }
        },
        async snapshot() {
          throw new Error("Unexpected snapshot")
        },
        async open() {
          return initial
        },
        async send() {
          throw new Error("Send should be disabled")
        },
      },
      initial,
      (next) => {
        state = next
      },
      (cause) => errors.push(cause),
    )
    const paste = "A".repeat(65_537)
    draft.change(paste)
    await Bun.sleep(0)
    expect(state.text).toBe(paste)
    expect(errors).toEqual([{ type }])
    draft.change("Short note")
    await draft.stop()
    expect(calls).toEqual([65_537, 10])
    expect(state.summary.text).toBe("Short note")
    expect(state.note).toBeUndefined()
  })
}

test("a logged draft moves late typing after draft_sent without retrying the old edit", async () => {
  const initial = { logged: true, draftID: "one", version: "v1", text: "Hello", update: "", editors: [] } as const
  let latest: DraftState["summary"] = { ...initial, draftID: "two", version: "", text: "" }
  const writes: string[] = []
  const errors: unknown[] = []
  let state: DraftState = { summary: initial, text: initial.text }
  const draft = createDraft(
    {
      memberID: "ada",
      async update(id, { diff }) {
        writes.push(id)
        if (id === initial.draftID) throw { type: "draft_sent" }
        latest = { ...latest, text: diff.insert }
        return latest
      },
      async snapshot() {
        return { lifetime: "one", order: 1, room: "room", members: [], messages: [], summary: latest }
      },
      async open() {
        return latest
      },
      async send() {
        throw new Error("Send should be disabled")
      },
    },
    initial,
    (next) => {
      state = next
    },
    (error) => errors.push(error),
  )
  draft.change("Hello!")
  await Bun.sleep(0)
  draft.retryOrRefresh()
  await draft.stop()
  expect(writes).toEqual(["one", "two"])
  expect(state.summary.text).toBe("!")
  expect(state.note ?? "").not.toContain("Save unconfirmed")
  expect(errors).toEqual([])
})
