import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import "@opentui/solid/preload"

const { testRender } = await import("@opentui/solid")
const { prepareStackTrace, stackTraceLimit } = Error
const { registerBots } = await import("../src/tui/bots.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

test("Enter opens the highlighted bot even when names match, and Esc keeps the selection", async () => {
  let render!: () => JSX.Element
  let pressEscape!: () => void
  const bots = [
    { id: "a", name: "Scout", job: "Read issues" },
    { id: "b", name: "Scout", job: "Check links" },
  ]
  registerBots({
    ui: {
      slot() {},
      router: {
        register(route: { render: () => JSX.Element }) {
          render = route.render
        },
      },
    },
    client: { rpc: () => ({ listBots: async () => ({ bots }) }) },
    theme: {
      text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } },
      background: { base: "#000000", raised: { high: "#333333" } },
    },
    keymap: {
      layer(factory: () => { commands: { bind: string; run: () => void }[] }) {
        for (const command of factory().commands) if (command.bind === "escape") pressEscape = command.run
      },
    },
  } as unknown as Plugin.Context)
  await using screen = await testRender(render, { width: 52, height: 12 })
  await screen.flush()
  screen.mockInput.pressArrow("down")
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("Check links")
  screen.mockInput.pressEnter()
  await screen.flush()
  const frame = screen.captureCharFrame()
  expect(frame).toContain("Check links")
  expect(frame).not.toContain("Read issues")
  expect(frame).toContain("[Chat]")
  const rows = frame.split("\n")
  const y = rows.findIndex((row) => row.includes("Reports"))
  await screen.mockMouse.click(rows[y].indexOf("Reports"), y)
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("This server does not support bot chat.")
  pressEscape()
  await screen.flush()
  expect(screen.captureCharFrame()).toMatch(/▶ Scout\s+Check links/)
  screen.mockInput.pressEnter()
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("[Chat]")
})
