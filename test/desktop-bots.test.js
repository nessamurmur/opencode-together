import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { memoryTools } from "../src/bots/rpc.ts"
import { botHandlers } from "../src/bots/server.ts"
import { localBotStore } from "../src/bots/store.ts"
import { botSection, botTarget, sessionList } from "../src/desktop/bots.js"
import { createView } from "../src/desktop/panel.js"
import { createRoom } from "../src/desktop/room.js"

class Element extends EventTarget {
  children = []
  value = ""
  style = { setProperty() {} }
  classList = { toggle() {}, remove() {} }
  setAttribute(key, value) {
    this[key] = value
  }
  append(...children) {
    this.children.push(...children)
  }
  prepend(...children) {
    this.children.unshift(...children)
  }
  replaceChildren(...children) {
    this.children = children
  }
  contains(target) {
    return this === target || this.children.some((child) => child.contains?.(target))
  }
  focus() {
    document.activeElement = this
  }
  showModal() {
    this.open = true
  }
  close() {
    this.open = false
    this.onclose()
  }
  remove() {
    document.body.children = document.body.children.filter((node) => node !== this)
  }
  get childElementCount() {
    return this.children.filter((child) => child instanceof Element).length
  }
  get textContent() {
    return this.children.map((child) => child.textContent ?? child).join("")
  }
  set textContent(text) {
    this.replaceChildren(text)
  }
}

test("Desktop distinguishes reports from same-name bots", () => {
  const { document, window, ResizeObserver } = globalThis
  globalThis.document = { createElement: () => new Element(), createDocumentFragment: () => new Element() }
  globalThis.window = new EventTarget()
  globalThis.ResizeObserver = class {
    observe() {}
  }
  try {
    const root = new Element()
    const messages = ["a", "b"].map((id) => ({
      id,
      at: 0,
      from: { name: "Scout", memberID: `ses_bot_${id.repeat(8)}-0000-4000-8000-${id.repeat(12)}`, colour: {} },
      reportTitle: "Departures",
      text: "On time",
    }))
    const room = { state: { status: "joined", members: [], messages }, subscribe() {} }
    createView({
      ctx: { sessions: { current() {} }, ui: { Icon: () => "" }, appearance: { mode: () => "dark" } },
      seat: { room, drafts: {} },
      root,
      panel: { placement: () => "mobile", visible: () => false },
      createEffect: (run) => run(),
      onCleanup() {},
    })
    expect(root.textContent.match(/Report by .*?Scout/g)).toEqual([
      "Report by #aaaaaaaa Scout",
      "Report by #bbbbbbbb Scout",
    ])
  } finally {
    Object.assign(globalThis, { document, window, ResizeObserver })
  }
})

