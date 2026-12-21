import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable } from "@opentui/core"
import "@opentui/solid/preload"
import { PALETTE } from "../src/palette.ts"
import { senderLabels } from "../src/tui/view.ts"

const { testRender, useRenderer } = await import("@opentui/solid")
const { createSignal, createEffect } = await import("solid-js")
// Babel installs its own stack formatter when compiling JSX. Restore Bun's for Hegel's call-site lookup.
const { prepareStackTrace, stackTraceLimit } = Error
const { Chat } = await import("../src/tui/chat.tsx")
const { createRoster, Roster } = await import("../src/tui/roster.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

const peers = [1, 2].map((i) => ({ ...PALETTE[i], name: "Sam", initial: "S", memberID: String(i) }))
const me = { ...PALETTE[0], name: "Ada", initial: "A", memberID: "0" }

function openChat(
  draft = { text: "" },
  send = async () => true,
  summary?: { text: string; finish(): void },
  notInHostedRoom?: () => boolean,
) {
  const sessionID = crypto.randomUUID()
  const events = new EventEmitter()
  const history: unknown[] = []
  let failOnce = false
  const errors: string[] = []
  const [width, drag] = createSignal(67)
  const [tab, select] = createSignal<"Chat" | "Summary" | "Plan" | "Diff">("Chat")
  const [fullscreen, takeover] = createSignal(false)
  const [members, setMembers] = createSignal([me, ...peers])
  const messages = [me, ...peers].map((from, i) => ({ from, at: i, id: String(i), text: "Hello" }))
  const render = () => {
    const renderer = useRenderer()
    const ctx = {
      renderer,
      client: { message: { list: async () => ({ data: history, cursor: {} }) }, event: { subscribe: () => [] } },
      data: {
        session: { message: { list: () => history } },
        on(type: string, listener: () => void) {
          events.on(type, listener)
          return () => events.off(type, listener)
        },
      },
      themeMode: "dark",
      theme: {
        text: {
          base: "#ffffff",
          muted: "#aaaaaa",
          action: { primary: { base: "#ffffff" } },
        },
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
    const panel = new BoxRenderable(renderer, { width: width(), focusable: true })
    split.add(panel)
    createEffect(() => {
      panel.width = width()
    })
    panel.add(
      Chat({
        ctx,
        tab,
        select(name) {
          select(name)
          panel.focus()
        },
        draft: summary,
        writing: false,
        summarize() {},
        sessionID,
        notInHostedRoom,
        view: () => ({
          status: "joined",
          room: sessionID,
          me: me.memberID,
          members: members(),
          messages,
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
        mount(_log, _input, shortcuts) {
          if (!shortcuts) return
          renderer.keyInput.on("keypress", (key) => {
            if (key.meta) shortcuts.find((command) => command.bind === `alt+${key.name}`)?.run()
          })
        },
        send,
      }),
    )
    return split
  }
  return {
    render,
    messages,
    select,
    drag,
    fullscreen,
    errors,
    setMembers,
    write(todos: { content: string; status: string }[]) {
      const tool = { type: "tool", name: "todowrite", state: { status: "completed", input: { todos } } }
      history.unshift({ type: "assistant", content: [tool] })
      events.emit("session.tool.success", { data: { sessionID, metadata: { todos } } })
    },
    failNextSave() {
      failOnce = true
    },
  }
}

const dimensions = { width: 160, height: 32 }

for (const [width, name] of [
  [24, "Scout"],
  [34, "Station Announcer"],
] as const) {
  test(`the terminal distinguishes reports from same-name bots at ${width} columns`, async () => {
    const chat = openChat()
    for (const id of ["a", "b"]) {
      const from = { ...me, name, memberID: `ses_bot_${id.repeat(8)}-0000-4000-8000-${id.repeat(12)}` }
      const card = { from, at: 10, id, reportTitle: "Departures", text: "On time" }
      chat.messages.push(card)
    }
    await using screen = await testRender(chat.render, dimensions)
    await screen.flush()
    expect(screen.captureCharFrame()).toContain(`Report by #aaaaaaaa ${name}`)
    expect(screen.captureCharFrame()).toContain(`Report by #bbbbbbbb ${name}`)
    chat.drag(width)
    await screen.flush()
    expect(screen.captureCharFrame()).toMatch(/#aaaaaaaa.*#bbbbbbbb/s)
  })
}

test("two reports from one bot each show the author, title and first line", async () => {
  const chat = openChat()
  const from = { ...me, name: "Scout", memberID: "ses_bot_11111111-0000-4000-8000-0000abcdef12" }
  const first = { from, at: 10, id: "a", reportTitle: "Departures", text: "On time" }
  const second = { from, at: 10, id: "b", reportTitle: "Arrivals", text: "One delay" }
  chat.messages.push(first, second)
  await using screen = await testRender(chat.render, dimensions)
  await screen.flush()
  expect(screen.captureCharFrame()).toMatch(
    /Report by #abcdef12 Scout.*Departures.*On time.*Report by #abcdef12 Scout.*Arrivals.*One delay/s,
  )
})

test("the focused chat input is labelled for the room and says Enter sends there", async () => {
  const chat = openChat({ text: "typed already" })
  await using screen = await testRender(chat.render, dimensions)
  await screen.flush()
  const frame = screen.captureCharFrame()
  expect(frame).toMatch(/── Message the room ─+ *\n *> typed already/)
  expect(frame).toContain("Enter sends to the room · Shift+Enter new line · Esc to prompt")
})

test("Alt+3 shows the agent's next todo list without reopening Plan", async () => {
  const chat = openChat()
  await using screen = await testRender(chat.render, dimensions)
  await screen.flush()
  screen.mockInput.pressKey("3", { meta: true })
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("No plan to show")
  chat.write([
    { content: "Read the notes", status: "completed" },
    { content: "Check the examples", status: "in_progress" },
    { content: "Publish the draft", status: "pending" },
  ])
  await screen.flush()
  expect(screen.captureCharFrame()).toMatch(
    /Completed · Read the notes.*In progress · Check the examples.*Pending · Publish the draft/s,
  )
  chat.write([])
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("No plan to show")
})

for (const tab of ["Chat", "Summary"] as const) {
  for (const via of ["keyboard", "mouse"]) {
    test(`reselecting ${tab} by ${via} keeps typing in the editor`, async () => {
      const chat = openChat(undefined, undefined, { text: "", finish() {} })
      await using screen = await testRender(chat.render, dimensions)
      chat.select("Plan")
      await screen.flush()
      const activate = async () => {
        if (via === "keyboard") screen.mockInput.pressKey(tab === "Chat" ? "1" : "2", { meta: true })
        else {
          const rows = screen.captureCharFrame().split("\n")
          const y = rows.findIndex((row) => row.includes(tab))
          await screen.mockMouse.click(rows[y].indexOf(tab), y)
        }
        await screen.flush()
      }
      await activate()
      await screen.mockInput.typeText("one")
      await screen.flush()
      expect(screen.captureCharFrame()).toContain("one")
      await activate()
      await screen.mockInput.typeText("two")
      await screen.flush()
      expect(screen.captureCharFrame()).toContain("onetwo")
    })
  }
}

test("a single Sam needs only an initial and a name", () => {
  const label = senderLabels([me, peers[0]], me.memberID)
  expect(label(peers[0])).toBe("[S] Sam")
  expect(label(peers[0], "message")).toBe("[S] Sam")
})

test("your row keeps (you) and only your messages say You when names match", () => {
  const label = senderLabels(peers, peers[0].memberID)
  expect(label(peers[0])).toBe("[S] Sam (you)")
  expect(label(peers[0], "message")).toBe("[S] You")
  expect(label(peers[1])).toBe("[S] Sam (owl)")
})

test("a repeated palette entry uses join order and skips numbers already in a name", () => {
  const first = peers[0]
  const second = { ...first, memberID: "second" }
  const label = senderLabels([me, first, second], me.memberID)
  expect(label(first)).toBe("[S] Sam (turtle)")
  expect(label(second)).toBe("[S] Sam 2")
  const other = { ...peers[1], name: "Sam 2" }
  const crowded = senderLabels([me, first, second, other], me.memberID)
  expect(crowded(second)).toBe("[S] Sam 3")
  expect(crowded(other)).toBe("[S] Sam 2")
})

test("the roster and message headers use palette words only while names match", async () => {
  const chat = openChat()
  await using screen = await testRender(chat.render, dimensions)
  await screen.flush()
  const frame = screen.captureCharFrame()
  expect(frame).toContain("[A] Ada (you)")
  expect(frame).toContain("[A] You")
  for (const word of ["turtle", "owl"]) expect(frame.split(`[S] Sam (${word})`).length - 1).toBe(2)
  for (const member of [me, ...peers]) expect(frame).not.toContain(member.icon)
  chat.setMembers([me, peers[0]])
  await screen.flush()
  const after = screen.captureCharFrame()
  expect(after).not.toContain("[S] Sam (")
  expect(after.split("[S] Sam").length - 1).toBe(3)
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
  const chat = openChat(draft)
  {
    await using screen = await testRender(chat.render, dimensions)
    await screen.flush()
    chat.failNextSave()
    await screen.mockInput.typeText("o")
    await screen.flush()
    expect(chat.errors).toEqual(["Couldn't save your draft. It stays here until you close OpenCode."])
    expect(screen.captureCharFrame()).toContain("> o")
    expect(draft.text).toBe("")
    await screen.mockInput.typeText("k")
    await screen.flush()
    expect(draft.text).toBe("ok")
  }
  await using reopened = await testRender(chat.render, dimensions)
  await reopened.flush()
  expect(reopened.captureCharFrame()).toContain("> ok")
})

test("a failed save keeps the latest draft when the pane reopens", async () => {
  const draft = { text: "a" }
  const chat = openChat(draft)
  {
    await using screen = await testRender(chat.render, dimensions)
    await screen.flush()
    expect(screen.captureCharFrame()).toContain("> a")
    chat.failNextSave()
    await screen.mockInput.typeText("b")
    await screen.flush()
    expect(screen.captureCharFrame()).toContain("> ab")
    expect(draft.text).toBe("a")
  }
  await using reopened = await testRender(chat.render, dimensions)
  await reopened.flush()
  expect(reopened.captureCharFrame()).toContain("> ab")
})

test("a sent message does not reappear as a draft when the pane reopens", async () => {
  const draft = { text: "" }
  const chat = openChat(draft)
  {
    await using screen = await testRender(chat.render, dimensions)
    await screen.flush()
    await screen.mockInput.typeText("hello")
    await screen.flush()
    expect(draft.text).toBe("hello")
    screen.mockInput.pressEnter()
    await screen.flush()
    expect(draft.text).toBe("")
  }
  await using reopened = await testRender(chat.render, dimensions)
  await reopened.flush()
  expect(reopened.captureCharFrame()).toContain("> Message the room")
})

test("a send that finishes after another edit keeps the newer draft", async () => {
  const draft = { text: "a" }
  const sending = Promise.withResolvers<boolean>()
  const chat = openChat(draft, () => sending.promise)
  {
    await using screen = await testRender(chat.render, dimensions)
    await screen.flush()
    screen.mockInput.pressEnter()
    await screen.mockInput.typeText("b")
    sending.resolve(true)
    await screen.flush()
    expect(draft.text).toBe("ab")
  }
  await using reopened = await testRender(chat.render, dimensions)
  await reopened.flush()
  expect(reopened.captureCharFrame()).toContain("> ab")
})

test("changing tabs keeps a chat draft out of the summary and visible on return", async () => {
  const chat = openChat({ text: "Keep this in chat" })
  await using screen = await testRender(chat.render, dimensions)
  await screen.flush()
  expect(screen.captureCharFrame()).toMatch(/\[Chat\] +Summary +Plan +Diff/)
  for (const name of ["Plan", "Diff", "Summary"] as const) {
    chat.select(name)
    await screen.flush()
    const frame = screen.captureCharFrame()
    expect(frame).toContain(`[${name}]`)
    expect(frame).not.toContain("Keep this in chat")
    expect(frame).not.toContain("Hello")
  }
  expect(screen.captureCharFrame()).toContain("Summarize chat")
  chat.select("Chat")
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("> Keep this in chat")
})

test("the sidebar Room section and Room panel show a not-in-room notice while hosting away", async () => {
  const [away, setAway] = createSignal(false)
  const chat = openChat(undefined, undefined, undefined, away)
  await using panel = await testRender(chat.render, dimensions)
  await panel.flush()
  expect(panel.captureCharFrame()).not.toContain("You're not in this room yet")

  setAway(true)
  await panel.flush()
  expect(panel.captureCharFrame()).toContain("You're not in this room yet")

  const sessionID = crypto.randomUUID()
  const alerts: string[] = []
  const ctx = {
    themeMode: "dark",
    theme: {
      text: {
        base: "#ffffff",
        muted: "#aaaaaa",
        action: { primary: { base: "#ffffff" } },
      },
      background: { base: "#000000", raised: { high: "#333333" } },
      border: { base: "#444444" },
    },
    ui: {
      dialog: {
        async alert({ message }: { message: string }) {
          alerts.push(message)
        },
      },
      toast: { show() {} },
    },
  } as unknown as Plugin.Context

  await using sidebar = await testRender(
    () => Roster({ ctx, view: () => ({ status: "idle" }), sessionID, notInHostedRoom: away }),
    { width: 42, height: 10 },
  )
  await sidebar.flush()
  expect(sidebar.captureCharFrame()).toContain("Room")
  expect(sidebar.captureCharFrame()).toContain("You're not in this room yet")

  const { showRoom } = createRoster(
    ctx,
    () => ({ status: "joined", room: sessionID, me: me.memberID, members: [me], messages: [] }),
    () => undefined,
    away,
  )
  await showRoom("")
  expect(alerts[0]).toContain("You're not in this room yet")

  setAway(false)
  await sidebar.flush()
  await panel.flush()
  expect(sidebar.captureCharFrame()).not.toContain("You're not in this room yet")
  expect(panel.captureCharFrame()).not.toContain("You're not in this room yet")
})
