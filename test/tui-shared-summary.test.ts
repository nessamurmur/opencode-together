import { expect, spyOn, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { SummaryEvent, TextDiff } from "../src/rpc.ts"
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
  return { seat, draft, read: () => state, errors }
}

async function twoTerminals<T>(
  run: (ada: Terminal, bo: Terminal, prompts: string[], sending: Promise<void>) => Promise<T>,
  now = Date.now,
) {
  const sending = Promise.withResolvers<void>()
  const room = freshRoom()
  const prompts: string[] = []
  const errors: unknown[] = []
  const terminals: Terminal[] = []
  let handlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {}
  const location = { directory: "project" }
  const stop = await createPlugin({ now }).setup({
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
            emit: async (event: string, { summary, op }: SummaryEvent) => {
              if (event === "summary") for (const t of terminals) t.draft.receive(summary, op)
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
    catchUp: call("catchUp"),
    update: call("update"),
    send: call("send"),
    snapshot: call("snapshot"),
  }
  try {
    for (const name of ["Ada", "Bo"]) terminals.push(await terminal(room, name, rpc, errors))
    await Bun.sleep(0)
    const result = await run(terminals[0], terminals[1], prompts, sending.promise)
    expect(errors).toEqual([])
    return result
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
        if (Array.isArray(change.diff)) throw new Error("Expected a single edit")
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
          if (Array.isArray(diff)) throw new Error("Expected a single edit")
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
        if (Array.isArray(diff)) throw new Error("Expected a single edit")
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

test("switching sessions keeps queued typing when its first save fails", async () => {
  await twoTerminals(async (ada, bo) => {
    const saved = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { update } = ada.seat
    spyOn(ada.seat, "update")
      .mockImplementationOnce(async (...args) => {
        const result = await update(...args)
        saved.resolve()
        await release.promise
        return result
      })
      .mockRejectedValueOnce(new Error("transient disconnect"))
    ada.draft.change("A")
    await saved.promise
    ada.draft.change("AB")
    const leaving = ada.seat.stop()
    release.resolve()
    await leaving
    expect((await bo.seat.open()).text).toBe("AB")
  })
})

test("switching sessions keeps queued typing once when the server saved A but its reply was lost", async () => {
  await twoTerminals(async (ada, bo) => {
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementation(async (...args) => {
      const saved = await update(...args)
      if (saved.text === "A") throw new Error("lost reply")
      return saved
    })
    ada.draft.change("A")
    ada.draft.change("AB")
    await ada.seat.stop()
    expect((await bo.seat.open()).text).toBe("AB")
  })
})

test("a queued insertion stays in its word when both adjacent fragments repeat", async () => {
  await twoTerminals(async (ada, bo) => {
    bo.draft.change("ct.")
    await Bun.sleep(0)
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      const { draftID, version } = bo.read().summary
      const next = await bo.seat.update(draftID, { version, diff: { start: 0, remove: 0, insert: "black " } })
      await bo.seat.update(draftID, { version: next.version, diff: { start: 8, remove: 1, insert: " at noon!" } })
      return update(...args)
    })
    ada.draft.change("cat.")
    ada.draft.change("chat.")
    await ada.seat.stop()
    expect((await bo.seat.open()).text).toBe("black chat at noon!")
  })
})

test("a rejected paste does not block the corrected draft on leaving", async () => {
  const initial = { draftID: "one", text: "", version: "", editors: [], update: "" }
  const rejected = Promise.withResolvers<void>()
  let saved = ""
  const unexpected = (): never => {
    throw new Error("Unexpected call")
  }
  const editor = createDraft(
    {
      open: unexpected,
      send: unexpected,
      snapshot: async () => ({ lifetime: "one", order: 0, room: "room", members: [], messages: [], summary: initial }),
      update: async (_, { diff }) => {
        if (Array.isArray(diff) || diff.insert.length > 65_536)
          throw Object.assign(new Error(), { type: "rpc.invalid_input" })
        saved = diff.insert
        return { ...initial, text: saved }
      },
    },
    initial,
    () => {},
    () => rejected.resolve(),
  )
  editor.change("x".repeat(65_537))
  await rejected.promise
  editor.change("shortened draft")
  await editor.stop()
  expect(saved).toBe("shortened draft")
})

test("Enter sends the correction once even if the rejected paste is still in flight", async () => {
  await twoTerminals(async (ada, _bo, prompts) => {
    spyOn(ada.seat, "update").mockRejectedValueOnce({ type: "rpc.invalid_input" })
    ada.draft.change("x".repeat(65_537))
    ada.draft.change("short 🦊")
    ada.draft.send()
    await ada.seat.stop()
    expect(prompts).toEqual(["Room summary from Ada\nshort 🦊"])
  })
})

test("a teammate sending at the first opportunity sees the complete queued replacement", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    bo.draft.change("abcd")
    await Bun.sleep(0)
    const { update } = ada.seat
    spyOn(ada.seat, "update")
      .mockImplementationOnce(update)
      .mockImplementationOnce(async (...args) => {
        const result = await update(...args)
        await bo.seat.send(result.draftID, result.version)
        return result
      })
    ada.draft.change("abxcd", 3)
    ada.draft.change("yxcd", 1)
    await ada.seat.stop()
    expect(prompts).toEqual(["Room summary from Bo\nyxcd"])
  })
})

