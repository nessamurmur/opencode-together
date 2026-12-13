import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { TextareaRenderable } from "@opentui/core"
import "@opentui/solid/preload"
import { PALETTE } from "../src/palette.ts"
import { join } from "../src/presence.ts"
import type { Summary as Snapshot, TextDiff } from "../src/rpc.ts"
import { SharedText, type TextUpdate } from "../src/shared-text.ts"
import type { Seat } from "../src/tui/seat.ts"
import { CODING, fakeClient, LOCATION } from "../tests/property/support/summary.ts"

const { testRender } = await import("@opentui/solid")
const { prepareStackTrace, stackTraceLimit } = Error
const { createSummary, Summary } = await import("../src/tui/summary.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

const ada = { ...PALETTE[0], memberID: "a", initial: "A", name: "Ada" }
const bo = { ...PALETTE[1], memberID: "b", initial: "B", name: "Bo" }

function room(competingSummary?: string) {
  const fake = fakeClient({ reply: "Keep drafts." })
  const errors: string[] = []
  const commands: string[] = []
  const ctx = {
    client: fake.client,
    options: {},
    data: { session: { get() {} } },
    keymap: { dispatch: (command: string) => commands.push(command) },
    ui: {
      panel: { current() {}, open() {} },
      toast: { show: ({ message }: { message: string }) => errors.push(message) },
      router: { current: () => ({ type: "session", sessionID: CODING }) },
      model: { current() {} },
    },
    theme: {
      text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } },
      background: { raised: { high: "#333333" } },
    },
  } as unknown as Plugin.Context
  const doc = new SharedText()
  const author = { ...join(new Map(), CODING, "Ada", 0), member: ada }
  let latest: Snapshot = { draftID: "one", editors: [ada], ...doc.view }
  let log: TextUpdate[] = []
  function store(diff: TextDiff, version = latest.version) {
    const next = doc.append(log, author, { version, diff })
    if (!next) throw new Error("Invalid range")
    log = next
    latest = { ...latest, ...doc.view }
  }
  const seat: Partial<Seat> = {
    open: async () => {
      const initial = latest
      latest = { ...latest, editors: [ada, bo] }
      return initial
    },
    snapshot: async () => ({ room: CODING, messages: [], members: [ada, bo], summary: latest }),
    update: async (_, { version, diff, expectedVersion }) => {
      if (competingSummary) {
        store({ start: 0, remove: 0, insert: competingSummary })
        competingSummary = undefined
      }
      if (expectedVersion !== undefined && expectedVersion !== latest.version) return latest
      if (!diff) throw new Error("Missing text diff")
      store(diff, version)
      return latest
    },
    send: async () => {
      latest = { ...latest, sentBy: ada, editors: [] }
      return latest
    },
  }
  const summary = createSummary({
    ctx,
    seat: () => seat as Seat,
    name: () => "Ada",
    location: async () => LOCATION,
    select() {},
    view: () => ({
      status: "joined",
      room: CODING,
      me: ada.memberID,
      members: [ada, bo],
      messages: [{ from: bo, text: "Keep drafts after reload", id: "m", at: 1 }],
    }),
  })
  let field: TextareaRenderable | undefined
  const render = () =>
    Summary({
      ctx,
      focused: true,
      writing: false,
      summarize: summary.sendSummary,
      get draft() {
        return summary.draft()
      },
      mount(editor) {
        field = editor
      },
    })
  return {
    render,
    summary,
    fake,
    commands,
    errors,
    field: () => field,
    read: () => latest.text,
    saved(text: string) {
      store({ start: 0, remove: 0, insert: text })
      return latest.version
    },
    remote(diff: TextDiff, version?: string) {
      store(diff, version)
      summary.receive({ room: CODING, summary: latest })
    },
  }
}

test("an editor joining during open appears before either member types", async () => {
  const r = room()
  await using screen = await testRender(r.render, { width: 45, height: 8 })
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("Editing · Ada, Bo")
  expect(screen.captureCharFrame()).toContain("Summarize chat")
  expect(r.fake.created).toHaveLength(0)
  screen.mockInput.pressKey("RETURN")
  await screen.flush()
  expect(r.read()).toBe("Keep drafts.")
  expect(r.commands).toEqual([])
  expect(r.errors).toEqual([])
})

test("/summary shares the generated draft and keeps the cursor inside a word across a remote prefix", async () => {
  const r = room()
  await r.summary.sendSummary()
  await using screen = await testRender(r.render, { width: 45, height: 18 })
  await screen.flush()
  expect(r.read()).toBe("Keep drafts.")
  expect(r.fake.removed).toHaveLength(1)
  const editor = r.field()
  if (!editor) throw new Error("Summary did not mount its textarea")
  editor.cursorOffset = 5
  r.remote({ start: 0, remove: 0, insert: "日🍏\n" })
  await screen.flush()
  await screen.mockInput.typeText("our ")
  await screen.flush()
  expect(r.read()).toBe("日🍏\nKeep our drafts.")
  screen.mockInput.pressKey("RETURN")
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("Sent by Ada")
  expect(r.field()).toBeUndefined()
  expect(r.fake.toCoding()).toEqual([])
  expect(r.errors).toEqual([])
})

test("a model reply cannot overwrite a shared draft saved while it was writing", async () => {
  const r = room()
  await r.summary.sendSummary("visit")
  await Bun.sleep(0)
  const writing = r.summary.sendSummary()
  r.saved("Bo's summary.")
  await writing
  await Bun.sleep(0)
  expect(r.fake.created).toHaveLength(1)
  expect(r.read()).toBe("Bo's summary.")
  expect(r.summary.draft()?.text).toBe("Bo's summary.")
  expect(r.errors).toEqual([])
})

test("a competing summary saved after the empty snapshot wins without combining replies", async () => {
  const r = room("Bo's summary.")
  await r.summary.sendSummary()
  await Bun.sleep(0)
  expect(r.read()).toBe("Bo's summary.")
  expect(r.summary.draft()?.text).toBe("Bo's summary.")
  expect(r.errors).toEqual([])
})

test("retyping a selection preserves the new copy when a teammate deletes the original", async () => {
  const r = room()
  const version = r.saved("cat cat!")
  await using screen = await testRender(r.render, { width: 45, height: 18 })
  await screen.flush()
  r.field()?.setSelection(0, 4)
  await screen.mockInput.pasteBracketedText("cat ")
  await screen.flush()
  r.remote({ start: 0, remove: 4, insert: "" }, version)
  await screen.flush()
  expect(r.read()).toBe("cat cat!")
  expect(r.field()?.plainText).toBe("cat cat!")
  expect(r.errors).toEqual([])
})

test("a burst of typing preserves the selection and the caret between emoji", async () => {
  const r = room()
  r.saved("x👩👧")
  await using screen = await testRender(r.render, { width: 45, height: 18 })
  await screen.flush()
  const editor = r.field()
  if (!editor) throw new Error("Summary did not mount its textarea")
  editor.setSelection(0, 1)
  screen.mockInput.pressKey("a")
  screen.mockInput.pressKey("b")
  screen.mockInput.pressBackspace()
  screen.mockInput.pressKey("c")
  await screen.flush()
  editor.cursorOffset = 4
  await screen.mockInput.pasteBracketedText("\u200d")
  await screen.flush()
  expect(r.read()).toBe("ac👩‍👧")
  expect(editor.plainText).toBe(r.read())
  expect(r.errors).toEqual([])
})
