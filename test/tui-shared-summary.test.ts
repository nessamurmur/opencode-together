import { expect, spyOn, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { SummaryEvent, TextDiff } from "../src/rpc.ts"
import { createPlugin } from "../src/server.ts"
import { openSeat, type SeatRpc } from "../src/tui/seat.ts"
import { createDraft, type DraftState, moveCursor } from "../src/tui/summary-diff.ts"
import { freshRoom } from "../tests/property/support/room.ts"

type Terminal = Awaited<ReturnType<typeof terminal>>

async function terminal(room: string, name: string, rpc: SeatRpc, errors: unknown[]) {
  let memberID = ""
  const joined = Promise.withResolvers<void>()
  const seat = openSeat({
    room,
    name,
    location: { directory: "project" },
    rpc,
    onView(view) {
      if (view.status !== "joined") return
      memberID = view.me
      joined.resolve()
    },
  })
  await joined.promise
  const initial = await seat.open()
  let state: DraftState = { summary: initial, text: initial.text }
  let text = initial.text
  let cursor = 0
  const draft = createDraft(
    seat,
    initial,
    (next) => {
      if (text !== next.text) cursor = next.move?.(cursor) ?? 0
      text = next.text
      state = next
    },
    (error) => errors.push(error),
    () => memberID,
  )
  seat.closeSummary = draft.stop
  function type(insert: string) {
    text = text.slice(0, cursor) + insert + text.slice(cursor)
    cursor += insert.length
    draft.change(text, cursor)
  }
  return { seat, draft, read: () => state, type, errors }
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
  const stop = await createPlugin({ now }).setup({
    storage: { scan: async () => ({ entries: [] }), set: async () => {} },
    tool: { transform: async () => {} },
    session: {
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

test("a remote edit before the cursor keeps it on the same occurrence after an emoji", async () => {
  await twoTerminals(async (ada, bo) => {
    const local = "🍏 orange orange"
    const cursor = "🍏 ora".length
    const prefix = "日\n"
    ada.draft.change(local)
    await Bun.sleep(0)
    const before = ada.read().summary
    bo.draft.change(prefix + local)
    await Bun.sleep(0)
    const after = bo.read().summary
    expect(moveCursor(before, after, cursor)).toBe(prefix.length + cursor)
    bo.draft.change(local)
    await Bun.sleep(0)
    expect(moveCursor(after, bo.read().summary, prefix.length + cursor)).toBe(cursor)
    bo.draft.change(`${local}🍒`)
    await Bun.sleep(0)
    expect(moveCursor(before, bo.read().summary, cursor)).toBe(cursor)
  })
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

test("a queued insertion stays between two remote changes in one reply", async () => {
  const saved = await queuedEdit(
    "Plan A.",
    [
      { start: 0, remove: 0, insert: "New " },
      { start: 8, remove: 1, insert: "!" },
    ],
    "Plan AB.",
    "Plan.",
  )
  expect(saved).toBe("New Plan AB!")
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
    expect(saves.mock.calls[0]).toEqual([draftID, { version, diff: { start: 0, remove: 2, insert: "" } }])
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
      snapshot: async () => ({ room: "room", members: [], messages: [], summary: latest }),
    },
    initial,
    (next) => {
      state = next
    },
    unexpected,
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

for (const events of ["send", "all"]) {
  test(`a new draft opened before retry excludes sent typing with ${events} events withheld`, async () => {
    await twoTerminals(async (ada, bo, prompts) => {
      const { receive } = ada.draft
      spyOn(ada.draft, "receive").mockImplementation((next) => {
        if (events === "send" && !next.sentBy) receive(next)
      })
      const { update } = ada.seat
      spyOn(ada.seat, "update").mockImplementationOnce(async (...args) => {
        const { draftID, version } = await update(...args)
        await bo.seat.send(draftID, version)
        await bo.seat.open()
        throw new Error("Lost reply")
      })
      ada.draft.change("A")
      ada.draft.change("AB")
      await ada.seat.stop()
      expect(prompts).toEqual(["Room summary from Bo\nA"])
      expect((await bo.seat.snapshot()).summary?.text).toBe("B")
      expect(ada.read().note?.includes("Check whether the previous draft included “A”")).toBe(events === "all")
    })
  })
}

test("typing continues at the caret after queued text moves to a new draft", async () => {
  await twoTerminals(async (ada, bo, prompts) => {
    ada.type("A")
    ada.draft.send()
    ada.type("B")
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\nA"])
    expect(ada.read().text).toBe("B")
    ada.type("C")
    await ada.seat.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe("BC")
  })
})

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

test("a correction after typing elsewhere still targets the rejected range", async () => {
  await twoTerminals(async (ada, bo) => {
    bo.draft.change("cat cat")
    await Bun.sleep(0)
    const paste = "x".repeat(65_537)
    const { update } = ada.seat
    spyOn(ada.seat, "update").mockImplementation((id, change) =>
      change.diff?.insert === paste ? Promise.reject({ type: "rpc.invalid_input" }) : update(id, change),
    )
    ada.draft.change(`${paste}cat`, paste.length)
    ada.draft.change(`${paste}cat!`)
    ada.draft.change("cat!", 0)
    await ada.seat.stop()
    expect((await bo.seat.snapshot()).summary?.text).toBe("cat!")
  })
})