test("a lost reply followed by a rename and a session switch never duplicates the edit", async () => {
  await twoTerminals(async (ada, bo) => {
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      const { draftID, version } = await update(...args)
      await bo.seat.update(draftID, { version, diff: { start: 0, remove: 0, insert: "X" } })
      await ada.seat.rename("Cy")
      throw new Error("Lost reply")
    })
    ada.draft.change("A")
    await ada.seat.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe("XA")
  })
})

test("switching sessions retries the failed range on its original base and drains queued typing", async () => {
  await twoTerminals(async (ada, bo) => {
    const saves = spyOn(ada.seat, "update").mockRejectedValueOnce(new Error("Disconnected"))
    ada.draft.change("A")
    ada.draft.change("AB")
    await ada.seat.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe("AB")
    expect(saves.mock.calls[1]).toEqual(saves.mock.calls[0])
  })
})
function queuedEdit(base: string, remote: TextDiff[], local: string, initial = `${base}#`) {
  return twoTerminals(async (ada, bo) => {
    bo.draft.change(initial)
    await Bun.sleep(0)
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      let latest = bo.read().summary
      for (const diff of remote) latest = await bo.seat.update(latest.draftID, { version: latest.version, diff })
      return update(...args)
    })
    ada.draft.change(base)
    ada.draft.change(local)
    await ada.seat.stop()
    return (await bo.seat.snapshot()).summary?.text
  })
}

test("overlapping deletions never delete a different passage after a remote append", async () => {
  for (const word of ["cat", "🦊", "e\u0301"]) {
    const saved = await queuedEdit(
      `old ${word}, new ${word}.`,
      [
        { start: 0, remove: `old ${word}, `.length, insert: "" },
        { start: `new ${word}`.length, remove: 0, insert: ", too" },
      ],
      `old , new ${word}.`,
    )
    expect(saved).toBe(`new ${word}, too.`)
  }
})

test("a queued insertion at the start of a replacement stays before it", async () => {
  const saved = await queuedEdit("the cat", [{ start: 4, remove: 3, insert: "dog and the car" }], "the big cat")
  expect(saved).toBe("the big dog and the car")
})

test("an insertion between queued characters and a retyped deletion keep their local order", async () => {
  await twoTerminals(async (ada, bo) => {
    for (const text of ["a", "ab", "aab", "aa", "aab"]) ada.draft.change(text)
    await ada.seat.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe("aab")
  })
})

test("deleting one of two identical emoji sends the range at the caret", async () => {
  await twoTerminals(async (ada, bo) => {
    bo.draft.change("🦊🦊")
    await Bun.sleep(0)
    const saves = spyOn(ada.seat, "update")
    const { draftID, version } = ada.read().summary
    ada.draft.change("🦊", 0)
    await ada.seat.stop()
    expect(saves.mock.calls[0][0]).toBe(draftID)
    expect(saves.mock.calls[0][1]).toMatchObject({ version, diff: { start: 0, remove: 2, insert: "" } })
  })
})

test("a lost reply through seat expiry keeps the queued suffix exactly once", async () => {
  let now = 0
  await twoTerminals(
    async (ada, bo) => {
      const { update } = ada.seat
      spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
        const { draftID, version } = await update(...args)
        now = 10_000
        await bo.seat.update(draftID, { version, diff: { start: 0, remove: 0, insert: "X" } })
        await bo.seat.resync()
        now = 16_000
        throw new Error("Lost reply")
      })
      ada.draft.change("A")
      ada.draft.change("AB")
      await ada.seat.stop()
      expect((await bo.seat.snapshot()).summary?.text).toBe("XAB")
    },
    () => now,
  )
})

