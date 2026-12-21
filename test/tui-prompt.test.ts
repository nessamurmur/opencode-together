import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, type KeyEvent, TextareaRenderable } from "@opentui/core"
import "@opentui/solid/preload"
import { PALETTE } from "../src/palette.ts"
import type { Member } from "../src/rpc.ts"
import { addressee, focusOf, labels } from "../src/tui/aim.ts"
import type { View } from "../src/tui/view.ts"

const { insert, testRender, useRenderer } = await import("@opentui/solid")
const { createSignal } = await import("solid-js")
// Babel installs its own stack formatter when compiling JSX. Restore Bun's for Hegel's call-site lookup.
const { prepareStackTrace, stackTraceLimit } = Error
const { registerPrompt, registerSlashEnter } = await import("../src/tui/prompt.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

const person = (name: string, i: number): Member => ({ ...PALETTE[i], name, initial: name[0], memberID: String(i) })
const ana = person("Ana", 0)
const devon = person("Devon", 1)
const will = person("Will", 2)
const room = [ana, devon, will]

test("a prompt that opens with a roommate's name is for them", () => {
  expect(addressee("Devon, you're back", room, ana.memberID)).toBe("Devon")
  expect(addressee("  Devon: next we write the shared summary", room, ana.memberID)).toBe("Devon")
  expect(addressee("Devon you're back", room, ana.memberID)).toBe("Devon")
  expect(addressee("Devon", room, ana.memberID)).toBe("Devon")
  expect(addressee("devon, are you there?", room, ana.memberID)).toBe("Devon")
  expect(addressee("will, can you look?", room, ana.memberID)).toBe("Will")
})

test("a prompt that only looks like a name is for the agent", () => {
  expect(addressee("Next we write the shared summary", room, ana.memberID)).toBeUndefined()
  expect(addressee("will this build?", room, ana.memberID)).toBeUndefined()
  expect(addressee("devon you're back", room, ana.memberID)).toBeUndefined()
  expect(addressee("Devonshire cream", room, ana.memberID)).toBeUndefined()
  expect(addressee("Ana, fix the tests", room, ana.memberID)).toBeUndefined()
  expect(addressee("/chat Devon, hi", room, ana.memberID)).toBeUndefined()
  expect(addressee("", room, ana.memberID)).toBeUndefined()
})

test("the longest roommate name wins", () => {
  const sams = [ana, person("Sam", 3), person("Sam Lee", 4)]
  expect(addressee("Sam Lee, ready?", sams, ana.memberID)).toBe("Sam Lee")
  expect(addressee("Sam, ready?", sams, ana.memberID)).toBe("Sam")
})

test("only the focused input says where Enter goes", () => {
  expect(labels("agent")).toEqual({
    agent: "Message the agent · Enter sends to the agent, not the room",
    room: "Ctrl+Alt+M to write here",
  })
  expect(labels("room")).toEqual({
    agent: "Message the agent",
    room: "Enter sends to the room · Shift+Enter new line · Esc to prompt",
  })
  expect(labels("elsewhere")).toEqual({ agent: "Message the agent", room: "Ctrl+Alt+M to write here" })
})

test("focus in the session pane is the agent prompt, in the side panel the room", () => {
  const node = (id: string, parent: unknown = null) => ({ id, parent })
  expect(focusOf(node("input", node("prompt", node("session-pane", node("root")))))).toBe("agent")
  expect(focusOf(node("input", node("chat", node("session-panel", node("root")))))).toBe("room")
  expect(focusOf(node("input", node("dialog", node("root"))))).toBe("elsewhere")
  expect(focusOf(null)).toBe("elsewhere")
})

type Layer = {
  enabled?: boolean
  target?: () => unknown
  commands?: { bind?: string; run: (input?: string, event?: KeyEvent) => unknown }[]
}

function openPrompt(choice: string | undefined, send: (text: string) => Promise<boolean> = async () => true) {
  const sessionID = crypto.randomUUID()
  const [view, setView] = createSignal<View>({ status: "connecting", room: sessionID })
  const sent: string[] = []
  const dispatched: string[] = []
  const asked: string[] = []
  const offered: string[][] = []
  const layers: (() => Layer)[] = []
  const fields: { prompt?: TextareaRenderable; chat?: TextareaRenderable } = {}
  const render = () => {
    const renderer = useRenderer()
    let claim: { render: (input: { sessionID: string }) => unknown } | undefined
    const ctx = {
      renderer,
      themeMode: "dark",
      theme: { text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } } },
      keymap: {
        layer: (factory: () => Layer) => layers.push(factory),
        dispatch: (id: string) => dispatched.push(id),
      },
      ui: {
        slot: (next: typeof claim) => {
          claim = next
        },
        dialog: {
          select: async ({ title, options }: { title: string; options: { title: string }[] }) => {
            asked.push(title)
            offered.push(options.map((option) => option.title))
            return choice
          },
        },
      },
    } as unknown as Plugin.Context
    registerPrompt(ctx, view, (text) => {
      sent.push(text)
      return send(text)
    })
    const split = new BoxRenderable(renderer, { flexDirection: "row", width: "100%", height: "100%" })
    const pane = new BoxRenderable(renderer, { id: "session-pane", flexGrow: 1 })
    const top = new BoxRenderable(renderer, {})
    insert(top, claim?.render({ sessionID }))
    pane.add(top)
    fields.prompt = new TextareaRenderable(renderer, { height: 1 })
    pane.add(fields.prompt)
    const panel = new BoxRenderable(renderer, { id: "session-panel", width: 30 })
    fields.chat = new TextareaRenderable(renderer, { height: 1 })
    panel.add(fields.chat)
    split.add(pane)
    split.add(panel)
    return split
  }
  const layer = () => {
    const made = layers.at(-1)?.()
    return { ...made, enter: made?.commands?.find((command) => command.bind === "return") }
  }
  return { render, setView, sessionID, sent, dispatched, asked, offered, fields, layer }
}

