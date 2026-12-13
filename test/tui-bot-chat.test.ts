import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import "@opentui/solid/preload"

const { testRender } = await import("@opentui/solid")
const { prepareStackTrace, stackTraceLimit } = Error
const { roomSeats } = await import("../src/tui/chat.tsx")
const { BotView } = await import("../src/tui/bot-view.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

test("Chat checks skill support, scrolls long skills, streams saved turns and refuses sends after deletion", async () => {
  let listen!: (event: unknown) => void
  const messages: unknown[] = [{ type: "user", id: "question", text: "Check this link" }]
  const synced: string[] = []
  const prompts: unknown[] = []
  let offline = true
  const keys = new Map<string, () => void>()
  let renderSkills!: () => JSX.Element
  let skillReply: { skills?: string } = {}
  const ctx = {
    ui: {
      router: { current: () => ({ type: "session", sessionID: "room" }) },
      dialog: {
        show: (render: typeof renderSkills) => {
          renderSkills = render
        },
      },
    },
    data: {
      listen(fn: typeof listen) {
        listen = fn
        return () => {}
      },
    },
    client: {
      model: { default: async () => ({ data: { id: "train" } }) },
      message: {
        async list({ sessionID }: { sessionID: string }) {
          synced.push(sessionID)
          return { data: messages, cursor: {} }
        },
      },
      rpc: () => ({
        listBots: ({ skillsFor }: { skillsFor: string }) => (skillsFor === "one" ? skillReply : {}),
        async promptBot(input: unknown) {
          if (offline) throw new Error("Offline")
          prompts.push(input)
        },
      }),
    },
    theme: { text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } } },
    keymap: {
      layer(factory: () => { commands: { bind: string; run: () => void }[] }) {
        for (const cmd of factory().commands) keys.set(cmd.bind, cmd.run)
      },
    },
  } as unknown as Plugin.Context
  const botGrant = { room: "room", memberID: "member", botKey: "grant" }
  const seat = {
    snapshot: async () => ({ lifetime: "one", order: 1, room: "room", members: [], messages: [], botGrant }),
  }
  roomSeats.set(ctx, () => seat)
  let deleted = false
  const bot = { id: "one", name: "Scout", job: "Check links" }
  await using screen = await testRender(
    () =>
      BotView({
        ctx,
        bot,
        openChat: async () => {
          if (deleted) throw new Error("Bot deleted.")
          return { id: "shared", location: { directory: "here" } }
        },
        back() {},
      }),
    {
      width: 64,
      height: 16,
    },
  )
  await screen.flush()
  expect(synced).toEqual(["shared"])
  for (const [reply, expected] of [
    [{ skills: "" }, "No skills yet."],
    [{}, "This server does not support bot skills."],
  ] as const) {
    skillReply = reply
    await keys.get("alt+s")?.()
    await using dialog = await testRender(renderSkills, { width: 64, height: 16 })
    await dialog.flush()
    expect(dialog.captureCharFrame()).toContain(expected)
  }
  skillReply = { skills: ["links · Review links", ...Array(30).fill("Check a link."), "Last instruction."].join("\n") }
  await keys.get("alt+s")?.()
  await using skills = await testRender(renderSkills, { width: 64, height: 16 })
  await skills.flush()
  expect(skills.captureCharFrame()).toContain("links · Review links")
  expect(skills.captureCharFrame()).not.toContain("Last instruction.")
  for (let page = 0; page < 6; page++) {
    keys.get("pagedown")?.()
    await skills.flush()
  }
  expect(skills.captureCharFrame()).toContain("Last instruction.")
  keys.get("pageup")?.()
  await skills.flush()
  expect(skills.captureCharFrame()).not.toContain("Last instruction.")
  expect(screen.captureCharFrame()).toContain("Check this link")
  messages.unshift({ type: "user", id: "second", text: "And this one?" })
  listen({ details: { type: "session.inbox.delivered", data: { sessionID: "shared" } } })
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("And this one?")
  messages.unshift({
    id: "tool",
    type: "assistant",
    time: { completed: 1 },
    content: [{ type: "tool", name: "routine_list", state: { status: "completed" } }],
  })
  listen({ details: { type: "session.step.ended", data: { sessionID: "shared" } } })
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("[routine_list]")
  const delta = (sessionID: string, delta: string) =>
    listen({ details: { type: "session.text.delta", data: { sessionID, assistantMessageID: "reply", delta } } })
  delta("other", "private")
  delta("shared", "Looks")
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("Looks")
  expect(screen.captureCharFrame()).not.toContain("private")
  delta("shared", " good")
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("Looks good")
  messages.unshift({
    id: "reply",
    type: "assistant",
    time: { completed: 1 },
    content: [
      { type: "reasoning", text: "private" },
      { type: "text", text: "Looks good." },
    ],
  })
  listen({ details: { type: "session.idle", data: { sessionID: "shared" } } })
  await screen.flush()
  const saved = screen.captureCharFrame()
  expect(saved.match(/Looks good/g)).toHaveLength(1)
  expect(saved).toMatch(
    /Check this link\s+Member {2}And this one\?\s+Scout {2}\[routine_list\]\s+Scout {2}Looks good\./,
  )
  expect(saved).not.toContain("private")
  await screen.mockInput.typeText("Any more?")
  keys.get("tab")?.()
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("No routines yet.")
  expect(screen.captureCharFrame()).not.toContain("Looks good")
  keys.get("alt+4")?.()
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("No reports yet.")
  const report = (title: string, status = "completed") => ({
    type: "tool",
    name: "report_post",
    state: { status, input: { title, body: "First line\nMore detail" } },
  })
  messages.unshift({
    type: "assistant",
    id: "reports",
    time: { completed: 1 },
    content: [report("Earlier"), report("Latest"), report("Failed", "error")],
  })
  listen({ details: { type: "session.step.ended", data: { sessionID: "shared" } } })
  await screen.flush()
  expect(screen.captureCharFrame()).toMatch(/Latest\s+First line\s+More detail\s+Earlier/)
  expect(screen.captureCharFrame()).not.toContain("Failed")
  keys.get("alt+1")?.()
  await screen.flush()
  screen.mockInput.pressEnter()
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("Offline")
  expect(screen.captureCharFrame()).toContain("Any more?")
  offline = false
  screen.mockInput.pressEnter()
  await screen.flush()
  expect(prompts).toEqual([{ sessionID: "shared", text: "Any more?", ...botGrant }])
  expect(screen.captureCharFrame()).not.toContain("Any more?")
  deleted = true
  await screen.mockInput.typeText("Still there?")
  screen.mockInput.pressEnter()
  await screen.flush()
  expect(prompts).toHaveLength(1)
  expect(screen.captureCharFrame()).toContain("Bot deleted.")
  expect(screen.captureCharFrame()).toContain("Still there?")
})