for (const timing of ["before", "after"]) {
  test(`correcting a paste ${timing} rejection spares the second identical word`, async () => {
    await twoTerminals(async (ada, bo) => {
      bo.draft.change("cat cat!")
      await Bun.sleep(0)
      const { draftID, version } = bo.read().summary
      const rejection = { type: "rpc.invalid_input" }
      spyOn(ada.seat, "update").mockImplementationOnce(async () => {
        await bo.seat.update(draftID, { version, diff: { start: 0, remove: 4, insert: "dog " } })
        throw rejection
      })
      ada.draft.change(`${"x".repeat(65_537)}cat!`, 65_537)
      if (timing === "after") {
        await Bun.sleep(0)
        expect(ada.errors.shift()).toEqual(rejection)
      }
      ada.draft.change("cat!", 0)
      await ada.seat.stop()
      expect((await bo.seat.snapshot()).summary?.text).toBe("dog cat!")
    })
  })
}

test("a deletion queued behind a lost reply spares text inserted inside the lost range", async () => {
  await twoTerminals(async (ada, bo) => {
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      const { draftID, version } = await update(...args)
      await bo.seat.update(draftID, { version, diff: { start: 1, remove: 1, insert: "X" } })
      throw new Error("Lost reply")
    })
    ada.draft.change("ABC")
    ada.draft.change("")
    await ada.seat.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe("X")
  })
})

for (const event of ["delivered", "withheld"]) {
  test(`a sent snapshot after a lost reply moves only later typing when the event is ${event}`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      if (event === "withheld") spyOn(ada.draft, "receive").mockImplementation(() => {})
      const { update } = ada.seat
      spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
        const { draftID, version } = await update(...args)
        await bo.seat.send(draftID, version)
        throw new Error("Lost reply")
      })
      ada.draft.change("A")
      ada.draft.change("AB")
      await Bun.sleep(0)
      expect((await bo.seat.snapshot()).summary?.text).toBe("B")
      expect(ada.read().note).toContain("Your edit moved to a new draft")
      ada.draft.change("BC")
      await ada.seat.stop()
      expect((await bo.seat.snapshot()).summary?.text).toBe("BC")
      expect(prompts).toEqual(["Room summary from Bo\nA"])
    })
  })
}

test("a queued replacement preserves a teammate's insertion inside the selected local text", async () => {
  await twoTerminals(async (ada, bo) => {
    const { update } = ada.seat
    const saves = spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      const { draftID, version } = await update(...args)
      return bo.seat.update(draftID, { version, diff: { start: 1, remove: 1, insert: "🦊" } })
    })
    ada.draft.change("ABC")
    ada.draft.change("done")
    await ada.seat.stop()
    expect(saves).toHaveBeenCalledTimes(2)
    expect((await bo.seat.snapshot()).summary?.text).toBe("🦊done")
  })
})

test("catch-up confirms a dropped event and two lost replies before the seat leaves", async () => {
  await twoTerminals(async (ada, bo) => {
    spyOn(ada.draft, "receive").mockImplementation(() => {})
    const { update } = ada.seat
    const writes = spyOn(ada.seat, "update").mockImplementation(async (...args) => {
      const result = await update(...args)
      if (result.text === "A") throw new Error("Lost reply")
      return result
    })
    ada.draft.change("A")
    ada.draft.change("AB")
    await ada.seat.stop()
    expect(writes.mock.calls[1]).toEqual(writes.mock.calls[0])
    expect((await bo.seat.snapshot()).summary?.text).toBe("AB")
  })
})

test("a peer typing identical text cannot confirm a lost save or authorize Send", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    const { version, draftID } = bo.read().summary
    const failure = new Error("Disconnected")
    spyOn(ada.seat, "update")
      .mockImplementationOnce(async () => {
        await bo.seat.update(draftID, { version, seq: 0, diff: { start: 0, remove: 0, insert: "A" } })
        throw failure
      })
      .mockRejectedValueOnce(failure)
    ada.draft.change("A")
    ada.draft.change("AB")
    ada.draft.send()
    await ada.seat.stop()
    expect(ada.errors.shift()).toBe(failure)
    expect(ada.draft.unsaved()).toEqual({ version, draftID, text: "AB" })
    expect((await bo.seat.snapshot()).summary?.text).toBe("A")
    expect(prompts).toEqual([])
  })
})

test("new keystrokes during the next open never disappear into the sent draft", async () => {
  await twoTerminals(async (ada, _bo, prompts) => {
    const { open } = ada.seat
    spyOn(ada.seat, "open").mockImplementationOnce(() => {
      ada.draft.change("ABC")
      return open()
    })
    ada.draft.change("A")
    ada.draft.send()
    ada.draft.change("AB")
    await ada.draft.stop()
    expect((await ada.seat.snapshot()).summary?.text).toBe("BC")
    expect(prompts).toEqual(["Room summary from Ada\nA"])
  })
})