const joined = (sessionID: string): View => ({
  status: "joined",
  room: sessionID,
  me: ana.memberID,
  members: room,
  messages: [],
})

test("the agent prompt is labelled only in a room, and names Enter only while it has focus", async () => {
  const prompt = openPrompt(undefined)
  await using screen = await testRender(prompt.render, { width: 120, height: 8 })
  prompt.fields.prompt?.focus()
  prompt.setView({ status: "idle" })
  await screen.flush()
  expect(screen.captureCharFrame()).not.toContain("Message the agent")

  prompt.setView(joined(prompt.sessionID))
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("Message the agent · Enter sends to the agent, not the room")

  prompt.fields.chat?.focus()
  // The guard reads focus after a frame is drawn, and the label it changes shows in the next one.
  await screen.flush()
  await screen.flush()
  const frame = screen.captureCharFrame()
  expect(frame).toContain("Message the agent")
  expect(frame).not.toContain("Enter sends to the agent")
})

for (const [choice, sent, dispatched] of [
  ["room", ["Devon, you're back"], ["prompt.clear"]],
  ["agent", [], ["prompt.submit"]],
  [undefined, [], []],
] as const) {
  test(`Enter on a prompt for a roommate asks first, then ${choice ?? "keeps editing"}`, async () => {
    const prompt = openPrompt(choice)
    await using screen = await testRender(prompt.render, { width: 120, height: 8 })
    prompt.setView(joined(prompt.sessionID))
    prompt.fields.prompt?.focus()
    prompt.fields.prompt?.setText("Fix the tests")
    await screen.flush()
    const guard = prompt.layer()
    expect(guard.enabled).toBe(true)
    expect(guard.target?.()).toBe(prompt.fields.prompt)
    expect(guard.enter?.run()).toBe(false)

    prompt.fields.prompt?.setText("  Devon, you're back  ")
    await screen.flush()
    expect(screen.captureCharFrame()).toContain("This starts with Devon's name, but Enter sends it to the agent.")
    expect(guard.enter?.run()).toBeUndefined()
    await screen.flush()
    await screen.flush()
    expect(prompt.asked).toEqual(["This goes to the agent, not Devon"])
    expect(prompt.offered).toEqual([["Send to the room instead", "Send to the agent anyway", "Keep editing"]])
    expect(prompt.sent).toEqual([...sent])
    expect(prompt.dispatched).toEqual([...dispatched])
    // Once you choose the agent for this text, Enter stops asking.
    expect(prompt.layer().enter?.run()).toBe(choice === "agent" ? false : undefined)
  })
}

