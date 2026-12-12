import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import "@opentui/solid/preload"
import { PANEL } from "../src/tui/shared.ts"

const { testRender } = await import("@opentui/solid")
const { prepareStackTrace, stackTraceLimit } = Error
const { registerBots } = await import("../src/tui/bots.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

test("/bots keeps the session open and Esc restores the room panel", async () => {
  let panel = PANEL
  let presentation: string | undefined
  let renderPanel: () => JSX.Element
  const keys = new Map<string, () => void>()
  const ctx = {
    ui: {
      router: {
        register() {},
        current: () => ({ type: "session", sessionID: "one" }),
        navigate() {
          throw new Error("Leaving the session cancels the pending summary draft")
        },
      },
      panel: {
        current: () => ({ name: panel, sessionID: "one" }),
        open(name: string, options?: { presentation: string }) {
          panel = name
          presentation = options?.presentation
          return true
        },
      },
      slot({ render }: { render: (input: { name: string; sessionID: string }) => JSX.Element }) {
        renderPanel = () => render({ name: panel, sessionID: "one" })
      },
    },
    keymap: {
      layer(factory: () => { commands: { slash?: { name: string }; bind: string; run: () => void }[] }) {
        for (const cmd of factory().commands) keys.set(cmd.slash?.name ?? cmd.bind, cmd.run)
      },
    },
    client: { rpc: () => ({ listBots: async () => ({ bots: [] }) }) },
    data: { session: { get: () => ({}) } },
    theme: { text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } } },
  } as unknown as Plugin.Context
  registerBots(ctx)
  keys.get("bots")?.()
  expect(presentation).toBe("fullscreen")
  await using screen = await testRender(() => renderPanel(), { width: 80, height: 24 })
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("No bots yet")
  keys.get("escape")?.()
  expect(panel).toBe(PANEL)
})