test("a lost replay window uses the original deletion anchors after a missed condition", async () => {
  await twoTerminals(async (ada, bo) => {
    bo.draft.change("abcdef")
    await Bun.sleep(0)
    spyOn(ada.draft, "receive").mockImplementation(() => {})
    const { update } = ada.seat
    // A reloaded server has the saved Yjs versions but no live operations.
    if (!ada.seat.catchUp) throw new Error("Missing catch-up RPC")
    spyOn(ada.seat, "catchUp").mockImplementation(async () => {
      const { summary, ...snapshot } = await ada.seat.snapshot()
      if (!summary) throw new Error("Missing draft")
      return { ...snapshot, summary }
    })
    const { version, draftID } = bo.read().summary
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      await bo.seat.update(draftID, { version, diff: { start: 1, remove: 5, insert: "D" } })
      return update(...args)
    })
    ada.draft.change("abcdefA")
    ada.draft.change("abcBA")
    ada.draft.change("ab")
    ada.draft.change("aCb")
    await ada.seat.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe("aCD")
  })
})

for (const action of ["undo", "retype", "replace"]) {
  test(`Enter after a queued ${action} leaves a single read-only receipt`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      const { draftID } = ada.read().summary
      ada.draft.change("A")
      if (action === "replace") ada.draft.change("A", 1, { start: 0, remove: 1 })
      else {
        ada.draft.change(action === "undo" ? "AB" : "")
        ada.draft.change("A")
      }
      ada.draft.send()
      await ada.draft.stop()
      const receipt = (await bo.seat.snapshot()).summary
      expect(receipt?.draftID).toBe(draftID)
      expect(receipt?.sentBy?.name).toBe("Ada")
      expect(ada.read().summary.sentBy?.name).toBe("Ada")
      expect(prompts).toEqual(["Room summary from Ada\nA"])
    })
  })
}

test("Enter cannot send matching text while a save is still unconfirmed", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    bo.draft.change("dog")
    await Bun.sleep(0)
    const offline = new Error("offline")
    spyOn(ada.seat, "update").mockRejectedValue(offline)
    ada.draft.change("dog.")
    await Bun.sleep(0)
    ada.draft.change("dog")
    await Bun.sleep(0)
    ada.draft.send()
    await ada.draft.stop()
    expect(prompts).toEqual([])
    expect(ada.read().note).toContain("Save unconfirmed")
    expect(ada.errors.splice(0)).toEqual([offline, offline, offline])
  })
})

test("an offline edit stays copyable if a peer sent the draft while away", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    const initial = ada.read().summary
    bo.draft.change("dog")
    bo.draft.send()
    await bo.draft.stop()
    const current = await ada.seat.open()
    expect(current.draftID).not.toBe(initial.draftID)
    const update = spyOn(ada.seat, "update")
    let state: DraftState | undefined
    const reopened = createDraft(
      ada.seat,
      current,
      (next) => {
        state = next
      },
      (error) => ada.errors.push(error),
      { draftID: initial.draftID, version: initial.version, text: "dog pending" },
    )
    reopened.resync()
    await reopened.stop()
    expect(state?.text).toBe("")
    expect(state?.note).toContain("dog pending")
    expect(update).not.toHaveBeenCalled()
    expect(prompts).toEqual(["Room summary from Bo\ndog"])
  })
})

test("a Send between catch-up and the confirming snapshot moves only the unconfirmed suffix", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    spyOn(ada.draft, "receive").mockImplementation(() => {})
    const { update, catchUp } = ada.seat
    if (!catchUp) throw new Error("Missing catch-up RPC")
    spyOn(ada.seat, "update").mockImplementation(async (...args) => {
      const result = await update(...args)
      if (result.text === "A") throw new Error("lost reply")
      return result
    })
    spyOn(ada.seat, "catchUp").mockImplementationOnce(async (draftID, version) => {
      const result = await catchUp(draftID, version)
      if (!("ops" in result)) throw new Error("Missing operation")
      await bo.seat.send(draftID, result.version)
      return result
    })
    ada.draft.change("A")
    ada.draft.change("AB")
    await ada.draft.stop()
    expect(prompts).toEqual(["Room summary from Bo\nA"])
    expect(ada.read().text).toBe("B")
    expect(ada.read().summary.sentBy).toBeUndefined()
    expect((await bo.seat.snapshot()).summary?.text).toBe("B")
  })
})