test("Enter right after the name is typed still asks, before any frame shows it", async () => {
  const prompt = openPrompt(undefined)
  await using screen = await testRender(prompt.render, { width: 120, height: 8 })
  prompt.setView(joined(prompt.sessionID))
  prompt.fields.prompt?.focus()
  await screen.flush()
  prompt.fields.prompt?.setText("Devon, you're back")
  expect(prompt.layer().enter?.run()).toBeUndefined()
  await screen.flush()
  expect(prompt.asked).toEqual(["This goes to the agent, not Devon"])
})

test("a room send that lands after you edit the prompt leaves your edit", async () => {
  const delivered = Promise.withResolvers<boolean>()
  const prompt = openPrompt("room", () => delivered.promise)
  await using screen = await testRender(prompt.render, { width: 120, height: 8 })
  prompt.setView(joined(prompt.sessionID))
  prompt.fields.prompt?.focus()
  prompt.fields.prompt?.setText("Devon, you're back")
  await screen.flush()
  prompt.layer().enter?.run()
  await screen.flush()
  await screen.flush()
  expect(prompt.sent).toEqual(["Devon, you're back"])
  prompt.fields.prompt?.setText("Fix the tests")
  delivered.resolve(true)
  await screen.flush()
  expect(prompt.dispatched).toEqual([])
})

test("a collapsed paste the host cannot expand is not offered to the room", async () => {
  const prompt = openPrompt(undefined)
  await using screen = await testRender(prompt.render, { width: 120, height: 8 })
  prompt.setView(joined(prompt.sessionID))
  const field = prompt.fields.prompt
  field?.focus()
  field?.setText("Devon, see [Pasted ~3 lines]")
  field?.extmarks.create({ start: 11, end: 28, virtual: true, data: { pasted: "1. plan\n2. more\n3. done" } })
  await screen.flush()
  prompt.layer().enter?.run()
  await screen.flush()
  expect(prompt.offered).toEqual([["Send to the agent anyway", "Keep editing"]])
})

// OpenCode keeps a long paste as a marked label in the prompt and expands it again in getClipboardText.
const PASTE = "[Pasted ~3 lines]"
function paste(field: TextareaRenderable | undefined, before: string, text: string, data: object = { pasted: text }) {
  field?.setText(before + PASTE)
  field?.extmarks.create({ start: before.length, end: before.length + PASTE.length, virtual: true, data })
  Object.assign(field ?? {}, { getClipboardText: (shown: string) => shown.replace(PASTE, text) })
}

for (const [how, before, pasted] of [
  ["a paste that opens with the name", "", "Devon, here's the plan\n1. split the tests\n2. fix the flaky one"],
  ["a name typed before a paste", "Devon, ", "1. rebase on main\n2. rerun the property tests\n3. push"],
] as const) {
  test(`${how} asks first, and the room gets the whole paste`, async () => {
    const prompt = openPrompt("room")
    await using screen = await testRender(prompt.render, { width: 120, height: 8 })
    prompt.setView(joined(prompt.sessionID))
    prompt.fields.prompt?.focus()
    paste(prompt.fields.prompt, before, pasted)
    await screen.flush()
    expect(screen.captureCharFrame()).toContain("This starts with Devon's name")
    prompt.layer().enter?.run()
    await screen.flush()
    await screen.flush()
    expect(prompt.offered).toEqual([["Send to the room instead", "Send to the agent anyway", "Keep editing"]])
    expect(prompt.sent).toEqual([before + pasted])
    expect(prompt.dispatched).toEqual(["prompt.clear"])
  })
}

