import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { planPage } from "../src/desktop/plan.js"
import { tabStrip } from "../src/desktop/tabs.js"
import { latestTodos, watchPlan } from "../src/plan-todos.ts"

const write = (todos) => ({ type: "tool", name: "todowrite", state: { status: "completed", input: { todos } } })
const assistant = (...content) => ({ type: "assistant", content })
const before = [{ content: "Draft the notes", status: "in_progress" }]
const after = [
  { content: "Draft the notes", status: "completed" },
  { content: "Review <examples>", status: "in_progress" },
  { content: "Send to the team", status: "pending" },
  { content: "Print copies", status: "cancelled" },
]

test("Plan takes the last completed write in the newest matching message, including a cleared list", () => {
  const messages = [
    assistant({ type: "text", text: "Done" }, { ...write([]), name: "read" }),
    assistant(write(before), write(after), { ...write([]), state: { status: "error", input: { todos: [] } } }),
    assistant(write(before)),
  ]
  expect(latestTodos(messages)).toEqual(after)
  expect(latestTodos([assistant(write([])), ...messages])).toEqual([])
  expect(latestTodos([assistant(write([{ content: 17 }]))])).toBeUndefined()
})

function server(list) {
  const events = new EventEmitter()
  return {
    client: { message: { list } },
    data: {
      on(type, listener) {
        events.on(type, listener)
        return () => events.off(type, listener)
      },
    },
    events,
  }
}

class Element extends EventTarget {
  style = {}
  children = []
  append(...children) {
    this.children.push(...children)
  }
  replaceChildren(...children) {
    this.children = children
  }
  get textContent() {
    return this.children.map((child) => child.textContent ?? child).join("")
  }
  setAttribute() {}
  focus() {}
}

test("the open Plan tab follows only this session and reloads after a failed read", async () => {
  let data = []
  const source = server(async ({ sessionID }) => {
    if (sessionID !== "room" || !data) throw new Error("private server details")
    return { data, cursor: {} }
  })
  const update = (sessionID, todos) => {
    data.unshift(assistant(write(todos)))
    source.events.emit("session.tool.success", { data: { sessionID, metadata: { todos } } })
    return Bun.sleep(0)
  }
  const previous = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  let cleanup
  try {
    const plan = planPage({ id: "room", server: source }, (stop) => {
      cleanup = stop
    })
    const { tabs } = tabStrip(
      { Chat: new Element(), Summary: new Element(), Plan: plan.page, Diff: new Element() },
      () => plan.show(true),
    )
    const open = tabs.children[2].onclick
    open()
    await Bun.sleep(0)
    expect(plan.page.textContent).toBe("No plan to show")
    await update("room", before)
    expect(plan.page.textContent).toBe("In progress · Draft the notes")
    await update("elsewhere", [])
    expect(plan.page.textContent).toBe("In progress · Draft the notes")
    await update("room", after)
    expect(plan.page.children.map((row) => row.textContent)).toEqual([
      "Completed · Draft the notes",
      "In progress · Review <examples>",
      "Pending · Send to the team",
      "Cancelled · Print copies",
    ])
    await update("room", [])
    expect(plan.page.textContent).toBe("No plan to show")
    data = undefined
    source.events.emit("server.connected")
    await Bun.sleep(0)
    expect(plan.page.textContent).toBe("Could not load the plan. Reopen Plan to try again.")
    tabs.children[0].onclick()
    data = [assistant(write(before))]
    open()
    await Bun.sleep(0)
    expect(plan.page.textContent).toBe("In progress · Draft the notes")
  } finally {
    cleanup?.()
    globalThis.document = previous
  }
})

test("a slow earlier page cannot replace a newer plan", async () => {
  const slow = Promise.withResolvers()
  let newest = []
  const source = server(async ({ cursor, limit, order }) => {
    if (cursor && (cursor !== "older" || order)) throw new Error("Invalid cursor request")
    if (cursor) return slow.promise
    if (newest.length) return { data: newest, cursor: {} }
    return { data: Array(limit).fill(assistant()), cursor: { next: "older" } }
  })
  const seen = []
  const stop = watchPlan(source, "room", (plan) => seen.push(plan))
  try {
    await Bun.sleep(0)
    newest = [assistant(write(after))]
    source.events.emit("session.tool.success", { data: { sessionID: "room", metadata: { todos: after } } })
    await Bun.sleep(0)
    slow.resolve({ data: [assistant(write(before))], cursor: {} })
    await Bun.sleep(0)
    expect(seen).toEqual([{ todos: after }])
    newest = []
    source.events.emit("session.revert.committed", { data: { sessionID: "room" } })
    await Bun.sleep(0)
    expect(seen.at(-1)).toEqual({ todos: before })
  } finally {
    stop()
  }
})