test("an old Send event cannot confirm a missing edit after the draft has been replaced", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    const { receive } = ada.draft
    spyOn(ada.draft, "receive").mockImplementation((next, op) => {
      if (next.sentBy) receive(next, op)
    })
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      const { draftID, version } = await update(...args)
      await bo.seat.send(draftID, version)
      const next = await bo.seat.open()
      await bo.seat.update(next.draftID, { version: next.version, diff: { start: 0, remove: 0, insert: "T" } })
      throw new Error("Lost reply")
    })
    ada.draft.change("A")
    ada.draft.change("AB")
    await ada.draft.stop()
    expect(prompts).toEqual(["Room summary from Bo\nA"])
    expect((await bo.seat.snapshot()).summary?.text).toBe("T")
    expect(ada.draft.unsaved()?.text).toBe("AB")
    expect(ada.errors.shift()).toEqual(
      new Error("Could not confirm the previous draft. Copy your edits before leaving."),
    )
  })
})

test("a refused old base can follow peer ranges and retry at a new sequence", async () => {
  await twoTerminals(async (ada, bo) => {
    const { update } = ada.seat
    const writes = spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      const { draftID, version } = bo.read().summary
      const x = await bo.seat.update(draftID, { version, diff: { start: 0, remove: 0, insert: "X" } })
      for (let seq = 0; seq < 65; seq++)
        await bo.seat.update(draftID, { version: x.version, seq, diff: { start: 0, remove: 0, insert: "" } })
      return update(...args)
    })
    ada.draft.change("A")
    ada.draft.change("AB")
    await ada.draft.stop()
    expect(writes.mock.calls.map(([, change]) => change.seq)).toEqual([0, 1])
    expect((await bo.seat.snapshot()).summary?.text).toBe("XAB")
  })
})

test("a refused empty Send releases later typing without sending it", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    const { send } = ada.seat
    spyOn(ada.seat, "send").mockImplementationOnce((...args) => {
      ada.draft.change("B")
      return send(...args)
    })
    ada.draft.send()
    await ada.draft.stop()
    expect(ada.errors.shift()).toMatchObject({ type: "empty_draft" })
    expect((await bo.seat.snapshot()).summary?.text).toBe("B")
    expect(prompts).toEqual([])
  })
})

test("a peer snapshot raises the minimum count for the next save", async () => {
  await twoTerminals(async (ada, bo) => {
    ada.draft.change("A")
    await Bun.sleep(0)
    bo.draft.change("XA")
    await Bun.sleep(0)
    const { update } = ada.seat
    spyOn(ada.draft, "receive").mockImplementation(() => {})
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => ({
      ...(await update(...args)),
      committedVersion: 2,
    }))
    ada.draft.change("XAB")
    await Bun.sleep(0)
    expect(ada.errors.shift()).toEqual(new Error("Unexpected summary commit"))
    expect(ada.draft.unsaved()?.text).toBe("XAB")
    ada.draft.retryOrRefresh()
    await ada.draft.stop()
    expect(ada.draft.unsaved()).toBeUndefined()
    expect((await bo.seat.snapshot()).summary?.text).toBe("XAB")
  })
})

test("a delayed open at an unseen earlier version cannot invalidate the next commit", async () => {
  await twoTerminals(async (ada, bo) => {
    spyOn(ada.draft, "receive").mockImplementation(() => {})
    const { draftID, version } = bo.read().summary
    const a = await bo.seat.update(draftID, { version, diff: { start: 0, remove: 0, insert: "A" } })
    const delayed = await ada.seat.open()
    await bo.seat.update(draftID, { version: a.version, diff: { start: 1, remove: 0, insert: "B" } })
    ada.draft.apply(await ada.seat.open())
    await Bun.sleep(0)
    expect(ada.read().text).toBe("AB")
    ada.draft.apply(delayed)
    expect(ada.read().text).toBe("AB")
    await Bun.sleep(0)
    ada.draft.change("ABC")
    await ada.draft.stop()
    expect(ada.draft.unsaved()).toBeUndefined()
    expect(ada.read().summary.text).toBe("ABC")
    expect((await bo.seat.snapshot()).summary?.text).toBe("ABC")
  })
})