test("a prompt with a file or image is not offered to the room, even where pastes expand", async () => {
  const prompt = openPrompt(undefined)
  await using screen = await testRender(prompt.render, { width: 120, height: 8 })
  prompt.setView(joined(prompt.sessionID))
  prompt.fields.prompt?.focus()
  paste(prompt.fields.prompt, "Devon, see ", "[Image 1]", { file: { filename: "screenshot.png" } })
  await screen.flush()
  prompt.layer().enter?.run()
  await screen.flush()
  expect(prompt.offered).toEqual([["Send to the agent anyway", "Keep editing"]])
})

test("a room send that lands after focus leaves the prompt does not clear it", async () => {
  const delivered = Promise.withResolvers<boolean>()
  const prompt = openPrompt("room", () => delivered.promise)
  await using screen = await testRender(prompt.render, { width: 120, height: 8 })
  prompt.setView(joined(prompt.sessionID))
  prompt.fields.prompt?.focus()
  prompt.fields.prompt?.setText("Devon, you're back")
  await screen.flush()
  prompt.layer().enter?.run()
  await screen.flush()
  await screen.flush()
  prompt.fields.chat?.focus()
  delivered.resolve(true)
  await screen.flush()
  expect(prompt.sent).toEqual(["Devon, you're back"])
  expect(prompt.dispatched).toEqual([])
})

test("slash Enter and the roommate guard cooperate on the same prompt", async () => {
  const sessionID = crypto.randomUUID()
  const [view, setView] = createSignal<View>(joined(sessionID))
  const dispatched: [string, string | undefined][] = []
  const asked: string[] = []
  const layers: (() => Layer & { mode?: string; priority?: number })[] = []
  let field: TextareaRenderable | undefined

  const render = () => {
    const renderer = useRenderer()
    let claim: { render: (input: { sessionID: string }) => unknown } | undefined
    const ctx = {
      renderer,
      themeMode: "dark",
      theme: { text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } } },
      keymap: {
        layer: (factory: () => Layer) => layers.push(factory),
        dispatch: (id: string, input?: string) => dispatched.push([id, input]),
      },
      ui: {
        slot: (next: typeof claim) => {
          claim = next
        },
        dialog: {
          select: async ({ title }: { title: string }) => {
            asked.push(title)
            return undefined
          },
        },
      },
    } as unknown as Plugin.Context
    registerPrompt(ctx, view, async () => true)
    registerSlashEnter(ctx, [{ id: "together.chat", name: "chat" }])
    const pane = new BoxRenderable(renderer, { id: "session-pane", width: "100%", height: "100%" })
    const top = new BoxRenderable(renderer, {})
    insert(top, claim?.render({ sessionID }))
    pane.add(top)
    field = new TextareaRenderable(renderer, { height: 1 })
    pane.add(field)
    return pane
  }

  await using screen = await testRender(render, { width: 120, height: 8 })
  setView(joined(sessionID))
  field?.focus()
  await screen.flush()

  const pressEnter = () => {
    const active = layers
      .map((factory) => factory())
      .filter((layer) => layer.enabled !== false)
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    for (const layer of active) {
      const enter = layer.commands?.find((command) => command.bind === "return")
      if (enter && enter.run() !== false) return
    }
  }

  Object.assign(field ?? {}, { traits: { role: "prompt", capture: ["submit"] } })
  field?.setText("/chat")
  await screen.flush()
  pressEnter()
  expect(dispatched).toEqual([
    ["prompt.autocomplete.hide", undefined],
    ["prompt.clear", undefined],
    ["together.chat", ""],
  ])
  expect(asked).toEqual([])

  dispatched.length = 0
  Object.assign(field ?? {}, { traits: { role: "prompt", capture: ["tab"] } })
  field?.setText("Devon, hi")
  await screen.flush()
  pressEnter()
  await screen.flush()
  expect(dispatched).toEqual([])
  expect(asked).toEqual(["This goes to the agent, not Devon"])
})