test("Desktop checks skill support, shows store order and opens and deletes bots with duplicate names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-bots-"))
  const store = localBotStore(dir)
  const previous = globalThis.document
  globalThis.document = { body: new Element(), createElement: () => new Element() }
  try {
    const answers = [" Finch ", " Review changes "]
    let question, alert
    const dialogs = {
      prompt: () => answers.shift(),
      alert: (options) => {
        alert = options
      },
      confirm: (options) => {
        question = options
        return true
      },
    }
    const rpc = botHandlers(store)
    const listBots = rpc.listBots
    const sessions = { current: () => ({ server: {} }) }
    const { section, refresh } = botSection({ dialogs, sessions }, rpc, { directory: dir })
    const [header, , , list] = section.children
    const rows = () => list.children.map((item) => item.children[0].children.map((label) => label.textContent))
    const saved = async () => (await store.list()).map(({ name, job }) => [name, job])

    await refresh()
    expect(section.textContent).toContain("No bots yet. Press n to create one.")
    await header.children[1].onclick()
    expect(rows()).toEqual([["Finch", "Review changes"]])
    expect(rows()).toEqual(await saved())

    await store.create({ name: "Finch", job: "Check links" })
    await store.create({ name: "Wren", job: "Run tests" })
    await refresh()
    const before = await saved()
    expect(rows()).toEqual(before)
    const index = before.findIndex(([, job]) => job === "Check links")
    const [view, skills, remove] = list.children[index].children
    const selected = (await store.list())[index]
    await skills.onclick()
    expect(alert.description).toBe("This server does not support bot skills.")
    rpc.listBots = () => ({ skills: "" })
    await skills.onclick()
    expect(alert.description).toBe("No skills yet.")
    rpc.listBots = (query) =>
      query.skillsFor === selected.id
        ? { skills: "links · Review links" }
        : query.chatFor
          ? { bots: [selected] }
          : listBots(query)
    await skills.onclick()
    expect(alert).toEqual({ title: "Finch skills", description: "links · Review links" })
    view.onclick()
    const [opened] = document.body.children
    expect(opened.ariaLabel).toBe("Finch")
    expect(opened.textContent).toContain("Check links")
    await Bun.sleep(0)
    expect(opened.textContent).toContain("This server does not support bot chat.")
    opened.children[2].children[3].onclick()
    expect(opened.children[5].textContent).toContain("This server does not support bot chat.")
    opened.close()
    await remove.onclick()
    expect(question).toMatchObject({ title: "Delete Finch?", description: "Check links", confirm: "Delete" })
    expect(rows()).toEqual(before.filter((_, i) => i !== index))
    expect(rows()).toEqual(await saved())
  } finally {
    globalThis.document = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test("switching sidebar layouts keeps the session server and a draft never falls back to local bots", () => {
  const client = {}
  const location = { directory: "work" }
  let current = { server: { client }, location }
  const ctx = { sessions: { current: () => current }, servers: { get: () => ({ client: {} }) } }
  const tabs = { matches: (selector) => selector.includes('[data-slot="vertical-tabs"]') }
  const recent = { matches: (selector) => selector.includes('[data-slot="sidebar-recent"]') }
  const target = (node) => botTarget(ctx, sessionList(node))

  expect(target(tabs).client).toBe(client)
  expect(target(recent).list).toBe(recent)
  expect(target(recent).client).toBe(client)
  expect(target(recent).location).toBe(location)
  current = undefined
  expect(target(recent)).toBeUndefined()
  expect(target(tabs)).toBeUndefined()
})

test("Desktop restores shared chat and removes a deleted bot on return", async () => {
  const previous = globalThis.document
  globalThis.document = { body: new Element(), createElement: () => new Element() }
  const botGrant = { room: "room", memberID: "member", botKey: "grant" }
  const room = createRoom({
    room: "room",
    location: {},
    rpc: {
      events: { on: () => () => {} },
      join: async () => ({ memberID: "member", secret: "seat", members: [], messages: [] }),
      snapshot: async (credentials) => {
        expect(credentials).toEqual({ room: "room", memberID: "member", secret: "seat" })
        return { botGrant }
      },
      leave: async () => {},
    },
  })
  room.start()
  try {
    const bot = { id: "one", name: "Scout", job: "Check links" }
    const location = { directory: "work" }
    const chat = {
      id: "shared",
      agent: "scout",
      metadata: { botID: bot.id },
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        ...memoryTools
          .filter((name) => name !== "skill_write" && name !== "report_post")
          .map((action) => ({ action, resource: "*", effect: "allow" })),
      ],
    }
    const prompts = []
    const archived = []
    let bots = [bot]
    let listener
    const messages = []
    const rpc = {
      listBots: ({ chatFor }) => ({ bots, chat: chatFor === bot.id ? chat : undefined }),
    }
    const server = {
      data: {
        listen(fn) {
          listener = fn
          return () => {
            listener = undefined
          }
        },
      },
      client: {
        session: {
          create: (input) => ({ ...input, time: { archived: archived.length }, model: "train" }),
          update: (input) => archived.push(input),
        },
        rpc: () => ({ promptBot: (input) => prompts.push(input) }),
        agent: { list: () => ({ data: [{ id: "scout", system: bot.job }] }) },
        message: {
          list: ({ sessionID, cursor = 0 }) => ({
            data: sessionID === chat.id ? messages.slice(cursor, cursor + 1) : [],
            cursor: { next: cursor + 1 < messages.length ? cursor + 1 : undefined },
          }),
        },
      },
    }
    const { section, refresh } = botSection({ sessions: { current: () => ({ server, id: "room" }) } }, rpc, location)
    await refresh()
    const open = async () => {
      section.children[3].children[0].children[0].onclick()
      await Bun.sleep(0)
      return document.body.children[0]
    }
    const dialog = await open()
    expect(archived).toEqual([{ sessionID: "shared", archived: true }])
    const field = document.activeElement
    expect(field.placeholder).toBe("Message Scout · Enter sends")
    expect(dialog.textContent).toContain("No messages yet.")
    const press = async (key) => {
      document.body.children[0].onkeydown({
        key,
        target: document.activeElement,
        preventDefault() {},
        stopPropagation() {},
      })
      await Bun.sleep(0)
    }
    field.value = " Check this link "
    await press("Tab")
    expect(dialog.textContent).toContain("No routines yet.")
    await press("Tab")
    await press("Tab")
    expect(dialog.children[5].hidden).toBe(false)
    expect(dialog.children[5].textContent).toBe("No reports yet.")
    await press("Tab")
    expect(document.activeElement).toBe(field)
    await press("Enter")
    expect(prompts).toEqual([{ sessionID: "shared", text: "Check this link", ...botGrant }])
    expect(field.value).toBe("")
    chat.permissions.push({ action: "skill_write", resource: "*", effect: "allow" })
    chat.permissions.push({ action: "report_post", resource: "*", effect: "allow" })
    const event = (type, delta, sessionID = "shared") =>
      listener({ details: { type, data: { sessionID, assistantMessageID: "reply", delta } } })
    messages.unshift({ type: "user", id: "first", text: "Check this link" })
    event("session.inbox.delivered")
    await Bun.sleep(0)
    event("session.text.delta", "private", "another")
    event("session.text.delta", "Looks")
    event("session.text.delta", " good")
    expect(dialog.textContent).toContain("Member  Check this linkScout  Looks good")
    expect(dialog.textContent).not.toContain("No messages yet.")
    messages.unshift({
      type: "assistant",
      id: "reply",
      time: { completed: 1 },
      content: [
        { type: "reasoning", text: "private" },
        { type: "tool", name: "memory_read", state: { status: "completed" } },
        { type: "text", text: "Looks good." },
      ],
    })
    event("session.step.ended")
    await Bun.sleep(0)
    expect(dialog.textContent).toContain("[memory_read]")
    event("session.idle")
    await Bun.sleep(0)
    expect(dialog.textContent.match(/Looks good/g)).toHaveLength(1)
    expect(dialog.textContent).not.toContain("private")
    messages.unshift({ type: "user", id: "second", text: "What about this one?" })
    event("server.connected")
    await Bun.sleep(0)
    expect(dialog.textContent).toContain("Looks good.Member  What about this one?")
    const report = (title, status = "completed") => ({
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
    event("session.step.ended")
    await Bun.sleep(0)
    const expected = "Latest\nFirst line\nMore detailEarlier\nFirst line\nMore detail"
    expect(dialog.children[5].textContent).toBe(expected)
    await press("Escape")
    expect(listener).toBeUndefined()
    const reopened = await open()
    expect(reopened.children[5].textContent).toBe(expected)
    expect(reopened.textContent).toMatch(/Member {2}Check this linkScout {2}\[memory_read\]\s+Looks good\./)
    const draft = document.activeElement
    draft.value = "Still there?"
    chat.permissions.push({ action: "read", resource: "*", effect: "allow" })
    await press("Enter")
    expect(reopened.textContent).toContain("permissions")
    bots = []
    await press("Enter")
    expect(reopened.textContent).toContain("Bot deleted.")
    expect(draft.value).toBe("Still there?")
    expect(prompts).toHaveLength(1)
    section.isConnected = true
    await refresh()
    expect(section.textContent).toContain("Scout")
    await press("Escape")
    expect(section.textContent).toContain("No bots yet.")
    expect(listener).toBeUndefined()
  } finally {
    await room.stop()
    globalThis.document = previous
  }
})