for (const withHistory of [true, false]) {
  test(`two valid pastes survive a peer deletion across the first gap, history ${withHistory}`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      bo.draft.change("abcde")
      await Bun.sleep(0)
      if (!withHistory) {
        spyOn(ada.draft, "receive").mockImplementation(() => {})
        if (!ada.seat.catchUp) throw new Error("Missing catch-up RPC")
        spyOn(ada.seat, "catchUp").mockImplementation(async () => {
          const { summary, ...snapshot } = await ada.seat.snapshot()
          if (!summary) throw new Error("Missing draft")
          return { ...snapshot, summary }
        })
      }
      const { update } = ada.seat
      const attempts = spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
        const { draftID, version } = bo.read().summary
        await bo.seat.update(draftID, { version, diff: { start: 1, remove: 3, insert: "" } })
        return update(...args)
      })
      const first = "x".repeat(33_000)
      const last = "🦊".repeat(33_000)
      ada.draft.change(`ab${first}cde`)
      ada.draft.change(`ab${first}cde${last}`)
      await ada.draft.stop()
      const sizes = attempts.mock.calls.map(([, { diff }]) =>
        [diff].flat().reduce((total, edit) => total + [...edit.insert].length, 0),
      )
      expect(sizes.every((size) => size <= 65_536)).toBe(true)
      expect((await bo.seat.snapshot()).summary?.text === `a${first}e${last}`).toBe(true)
      expect(ada.read().text === `a${first}e${last}`).toBe(true)
      expect(prompts).toEqual([])
    })
  })
}

for (const peer of ["", "Bo's notes"]) {
  test(`a deletion during Send preserves the revision after ${peer || "an empty successor"}`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      ada.draft.change("Plan!")
      await Bun.sleep(0)
      const { send, open } = ada.seat
      spyOn(ada.seat, "send").mockImplementationOnce((...args) => {
        ada.draft.change("Plan")
        return send(...args)
      })
      if (peer) {
        spyOn(ada.seat, "open").mockImplementationOnce(async () => {
          const { draftID, version } = await bo.seat.open()
          await bo.seat.update(draftID, { version, diff: { start: 0, remove: 0, insert: peer } })
          return open()
        })
      }
      ada.draft.send()
      await ada.draft.stop()
      const expected = peer ? `${peer}\nPlan` : "Plan"
      expect(prompts).toEqual(["Room summary from Ada\nPlan!"])
      expect((await bo.seat.snapshot()).summary?.text).toBe(expected)
      expect(ada.read().text).toBe(expected)
    })
  })
}

test("a correction confined to typing after Send moves only the new text", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    ada.draft.change("Plan")
    ada.draft.send()
    ada.draft.change("Plan B")
    ada.draft.change("Plan C")
    await ada.draft.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe(" C")
    expect(prompts).toEqual(["Room summary from Ada\nPlan"])
  })
})

test("two independent pastes preserve a peer insertion inside a deletion across repeated misses", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    bo.draft.change("abcdefghij")
    await Bun.sleep(0)
    spyOn(ada.draft, "receive").mockImplementation(() => {})
    const { draftID, version } = bo.read().summary
    const { update } = ada.seat
    const attempts = spyOn(ada.seat, "update")
      .mockImplementationOnce(async (...args) => {
        await bo.seat.update(draftID, { version, diff: { start: 1, remove: 8, insert: "" } })
        await bo.seat.update(draftID, { version, diff: { start: 5, remove: 0, insert: "!" } })
        return update(...args)
      })
      .mockImplementationOnce(async (...args) => {
        await bo.seat.update(draftID, { version, diff: { start: 0, remove: 0, insert: "A".repeat(32_768) } })
        return update(...args)
      })
    const a = `${"A".repeat(32_767)}xA`
    const b = "B".repeat(32_769)
    ada.draft.change(`ab${a}cdefghij`)
    ada.draft.change(`ab${a}cdefgh${b}ij`)
    await ada.draft.stop()
    expect(attempts.mock.calls.map(([, change]) => change.version === version)).toEqual([true, true, true, true])
    const expected = `${"A".repeat(32_768)}a${a}!${b}j`
    expect((await bo.seat.snapshot()).summary?.text === expected).toBe(true)
    expect(ada.read().text === expected).toBe(true)
    expect(prompts).toEqual([])
  })
})

test("a peer Send between paste retries delivers one whole paste and moves only the other", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    bo.draft.change("abcde")
    await Bun.sleep(0)
    const { draftID, version } = bo.read().summary
    const { update } = ada.seat
    spyOn(ada.seat, "update")
      .mockImplementationOnce(async (...args) => {
        await bo.seat.update(draftID, { version, diff: { start: 1, remove: 3, insert: "" } })
        return update(...args)
      })
      .mockImplementationOnce(async (...args) => {
        const first = await update(...args)
        await bo.seat.send(draftID, first.version)
        return first
      })
    const a = "a".repeat(33_000)
    const b = "b".repeat(33_000)
    ada.draft.change(`ab${a}cde`)
    ada.draft.change(`ab${a}cde${b}`)
    await ada.draft.stop()
    expect(prompts.length).toBe(1)
    expect(prompts[0] === `Room summary from Bo\na${a}e`).toBe(true)
    expect((await bo.seat.snapshot()).summary?.text === b).toBe(true)
    expect(ada.read().text === b).toBe(true)
  })
})

