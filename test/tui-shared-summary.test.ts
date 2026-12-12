import { expect, test } from "bun:test"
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
  return { seat, draft, read: () => state }
}

async function twoTerminals(run: (ada: Terminal, bo: Terminal, prompts: string[]) => Promise<void>) {
  const room = freshRoom()
  const prompts: string[] = []
  const errors: unknown[] = []
  const terminals: Terminal[] = []
  let handlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {}
  const stop = await createPlugin().setup({
    storage: { scan: async () => ({ entries: [] }), set: async () => {} },
    session: { prompt: async ({ text }: { text: string }) => prompts.push(text) },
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
    await run(terminals[0], terminals[1], prompts)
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
  await twoTerminals(async (ada, bo, prompts) => {
    ada.draft.change("Plan")
    await Bun.sleep(0)
    ada.draft.send()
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
