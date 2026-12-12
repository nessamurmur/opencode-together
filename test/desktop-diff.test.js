import { expect, test } from "bun:test"
import { diffPage } from "../src/desktop/diff.js"
import { tabStrip } from "../src/desktop/tabs.js"

class Element extends EventTarget {
  style = {}
  children = []
  append(...children) {
    this.children.push(...children)
  }
  setAttribute(key, value) {
    this[key] = value
  }
  focus() {
    document.activeElement = this
  }
  scrollIntoView() {}
}

test("Desktop keeps Left and Right on the tab strip until Enter opens a file", async () => {
  const previous = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  const client = {
    event: { subscribe: () => [] },
    message: { list: async () => ({ data: [{ type: "user", id: "one" }], cursor: {} }) },
    session: { diff: async () => [{ file: "cover.bin", patch: "", additions: 0, deletions: 0 }] },
  }
  const press = (key) => {
    const target = document.activeElement
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key })
    target.onkeydown(event)
    target.dispatchEvent(event)
  }
  let cleanup
  try {
    const page = diffPage({ id: "session", server: { client } }, (stop) => {
      cleanup = stop
    })
    const { tabs, select } = tabStrip({ Plan: new Element(), Diff: page, Summary: new Element() }, () => {})
    select(0)
    press("ArrowRight")
    expect(document.activeElement).toBe(tabs.children[1])
    press("ArrowLeft")
    expect(document.activeElement).toBe(tabs.children[0])
    press("ArrowRight")
    await Bun.sleep(0)
    press("Enter")
    expect(document.activeElement).toBe(page)
    expect(page.children.at(-1).children).toContain("binary file")
    press("ArrowLeft")
    expect(page.children.at(-1).children).toContain("+0 -0  cover.bin")
  } finally {
    cleanup?.()
    globalThis.document = previous
  }
})