test("multiple disconnects keep both recovery copies separate from the peer draft", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    const original = ada.read().summary
    bo.draft.change("Plan A")
    await Bun.sleep(0)
    const current = await ada.seat.open()
    const update = spyOn(ada.seat, "update").mockRejectedValue(new Error("offline"))
    const first = createDraft(
      ada.seat,
      current,
      () => {},
      () => {},
      {
        draftID: original.draftID,
        version: original.version,
        text: "Plan B",
      },
    )
    first.change("Plan C")
    await first.stop()
    update.mockRestore()
    bo.draft.change("Plan D")
    await Bun.sleep(0)
    const next = await ada.seat.open()
    let shown: DraftState | undefined
    const returned = createDraft(
      ada.seat,
      next,
      (s) => {
        shown = s
      },
      (e) => ada.errors.push(e),
      first.unsaved(),
    )
    returned.resync()
    await returned.stop()
    expect(shown?.note).toContain("Plan C")
    expect(shown?.note).toContain("Plan B")
    expect((await bo.seat.snapshot()).summary?.text).toBe("Plan D")
    expect(prompts).toEqual([])
  })
})

test("same draft recovery keeps two large pastes within the room limit", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    const initial = ada.read().summary
    const text = `${"🦊".repeat(65_536)}B`
    const draft = createDraft(
      ada.seat,
      initial,
      () => {},
      (error) => ada.errors.push(error),
      {
        draftID: initial.draftID,
        version: initial.version,
        text,
      },
    )
    draft.resync()
    await draft.stop()
    expect((await bo.seat.snapshot()).summary?.text === text).toBe(true)
    expect(draft.unsaved()).toBeUndefined()
    expect(prompts).toEqual([])
  })
})

for (const mode of ["events", "catch-up", "snapshot"]) {
  test(`bounded paste retry keeps a queued replacement on its selected word with ${mode}`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      const initial = "abc left target right xyz"
      bo.draft.change(initial)
      await Bun.sleep(0)
      if (mode !== "events") spyOn(ada.draft, "receive").mockImplementation(() => {})
      if (mode === "snapshot" && ada.seat.catchUp) {
        spyOn(ada.seat, "catchUp").mockImplementation(async () => {
          const { summary, ...rest } = await ada.seat.snapshot()
          if (!summary) throw new Error("Missing draft")
          return { ...rest, summary }
        })
      }
      const { draftID, version } = bo.read().summary
      const { update } = ada.seat
      let interim: string | undefined
      const calls = spyOn(ada.seat, "update")
        .mockImplementation((...args) => {
          interim = ada.read().text
          return update(...args)
        })
        .mockImplementationOnce(async (...args) => {
          await bo.seat.update(draftID, {
            version,
            diff: [
              { start: 1, remove: 2, insert: "" },
              { start: 4, remove: 5, insert: "" },
              { start: 15, remove: 6, insert: "" },
            ],
          })
          return update(...args)
        })
      const first = "x".repeat(33_000)
      const second = "y".repeat(33_000)
      ada.draft.change(`ab${first}c left target right xyz`)
      ada.draft.change(`ab${first}c left ${second} right xyz`, undefined, { start: 9 + first.length, remove: 6 })
      await ada.draft.stop()
      const expected = `a${first} ${second} xyz`
      expect(
        calls.mock.calls.every(([, { diff }]) => [diff].flat().reduce((n, e) => n + e.insert.length, 0) <= 65_536),
      ).toBe(true)
      expect((await bo.seat.snapshot()).summary?.text === expected).toBe(true)
      expect(interim === expected).toBe(true)
      expect(ada.read().text === expected).toBe(true)
      expect(prompts).toEqual([])
    })
  })
}

