import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { botHandlers } from "../src/bots/server.ts"
import { localBotStore } from "../src/bots/store.ts"
import { botSection, botTarget, sessionList } from "../src/desktop/bots.js"

class Element {
  children = []
  append(...children) {
    this.children.push(...children)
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
  get textContent() {
    return this.children.map((child) => child.textContent ?? child).join("")
  }
  set textContent(text) {
    this.replaceChildren(text)
  }
}

test("Desktop shows the store in order and opens and deletes the selected bot even with duplicate names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-bots-"))
  const store = localBotStore(dir)
  const previous = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  try {
    const answers = [" Finch ", " Review changes "]
    let opened
    let question
    const dialogs = {
      prompt: () => answers.shift(),
      alert: (details) => {
        opened = details
      },
      confirm: (options) => {
        question = options
        return true
      },
    }
    const { section, refresh } = botSection({ dialogs }, botHandlers(store), { directory: dir })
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
    const [view, remove] = list.children[index].children
    view.onclick()
    expect(opened).toEqual({ title: "Finch", description: "Check links" })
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
