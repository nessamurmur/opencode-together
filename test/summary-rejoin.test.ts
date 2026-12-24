import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { Plugin as Tui } from "@opencode/plugin/tui"
import "@opentui/solid/preload"
import type { SummaryEvent } from "../src/rpc.ts"
import { createPlugin } from "../src/server.ts"
import { openSeat, type SeatRpc } from "../src/tui/seat.ts"
import type { View } from "../src/tui/view.ts"
import { freshRoom } from "../tests/property/support/room.ts"

// Restore Bun's stack handling for Hegel after compiling the Summary component.
const { prepareStackTrace, stackTraceLimit } = Error
const { createSummary } = await import("../src/tui/summary.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

for (const reason of ["rename", "expiry"]) {
  test(`/summary lists both editors after ${reason}`, async () => {
    let now = 0
    const room = freshRoom()
    const location = { directory: "project" }
    const errors: string[] = []
    const listeners: ReturnType<typeof createSummary>[] = []
    let handlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {}
    const stop = await createPlugin({ now: () => now }).setup({
      location,
      storage: { scan: async () => ({ entries: [] }), set: async () => {} },
      tool: { transform: async () => {} },
      session: { get: async () => ({ location }), hook: async () => {} },
      rpc: {
        register: async (_: unknown, methods: typeof handlers) => {
          handlers = methods
          return {
            events: {
              emit: async (name: string, data: SummaryEvent) => {
                if (name === "summary") for (const client of listeners) client.receive(data)
              },
            },
          }
        },
      },
    } as unknown as Plugin.Context)
    const call = (method: keyof SeatRpc) => (input: unknown) =>
      handlers[method](input, {
        error(type: string) {
          throw Object.assign(new Error(type), { type })
        },
      })
    const rpc: SeatRpc = {
      join: call("join"),
      leave: call("leave"),
      beat: call("beat"),
      say: call("say"),
      open: call("open"),
      snapshot: call("snapshot"),
      update: call("update"),
      send: call("send"),
    }
    async function terminal(name: string) {
      const joined = Promise.withResolvers<void>()
      let view: View = { status: "idle" }
      const seat = openSeat({
        rpc,
        room,
        location,
        name,
        onView(next) {
          view = next
          if (view.status === "joined") joined.resolve()
        },
      })
      await joined.promise
      const ctx = {
        keymap: { dispatch() {} },
        ui: {
          router: { current: () => ({ type: "session", sessionID: room }) },
          panel: { current() {}, open() {} },
          toast: { show: ({ message }: { message: string }) => errors.push(message) },
        },
      } as unknown as Tui.Context
      const client = createSummary({
        ctx,
        seat: () => seat,
        view: () => view,
        name: () => name,
        location: async () => location,
        select() {},
      })
      listeners.push(client)
      return { seat, client }
    }
    const ada = await terminal("Ada")
    const bo = await terminal("Bo")
    try {
      await ada.client.sendSummary("visit")
      const draft = ada.client.draft()
      if (!draft) throw new Error("Ada could not open the draft")
      draft.text = "Ready"
      await Bun.sleep(0)
      await bo.client.sendSummary()
      await Bun.sleep(0)
      for (const c of listeners) expect(c.draft()?.editors).toBe("Ada, Bo")
      if (reason === "rename") {
        await bo.seat.rename("Bee")
      } else {
        now = 10_000
        await ada.seat.resync()
        now = 16_000
        await bo.seat.resync()
        bo.client.resync()
      }
      await bo.client.sendSummary()
      const reopened = bo.client.draft()
      if (!reopened) throw new Error("Bo could not reopen the draft")
      expect(reopened.draftID).toBe(draft.draftID)
      expect(reopened.text).toBe("Ready")
      const beforeTyping = await ada.seat.snapshot()
      reopened.text = "ReadyAgain"
      await Bun.sleep(0)
      const names = ["Ada", reason === "rename" ? "Bee" : "Bo"]
      const snapshot = await ada.seat.snapshot()
      expect(snapshot.members.map((m) => m.name)).toEqual(names)
      for (const c of listeners) expect(c.draft()?.text).toBe("ReadyAgain")
      expect(errors).toEqual([])
      expect(beforeTyping.summary?.editors.map((m) => m.name)).toEqual(names)
      expect(snapshot.summary?.editors.map((m) => m.name)).toEqual(names)
      for (const c of listeners) expect(c.draft()?.editors).toBe(names.join(", "))
    } finally {
      await bo.seat.stop()
      await ada.seat.stop()
      await stop?.()
    }
  })
}