for (const history of [true, false]) {
  test(`late deletion keeps a teammate's sent wording with history ${history}`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      bo.draft.change("Plan! Draft")
      await Bun.sleep(0)
      if (!history) spyOn(ada.draft, "receive").mockImplementation(() => {})
      const { update, open } = ada.seat
      spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
        const { draftID, version } = bo.read().summary
        const written = await bo.seat.update(draftID, { version, diff: { start: 6, remove: 5, insert: "Final" } })
        await bo.seat.send(draftID, written.version)
        return update(...args)
      })
      spyOn(ada.seat, "open").mockImplementationOnce(async () => {
        const next = await bo.seat.open()
        await bo.seat.update(next.draftID, {
          version: next.version,
          diff: { start: 0, remove: 0, insert: "Peer note" },
        })
        return open()
      })
      ada.draft.change("Plan Draft")
      await ada.draft.stop()
      expect(prompts).toEqual(["Room summary from Bo\nPlan! Final"])
      expect((await bo.seat.snapshot()).summary?.text).toBe("Peer note\nPlan Final")
      expect(ada.read().text).toBe("Peer note\nPlan Final")
    })
  })
}

for (const extra of ["", " Next", "both ends"]) {
  test(`undo during Send carries only new typing: ${extra || "nothing"}`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      ada.draft.change("Plan!")
      await Bun.sleep(0)
      const { send } = ada.seat
      const writes = spyOn(ada.seat, "update")
      spyOn(ada.seat, "send").mockImplementationOnce((...args) => {
        ada.draft.change("Plan")
        ada.draft.change("Plan!")
        if (extra) ada.draft.change("Plan! Next")
        if (extra === "both ends") ada.draft.change("New Plan! Next")
        return send(...args)
      })
      ada.draft.send()
      await ada.draft.stop()
      const current = (await bo.seat.snapshot()).summary
      expect(prompts).toEqual(["Room summary from Ada\nPlan!"])
      if (!extra) {
        expect(writes).not.toHaveBeenCalled()
        expect(current?.sentBy?.name).toBe("Ada")
      } else {
        expect(current?.text).toBe(extra === "both ends" ? "New  Next" : extra)
        expect(current?.text).toBe(ada.read().text)
      }
    })
  })
}

test("late deletion with no receipt keeps a copy without modifying a successor", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    bo.draft.change("Plan! Draft")
    await Bun.sleep(0)
    spyOn(ada.draft, "receive").mockImplementation(() => {})
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
      const { draftID, version } = bo.read().summary
      const written = await bo.seat.update(draftID, { version, diff: { start: 6, remove: 5, insert: "Final" } })
      await bo.seat.send(draftID, written.version)
      const next = await bo.seat.open()
      await bo.seat.update(next.draftID, { version: next.version, diff: { start: 0, remove: 0, insert: "Peer note" } })
      return update(...args)
    })
    ada.draft.change("Plan Draft")
    await ada.draft.stop()
    expect(prompts).toEqual(["Room summary from Bo\nPlan! Final"])
    expect((await bo.seat.snapshot()).summary?.text).toBe("Peer note")
    expect(ada.read().text).toBe("Peer note")
    expect(ada.read().note).toContain("Plan Draft")
    expect(ada.draft.unsaved()?.text).toBe("Plan Draft")
  })
})

// Crossing the wire limit may change the grouping of requests, never the
// location of a replacement or the intervening peer characters.
for (const reversed of [false, true]) {
  test(`replacement order survives deleted anchors above and below the wire limit, reverse ${reversed}`, async () => {
    for (const size of [32768, 32769]) {
      await twoTerminals(async (ada, bo, prompts) => {
        const original = "abcdefghijklmnop"
        bo.draft.change(original)
        await Bun.sleep(0)
        const { draftID, version } = bo.read().summary
        const { update } = ada.seat
        spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
          await bo.seat.update(draftID, {
            version,
            diff: [
              { start: 1, remove: 4, insert: "" },
              { start: 6, remove: 3, insert: "" },
              { start: 11, remove: 4, insert: "" },
            ],
          })
          await bo.seat.update(draftID, {
            version,
            diff: [
              { start: 3, remove: 0, insert: "!" },
              { start: 13, remove: 0, insert: "?" },
            ],
          })
          return update(...args)
        })
        const x = "🦊".repeat(size)
        const y = "Y".repeat(size)
        const left = { start: 2, remove: 2, insert: x }
        const right = { start: 12, remove: 2, insert: y }
        let view = original
        for (const edit of reversed ? [right, left] : [left, right]) {
          const start = edit.start + (edit === right && !reversed ? x.length - 2 : 0)
          view = view.slice(0, start) + edit.insert + view.slice(start + 2)
          ada.draft.change(view, start + edit.insert.length, { start, remove: 2 })
        }
        await ada.draft.stop()
        const expected = `a!${x}fjk?${y}p`
        expect((await bo.seat.snapshot()).summary?.text === expected).toBe(true)
        expect(ada.read().text === expected).toBe(true)
        expect(prompts).toEqual([])
      })
    }
  })
}
