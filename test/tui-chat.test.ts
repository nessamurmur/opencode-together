import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable } from "@opentui/core"
import "@opentui/solid/preload"
import { PALETTE } from "../src/palette.ts"

const { testRender, useRenderer } = await import("@opentui/solid")
const { createSignal, createEffect } = await import("solid-js")
// Babel installs its own stack formatter when compiling JSX. Restore Bun's for Hegel's call-site lookup.
const { prepareStackTrace, stackTraceLimit } = Error
const { Chat } = await import("../src/tui/plugin.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

const peers = [1, 2].map((i) => ({ ...PALETTE[i], name: "Sam", initial: "S", memberID: String(i) }))
const me = { ...PALETTE[0], name: "Ada", initial: "A", memberID: "0" }

function openChat(draft = { text: "" }, failOnce = false) {
  const errors: string[] = []
  const [width, drag] = createSignal(67)
  const [fullscreen, takeover] = createSignal(false)
  const render = () => {
    const renderer = useRenderer()
    const ctx = {
      renderer,
      themeMode: "dark",
      theme: {
        text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } },
        background: { base: "#000000", raised: { high: "#333333" } },
        border: { base: "#444444" },
      },
      keymap: { layer() {} },
      ui: { toast: { show: ({ message }: { message: string }) => errors.push(message) } },
      storage: {
        store: () => [
          draft,
          async (update: (d: typeof draft) => void) => {
            if (failOnce) {
              failOnce = false
              throw new Error("disk full")
            }
            update(draft)
          },
        ],
      },
    } as unknown as Plugin.Context
    const split = new BoxRenderable(renderer, { flexDirection: "row", width: 160 - 42, height: "100%" })
    split.add(new BoxRenderable(renderer, { id: "session-pane", flexGrow: 1 }))
    const panel = new BoxRenderable(renderer, { width: width() })
    split.add(panel)
    createEffect(() => {
      panel.width = width()
    })
    panel.add(
      Chat({
        ctx,
        sessionID: "session",
        view: () => ({
          status: "joined",
          room: "session",
          me: me.memberID,
          members: [me, ...peers],
          messages: peers.map((from, i) => ({ from, at: i, id: String(i), text: "Hello" })),
        }),
        focused: true,
        get fullscreen() {
          return fullscreen()
        },
        get width() {
          return width()
        },
        takeover: () => takeover(true),
        close() {},
        read() {},
        mount() {},
        send: async () => true,
      }),
    )
    return split
  }
  return { render, drag, fullscreen, errors }
}

const dimensions = { width: 160, height: 32 }

test("same-name peers keep their icons in both the roster and the transcript", async () => {
  await using screen = await testRender(openChat().render, dimensions)
  await screen.flush()
  const frame = screen.captureCharFrame()
  for (const peer of peers) expect(frame.split(`${peer.icon} S Sam`).length - 1).toBe(2)
})

test("with 42 vertical tab columns, a divider drag leaves 50 session cells or opens fullscreen", async () => {
  const chat = openChat()
  await using screen = await testRender(chat.render, dimensions)
  await screen.flush()
  await Bun.sleep(80)
  expect(chat.fullscreen()).toBe(false)
  chat.drag(73)
  await screen.flush()
  await Bun.sleep(80)
  expect(chat.fullscreen()).toBe(true)
})

test("a draft write failure is reported and the next edit survives reopening", async () => {
  const draft = { text: "" }
  const chat = openChat(draft, true)
  {
    await using screen = await testRender(chat.render, dimensions)
    await screen.flush()
    await screen.mockInput.typeText("ok")
    await screen.flush()
    expect(chat.errors).toEqual(["Couldn't save the room draft."])
  }
  await using reopened = await testRender(openChat(draft).render, dimensions)
  await reopened.flush()
  expect(reopened.captureCharFrame()).toContain("> ok")
})
