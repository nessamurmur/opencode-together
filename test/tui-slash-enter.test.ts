import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, TextareaRenderable } from "@opentui/core"
import "@opentui/solid/preload"
import { type PromptTraits, type SlashCommand, slashArgumentCommands, slashEnter } from "../src/tui/slash-enter.ts"

const { testRender, useRenderer } = await import("@opentui/solid")
// Babel installs its own stack formatter when compiling JSX. Restore Bun's for Hegel's call-site lookup.
const { prepareStackTrace, stackTraceLimit } = Error
const { registerSlashEnter } = await import("../src/tui/prompt.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

const ROOM_COMMANDS: readonly SlashCommand[] = [
  { id: "together.room", name: "room" },
  { id: "together.chat", name: "chat" },
  { id: "together.invite", name: "invite" },
  { id: "together.join", name: "join" },
]

const openAutocomplete: PromptTraits = {
  role: "prompt",
  capture: ["escape", "navigate", "submit", "tab"],
}

const closedAutocomplete: PromptTraits = {
  role: "prompt",
  capture: ["tab"],
}

test("slashArgumentCommands collects only named commands with slash arguments", () => {
  expect(
    slashArgumentCommands([
      { id: "together.room", slash: { name: "room", arguments: true } },
      { id: "together.chat", slash: { name: "chat", aliases: ["c"], arguments: true } },
      { id: "together.message" },
      { id: "together.invite", slash: { name: "invite", arguments: true } },
      { id: "together.join", slash: { name: "join", arguments: true } },
      { id: "together.summary", slash: { name: "summary" } },
      { id: "together.host", slash: { name: "host" } },
      { slash: { name: "anonymous", arguments: true } },
    ]),
  ).toEqual([
    { id: "together.room", name: "room" },
    { id: "together.chat", name: "chat" },
    { id: "together.chat", name: "c" },
    { id: "together.invite", name: "invite" },
    { id: "together.join", name: "join" },
  ])
})

test.each([
  ["/chat", { id: "together.chat", input: "" }],
  ["/invite", { id: "together.invite", input: "" }],
  ["/room", { id: "together.room", input: "" }],
  ["/join", { id: "together.join", input: "" }],
  ["/chat ", { id: "together.chat", input: "" }],
  ["/chat   ", { id: "together.chat", input: "" }],
  ["/chat hello room", { id: "together.chat", input: "hello room" }],
  ["/chat line one\nline two", { id: "together.chat", input: "line one\nline two" }],
  ["/chat\nhello", { id: "together.chat", input: "hello" }],
  ["/room name Alice", { id: "together.room", input: "name Alice" }],
  ["/invite --insecure", { id: "together.invite", input: "--insecure" }],
  ["/join https://example.com/#room", { id: "together.join", input: "https://example.com/#room" }],
  ["/chat ops@example.com", { id: "together.chat", input: "ops@example.com" }],
] as const)("runs exact room slash command %j when autocomplete is open", (text, expected) => {
  expect(slashEnter({ text, traits: openAutocomplete }, ROOM_COMMANDS)).toEqual(expected)
})

test.each([
  "/",
  "/c",
  "/ch",
  "/cha",
  "/in",
  "/inv",
  "/ro",
  "/roo",
  "/j",
  "/jo",
  "/joi",
  "/chat2",
  "/chat-extra",
  "/rooms",
  "/invites",
  "/joined",
  "/CHAT",
  " /chat",
  "chat",
  "/host",
  "/summary",
  "/bots",
  "/help",
  "/btw hi",
  "/cd /tmp",
  "/rename foo",
])("keeps normal completion for %j", (text) => {
  expect(slashEnter({ text, traits: openAutocomplete }, ROOM_COMMANDS)).toBeUndefined()
})

test("runs exact room slash commands even before autocomplete updates traits (burst typing or after Esc)", () => {
  for (const traits of [closedAutocomplete, { role: "prompt", capture: [] }, { role: "prompt" }]) {
    expect(slashEnter({ text: "/chat", traits }, ROOM_COMMANDS)).toEqual({ id: "together.chat", input: "" })
    expect(slashEnter({ text: "/chat hello", traits }, ROOM_COMMANDS)).toEqual({
      id: "together.chat",
      input: "hello",
    })
    expect(slashEnter({ text: "/chat @alice", traits }, ROOM_COMMANDS)).toEqual({
      id: "together.chat",
      input: "@alice",
    })
    expect(slashEnter({ text: "/ch", traits }, ROOM_COMMANDS)).toBeUndefined()
  }
})

test("leaves Enter to OpenCode for active @-mention autocomplete inside arguments", () => {
  expect(slashEnter({ text: "/chat @", traits: openAutocomplete }, ROOM_COMMANDS)).toBeUndefined()
  expect(slashEnter({ text: "/chat @src/tui", traits: openAutocomplete }, ROOM_COMMANDS)).toBeUndefined()
  expect(slashEnter({ text: "/chat check @al", traits: openAutocomplete }, ROOM_COMMANDS)).toBeUndefined()
  expect(slashEnter({ text: "/chat\n@foo", traits: openAutocomplete }, ROOM_COMMANDS)).toBeUndefined()
  expect(
    slashEnter({ text: "/chat hi @f bar", beforeCursor: "/chat hi @f", traits: openAutocomplete }, ROOM_COMMANDS),
  ).toBeUndefined()
  expect(
    slashEnter(
      { text: "/chat hi @alice there", beforeCursor: "/chat hi @alice there", traits: openAutocomplete },
      ROOM_COMMANDS,
    ),
  ).toEqual({ id: "together.chat", input: "hi @alice there" })
})

test("never intercepts shell mode or non-prompt fields", () => {
  expect(slashEnter({ text: "/chat", traits: { role: "prompt", status: "SHELL" } }, ROOM_COMMANDS)).toBeUndefined()
  expect(
    slashEnter({ text: "/chat", traits: { role: "prompt", status: "SHELL", capture: ["submit"] } }, ROOM_COMMANDS),
  ).toBeUndefined()
  expect(slashEnter({ text: "/chat", traits: {} }, ROOM_COMMANDS)).toBeUndefined()
  expect(
    slashEnter({ text: "/chat", traits: { status: "FILTER", capture: ["submit"] } }, ROOM_COMMANDS),
  ).toBeUndefined()
  expect(slashEnter({ text: "/chat" }, ROOM_COMMANDS)).toBeUndefined()
})

type KeymapLayer = ReturnType<Parameters<Plugin.Context["keymap"]["layer"]>[0]>

function openSlashLayer(commands: readonly SlashCommand[] = ROOM_COMMANDS) {
  const dispatched: [string, string | undefined][] = []
  const layers: (() => KeymapLayer)[] = []
  const fields: { prompt?: TextareaRenderable; chat?: TextareaRenderable } = {}
  const render = () => {
    const renderer = useRenderer()
    const ctx = {
      renderer,
      keymap: {
        layer: (factory: () => KeymapLayer) => layers.push(factory),
        dispatch: (id: string, input?: string) => dispatched.push([id, input]),
      },
    } as unknown as Plugin.Context
    registerSlashEnter(ctx, commands)
    const root = new BoxRenderable(renderer, { width: "100%", height: "100%" })
    fields.prompt = new TextareaRenderable(renderer, { height: 1 })
    fields.chat = new TextareaRenderable(renderer, { height: 1 })
    root.add(fields.prompt)
    root.add(fields.chat)
    return root
  }
  const enter = () => {
    const layer = layers.at(-1)?.()
    return { layer, run: layer?.commands?.find((command) => command.bind === "return")?.run }
  }
  return { render, dispatched, fields, enter }
}

function setTraits(field: TextareaRenderable | undefined, traits: PromptTraits) {
  if (field) Object.assign(field, { traits })
}

test("registerSlashEnter clears the prompt before dispatching exact room commands on Enter", async () => {
  const slash = openSlashLayer()
  await using screen = await testRender(slash.render, { width: 80, height: 6 })
  const prompt = slash.fields.prompt
  prompt?.focus()
  setTraits(prompt, openAutocomplete)

  const { layer, run } = slash.enter()
  expect(layer?.mode).toBe("global")

  for (const [typed, id] of [
    ["/chat", "together.chat"],
    ["/invite", "together.invite"],
    ["/room", "together.room"],
    ["/join", "together.join"],
  ] as const) {
    slash.dispatched.length = 0
    prompt?.setText(typed)
    await screen.flush()
    expect(run?.()).toBeUndefined()
    expect(slash.dispatched).toEqual([
      ["prompt.autocomplete.hide", undefined],
      ["prompt.clear", undefined],
      [id, ""],
    ])
  }
})

test("registerSlashEnter expands collapsed pastes and passes arguments to /chat", async () => {
  const slash = openSlashLayer()
  await using screen = await testRender(slash.render, { width: 80, height: 6 })
  const prompt = slash.fields.prompt
  prompt?.focus()
  setTraits(prompt, openAutocomplete)
  prompt?.setText("/chat [Pasted ~3 lines]")
  Object.assign(prompt ?? {}, {
    getClipboardText: (shown: string) => shown.replace("[Pasted ~3 lines]", "line 1\nline 2\nline 3"),
  })
  await screen.flush()

  expect(slash.enter().run?.()).toBeUndefined()
  expect(slash.dispatched).toEqual([
    ["prompt.autocomplete.hide", undefined],
    ["prompt.clear", undefined],
    ["together.chat", "line 1\nline 2\nline 3"],
  ])
})

test("registerSlashEnter falls through for partial prefixes, @-mentions, shell mode, and non-prompts", async () => {
  const slash = openSlashLayer()
  await using screen = await testRender(slash.render, { width: 80, height: 6 })
  const prompt = slash.fields.prompt
  prompt?.focus()

  setTraits(prompt, openAutocomplete)
  prompt?.setText("/ch")
  await screen.flush()
  expect(slash.enter().run?.()).toBe(false)

  prompt?.setText("/chat hi @f bar")
  if (prompt) prompt.cursorOffset = "/chat hi @f".length
  await screen.flush()
  expect(slash.enter().run?.()).toBe(false)

  setTraits(prompt, closedAutocomplete)
  prompt?.setText("/ch")
  await screen.flush()
  expect(slash.enter().run?.()).toBe(false)

  setTraits(prompt, { role: "prompt", status: "SHELL" })
  prompt?.setText("/chat")
  await screen.flush()
  expect(slash.enter().run?.()).toBe(false)

  slash.fields.chat?.focus()
  slash.fields.chat?.setText("/chat")
  await screen.flush()
  expect(slash.enter().run?.()).toBe(false)

  expect(slash.dispatched).toEqual([])
})

test("registerSlashEnter leaves Enter to OpenCode for a mention typed after an emoji", async () => {
  const slash = openSlashLayer()
  await using screen = await testRender(slash.render, { width: 80, height: 6 })
  const prompt = slash.fields.prompt
  prompt?.focus()
  setTraits(prompt, openAutocomplete)
  prompt?.setText("/chat 👨‍👩‍👧‍👦 @REA")
  await screen.flush()
  if (prompt) prompt.cursorOffset = prompt.plainText.length + 10
  await screen.flush()
  expect(slash.enter().run?.()).toBe(false)
  expect(slash.dispatched).toEqual([])
})
