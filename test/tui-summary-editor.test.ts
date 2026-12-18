import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { TextareaRenderable } from "@opentui/core"
import "@opentui/solid/preload"
import { PALETTE } from "../src/palette.ts"
import type { Summary as Snapshot } from "../src/rpc.ts"
import type { Seat } from "../src/tui/seat.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"
import { CODING, fakeClient, LOCATION } from "../tests/property/support/summary.ts"

const { testRender } = await import("@opentui/solid")
const { prepareStackTrace, stackTraceLimit } = Error
const { createSummary, Summary } = await import("../src/tui/summary.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

const ada = { ...PALETTE[0], memberID: "a", initial: "A", name: "Ada" }
const bo = { ...PALETTE[1], memberID: "b", initial: "B", name: "Bo" }

function room(competingSummary?: string, uncertain = false) {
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
  let latest: Snapshot = { draftID: "one", text: "", editors: [ada], version: "", update: "" }
  const seat: Partial<Seat> = {
    open: async () => {
      if (uncertain) return { ...latest, editors: [], logged: true as const, sendUncertain: true as const }
      const initial = latest
      latest = { ...latest, editors: [ada, bo] }
      return initial
    },
    snapshot: async () => ({
      lifetime: "one",
      order: 1,
      room: CODING,
      messages: [],
      members: [ada, bo],
      summary: latest,
    }),
    update: async (_, { diff, expectedVersion }) => {
      if (competingSummary) {
        latest = { ...latest, text: competingSummary, version: "bo" }
        competingSummary = undefined
      }
      if (expectedVersion !== undefined && expectedVersion !== latest.version) return latest
      if (!diff) throw new Error("Missing text diff")
      const { text } = latest
      const next = text.slice(0, diff.start) + diff.insert + text.slice(diff.start + diff.remove)
      latest = { ...latest, text: next }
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
    seat,
    summary,
    fake,
    commands,
    errors,
    field: () => field,
    read: () => latest.text,
    saved(text: string) {
      latest = { ...latest, text }
    },
    remote(text: string) {
      latest = { ...latest, text }
      summary.receive({ lifetime: "one", order: 1, room: CODING, summary: latest })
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
  r.remote("日🍏\nKeep drafts.")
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

test("an unconfirmed Send shows copyable text without an editor or a delivery claim", async () => {
  const r = room(undefined, true)
  r.saved("Retained summary")
  await using screen = await testRender(r.render, { width: 56, height: 12 })
  await screen.flush()
  const frame = screen.captureCharFrame()
  expect(frame).toContain("Earlier Send unconfirmed")
  expect(frame).toContain("Retained summary")
  expect(frame).not.toContain("Sent by")
  expect(r.field()).toBeUndefined()
  expect(r.errors).toEqual([])
})

test.each(["with", "without"])("a missed Send %s a receipt locks editing on resync after opt-in", async (receipt) => {
  const id = freshRoom()
  let enabled = false
  const prompt = async () => {
    if (receipt === "without") throw new Error("lost prompt reply")
  }
  const server = await startRoom(0, prompt, "home", undefined, { summaryLog: () => enabled })
  try {
    const reader = await server.join(id, "Ada")
    const sender = await server.join(id, "Bo")
    const { draftID, version } = (await server.call("open", reader)) as Snapshot
    const diff = { start: 0, remove: 0, insert: "Hello" }
    const initial = (await server.call("update", { ...sender, draftID, version, diff })) as Snapshot
    const r = room()
    Object.assign(r.seat, { open: async () => initial, snapshot: () => server.snapshot(id) })
    await using screen = await testRender(r.render, { width: 56, height: 12 })
    await screen.flush()
    expect(r.field()).toBeDefined()
    const send = server.call("send", { ...sender, draftID })
    if (receipt === "without") await expect(send).rejects.toThrow("lost prompt reply")
    else expect(await send).toMatchObject({ sentBy: { name: "Bo" } })
    enabled = true
    await server.reload()
    r.summary.resync()
    await screen.flush()
    const frame = screen.captureCharFrame()
    if (receipt === "without") {
      expect(frame).toContain("Earlier Send unconfirmed")
      expect(frame).not.toContain("Sent by")
      expect(r.summary.draft()?.retryOrRefresh).toBeUndefined()
    } else {
      expect(frame).toContain("Sent by Bo")
    }
    const status = receipt === "without" ? { sendUncertain: true } : { sentBy: { memberID: sender.memberID } }
    const summary = { draftID, text: "Hello", logged: true, ...status }
    expect((await server.snapshot(id)).summary).toMatchObject(summary)
    expect(await server.call("catchUp", { ...reader, draftID, version })).toMatchObject({ summary })
    expect(frame).toContain("Hello")
    expect(r.field()).toBeUndefined()
    expect(r.errors).toEqual([])
    await server.leave(reader)
    await server.leave(sender)
  } finally {
    await server.stop()
  }
})

test.each(["before", "during"])("typing %s resync stays copyable when the earlier Send is unconfirmed", async (at) => {
  const r = room()
  r.saved("Hello")
  await using screen = await testRender(r.render, { width: 56, height: 12 })
  await screen.flush()
  const snapshot = await r.seat.snapshot?.()
  if (!snapshot?.summary) throw new Error("Missing shared draft")
  const summary = { ...snapshot.summary, logged: true, sendUncertain: true } as const
  const reply = Promise.withResolvers<void>()
  let writes = 0
  Object.assign(r.seat, {
    snapshot: () => reply.promise.then(() => ({ ...snapshot, summary })),
    async update() {
      writes++
      throw { type: "draft_sent" }
    },
    async open() {
      return summary
    },
  })
  if (at === "during") r.summary.resync()
  await screen.mockInput.typeText("!")
  await screen.flush()
  reply.resolve()
  await screen.flush()
  if (at === "before") {
    expect(screen.captureCharFrame()).toContain("Earlier Send unconfirmed")
    r.summary.resync()
    await screen.flush()
  }
  expect(screen.captureCharFrame()).toContain("Earlier Send unconfirmed")
  expect(screen.captureCharFrame()).toContain("!Hello")
  expect(r.field()).toBeUndefined()
  expect(writes).toBe(at === "before" ? 1 : 0)
  expect(r.read()).toBe("Hello")
  expect(r.errors).toEqual([])
})

test("revisiting the Summary tab after a seat change keeps late typing on an unconfirmed Send", async () => {
  const id = freshRoom()
  let enabled = false
  const server = await startRoom(
    0,
    async () => {
      throw new Error("lost prompt reply")
    },
    "home",
    undefined,
    { summaryLog: () => enabled },
  )
  try {
    let reader = await server.join(id, "Ada")
    const sender = await server.join(id, "Bo")
    const { draftID, version } = (await server.call("open", reader)) as Snapshot
    await server.call("update", {
      ...sender,
      draftID,
      version,
      diff: { start: 0, remove: 0, insert: "Hello" },
    })

    const fake = fakeClient({ reply: "Keep drafts." })
    const errors: string[] = []
    const ctx = {
      client: fake.client,
      options: {},
      data: { session: { get() {} } },
      keymap: { dispatch() {} },
      ui: {
        panel: { current() {}, open() {} },
        toast: { show: ({ message }: { message: string }) => errors.push(message) },
        router: { current: () => ({ type: "session", sessionID: id }) },
        model: { current() {} },
      },
      theme: {
        text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } },
        background: { raised: { high: "#333333" } },
      },
    } as unknown as Plugin.Context

    const unwrap = async <T>(call: Promise<unknown>): Promise<T> => {
      const result = await call
      if (result && typeof result === "object" && "type" in result && !("draftID" in result) && !("room" in result)) {
        throw result
      }
      return result as T
    }
    const credentials = () => ({ room: id, memberID: reader.memberID, secret: reader.secret })
    const seat: Partial<Seat> = {
      get memberID() {
        return reader.memberID
      },
      open: () => unwrap<Snapshot>(server.call("open", credentials())),
      snapshot: () => server.snapshot(id),
      update: (targetID, change) =>
        unwrap<Snapshot>(server.call("update", { ...credentials(), draftID: targetID, ...change })),
      send: (targetID, expectedVersion) =>
        unwrap<Snapshot>(server.call("send", { ...credentials(), draftID: targetID, expectedVersion })),
    }
    let me = reader.memberID
    const summary = createSummary({
      ctx,
      seat: () => seat as Seat,
      name: () => "Ada",
      location: async () => LOCATION,
      select() {},
      view: () => ({
        status: "joined",
        room: id,
        me,
        members: [ada, bo],
        messages: [],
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
    {
      await using screen = await testRender(render, { width: 56, height: 12 })
      await summary.sendSummary("visit")
      await screen.flush()
      expect(errors).toEqual([])
      expect(summary.draft()?.text).toBe("Hello")
      expect(field).toBeDefined()

      await expect(server.call("send", { ...sender, draftID })).rejects.toThrow("lost prompt reply")
      enabled = true
      await server.reload()
      reader = await server.join(id, "Ada")
      expect(reader.memberID).not.toBe(me)
      me = reader.memberID

      await screen.mockInput.typeText("!")
      for (let i = 0; i < 50 && !summary.draft()?.sendUncertain; i++) await Bun.sleep(5)
      await screen.flush()
      expect(screen.captureCharFrame()).toContain("Earlier Send unconfirmed")
      expect(screen.captureCharFrame()).toContain("!Hello")
      expect(field).toBeUndefined()
    }

    await using revisit = await testRender(render, { width: 56, height: 12 })
    await summary.sendSummary("visit")
    await revisit.flush()
    expect(await server.call("snapshot", { room: id, protocol: "v2" })).toMatchObject({
      cursor: { draftID, sendStatus: "delivery_unknown" },
    })
    expect(revisit.captureCharFrame()).toContain("Earlier Send unconfirmed")
    expect(revisit.captureCharFrame()).toContain("!Hello")
    expect(summary.draft()?.text).toBe("!Hello")
    expect(summary.draft()?.sendUncertain).toBe(true)
    expect(field).toBeUndefined()
    expect(errors).toEqual([])
    await server.leave(reader)
    await server.leave(sender)
  } finally {
    await server.stop()
  }
})

test.each(["visit", "command"] as const)(
  "a terminal showing Sent by before opt-in transitions to Earlier Send unconfirmed on %s",
  async (trigger) => {
    const id = freshRoom()
    let enabled = false
    const server = await startRoom(
      0,
      async () => {
        throw new Error("lost prompt reply")
      },
      "home",
      undefined,
      { summaryLog: () => enabled },
    )
    try {
      const reader = await server.join(id, "Ada")
      const sender = await server.join(id, "Bo")
      const { draftID, version } = (await server.call("open", reader)) as Snapshot
      await server.call("update", {
        ...sender,
        draftID,
        version,
        diff: { start: 0, remove: 0, insert: "Hello" },
      })
      const fake = fakeClient({ reply: "Keep drafts." })
      const errors: string[] = []
      const ctx = {
        client: fake.client,
        options: {},
        data: { session: { get() {} } },
        keymap: { dispatch() {} },
        ui: {
          panel: { current() {}, open() {} },
          toast: { show: ({ message }: { message: string }) => errors.push(message) },
          router: { current: () => ({ type: "session", sessionID: id }) },
          model: { current() {} },
        },
        theme: {
          text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } },
          background: { raised: { high: "#333333" } },
        },
      } as unknown as Plugin.Context
      const unwrap = async <T>(call: Promise<unknown>): Promise<T> => {
        const result = await call
        if (result && typeof result === "object" && "type" in result && !("draftID" in result) && !("room" in result)) {
          throw result
        }
        return result as T
      }
      const credentials = { room: id, memberID: reader.memberID, secret: reader.secret }
      const seat: Partial<Seat> = {
        memberID: reader.memberID,
        open: () => unwrap<Snapshot>(server.call("open", credentials)),
        snapshot: () => server.snapshot(id),
        update: (targetID, change) =>
          unwrap<Snapshot>(server.call("update", { ...credentials, draftID: targetID, ...change })),
        send: (targetID, expectedVersion) =>
          unwrap<Snapshot>(server.call("send", { ...credentials, draftID: targetID, expectedVersion })),
      }
      const summary = createSummary({
        ctx,
        seat: () => seat as Seat,
        name: () => "Ada",
        location: async () => LOCATION,
        select() {},
        view: () => ({
          status: "joined",
          room: id,
          me: reader.memberID,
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
      await using screen = await testRender(render, { width: 58, height: 12 })
      await summary.sendSummary("visit")
      await screen.flush()
      await expect(server.call("send", { ...sender, draftID })).rejects.toThrow("lost prompt reply")
      summary.resync()
      for (let i = 0; i < 50 && !summary.draft()?.sentBy; i++) await Bun.sleep(5)
      await screen.flush()
      expect(screen.captureCharFrame()).toContain("Sent by Bo")
      expect(field).toBeUndefined()

      enabled = true
      await server.reload()
      await summary.sendSummary(trigger === "visit" ? "visit" : undefined)
      await screen.flush()
      const frame = screen.captureCharFrame()
      expect(frame).toContain("Earlier Send unconfirmed. Check the session. Read only.")
      expect(frame).not.toContain("Sent by Bo")
      expect(frame).toContain("Hello")
      expect(field).toBeUndefined()
      expect(fake.created).toHaveLength(0)
      expect(errors).toEqual([])
      await server.leave(reader)
      await server.leave(sender)
    } finally {
      await server.stop()
    }
  },
)

test("a failed redundant snapshot does not leave an open terminal editor stuck on Editing", async () => {
  const id = freshRoom()
  let enabled = false
  const server = await startRoom(
    0,
    async () => {
      throw new Error("lost prompt reply")
    },
    "home",
    undefined,
    { summaryLog: () => enabled },
  )
  try {
    let reader = await server.join(id, "Ada")
    const sender = await server.join(id, "Bo")
    const { draftID, version } = (await server.call("open", reader)) as Snapshot
    await server.call("update", {
      ...sender,
      draftID,
      version,
      diff: { start: 0, remove: 0, insert: "Hello" },
    })
    const fake = fakeClient({ reply: "Keep drafts." })
    const errors: string[] = []
    const ctx = {
      client: fake.client,
      options: {},
      data: { session: { get() {} } },
      keymap: { dispatch() {} },
      ui: {
        panel: { current() {}, open() {} },
        toast: { show: ({ message }: { message: string }) => errors.push(message) },
        router: { current: () => ({ type: "session", sessionID: id }) },
        model: { current() {} },
      },
      theme: {
        text: { base: "#ffffff", muted: "#aaaaaa", action: { primary: { base: "#ffffff" } } },
        background: { raised: { high: "#333333" } },
      },
    } as unknown as Plugin.Context
    const unwrap = async <T>(call: Promise<unknown>): Promise<T> => {
      const result = await call
      if (result && typeof result === "object" && "type" in result && !("draftID" in result) && !("room" in result)) {
        throw result
      }
      return result as T
    }
    const credentials = () => ({ room: id, memberID: reader.memberID, secret: reader.secret })
    let failSnapshot = false
    const seat: Partial<Seat> = {
      get memberID() {
        return reader.memberID
      },
      open: () => unwrap<Snapshot>(server.call("open", credentials())),
      snapshot: async () => {
        if (failSnapshot) throw new Error("snapshot failed")
        return server.snapshot(id)
      },
      update: (targetID, change) =>
        unwrap<Snapshot>(server.call("update", { ...credentials(), draftID: targetID, ...change })),
      send: (targetID, expectedVersion) =>
        unwrap<Snapshot>(server.call("send", { ...credentials(), draftID: targetID, expectedVersion })),
    }
    let me = reader.memberID
    const summary = createSummary({
      ctx,
      seat: () => seat as Seat,
      name: () => "Ada",
      location: async () => LOCATION,
      select() {},
      view: () => ({
        status: "joined",
        room: id,
        me,
        members: [ada, bo],
        messages: [],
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
    await using screen = await testRender(render, { width: 58, height: 12 })
    await summary.sendSummary("visit")
    await screen.flush()
    expect(screen.captureCharFrame()).toContain("Editing")
    expect(field).toBeDefined()

    await expect(server.call("send", { ...sender, draftID })).rejects.toThrow("lost prompt reply")
    enabled = true
    await server.reload()
    reader = await server.join(id, "Ada")
    me = reader.memberID
    failSnapshot = true

    await summary.sendSummary("visit")
    await screen.flush()
    const frame = screen.captureCharFrame()
    expect(frame).toContain("Earlier Send unconfirmed. Check the session. Read only.")
    expect(frame).toContain("Hello")
    expect(frame).not.toContain("Editing")
    expect(frame).not.toContain("Enter sends")
    expect(field).toBeUndefined()
    expect(errors).toEqual([])
    await server.leave(reader)
    await server.leave(sender)
  } finally {
    await server.stop()
  }
})
