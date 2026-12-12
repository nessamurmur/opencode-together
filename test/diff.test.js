import { expect, test } from "bun:test"
import "@opentui/solid/preload"
import { diffPage } from "../src/desktop/diff.js"
import { tabStrip } from "../src/desktop/tabs.js"

const { testRender } = await import("@opentui/solid")
const { prepareStackTrace, stackTraceLimit } = Error
const { Diff } = await import("../src/tui/diff.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

const sessionID = "room"
const files = [
  { file: "list.txt", additions: 0, deletions: 1 },
  { file: "notes.txt", additions: 2, deletions: 1 },
]

async function terminal(client, check) {
  const ctx = {
    client,
    data: { session: { message: { list: () => [{ type: "shell" }] } } },
    theme: { text: { base: "#ffffff" } },
  }
  await using screen = await testRender(() => Diff({ ctx, sessionID, focused: true }), { width: 44, height: 10 })
  await check(async () => {
    await screen.flush()
    return screen
      .captureCharFrame()
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .join("\n")
  })
}

class Element extends EventTarget {
  style = {}
  append() {}
  setAttribute() {}
  focus() {}
}

async function desktop(client, check) {
  const previous = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  let cleanup
  try {
    const page = diffPage({ id: sessionID, server: { client } }, (stop) => {
      cleanup = stop
    })
    const { select } = tabStrip(
      { Chat: new Element(), Summary: new Element(), Plan: new Element(), Diff: page },
      () => {},
    )
    select(3)
    await check(() => page.textContent)
    select(0)
  } finally {
    cleanup?.()
    globalThis.document = previous
  }
}

for (const display of [terminal, desktop]) {
  test(`${display.name} Diff sums net changes across worktree moves`, async () => {
    const user = (id) => ({ type: "user", id })
    const history = [
      user("first"),
      { type: "assistant" },
      user("second"),
      { type: "location-switched" },
      user("third"),
      { type: "location-switched" },
      user("last"),
    ]
    const ranges = []
    const client = {
      event: { subscribe: () => [] },
      message: {
        async list({ type, order, cursor, limit = 2 }) {
          if (cursor && order) throw new Error("Cursor cannot be combined with order")
          const messages = type ? history.filter((m) => m.type === type) : history
          const start = Number(cursor ?? 0)
          const end = start + limit
          const data = (order === "desc" ? messages.toReversed() : messages).slice(start, end)
          return { data, cursor: { next: end < messages.length ? String(end) : null } }
        },
      },
      session: {
        async diff({ from, to }) {
          ranges.push([from, to])
          if (from === "first" && to === "second") return files
          if (from === "third" && to === "third") return [{ file: "notes.txt", additions: 1, deletions: 2 }]
          if (from === "last" && to === "last") return [{ file: "end.txt", additions: 1, deletions: 0 }]
          throw new Error("Turn range spans a location change")
        },
      },
    }
    await display(client, async (read) => {
      await Bun.sleep(0)
      expect(await read()).toBe("+0 -1  list.txt\n+3 -3  notes.txt\n+1 -0  end.txt")
      expect(ranges).toEqual([
        ["first", "second"],
        ["third", "third"],
        ["last", "last"],
      ])
    })
  })

  test(`${display.name} Diff follows the whole session and discards stale responses`, async () => {
    let events, signal, last, response
    const requests = []
    const firstRead = Promise.withResolvers()
    const client = {
      event: {
        subscribe(options) {
          signal = options.signal
          return new ReadableStream({
            start(controller) {
              events = controller
              signal.addEventListener("abort", () => controller.close())
            },
          })
        },
      },
      message: {
        async list({ sessionID: id, order }) {
          await firstRead.promise
          if (id !== sessionID || order !== "asc" || !last) return { data: [], cursor: {} }
          const ids = last === "first" ? ["first"] : ["first", last]
          return { data: ids.map((id) => ({ type: "user", id })), cursor: {} }
        },
      },
      session: {
        async diff(input) {
          requests.push(input)
          return response()
        },
      },
    }
    await display(client, async (read) => {
      const update = async (type, id = sessionID) => {
        events.enqueue({ type, data: { sessionID: id } })
        await Bun.sleep(0)
      }
      if (display === terminal) expect(await read()).toBe("No changes to show")
      firstRead.resolve()
      await Bun.sleep(0)
      expect(await read()).toBe("No changes to show")
      last = "first"
      response = () => [files[1]]
      await update("session.step.ended", "another")
      expect(requests).toBeEmpty()
      await update("session.step.ended")
      expect(await read()).toBe("+2 -1  notes.txt")
      const pending = Promise.withResolvers()
      response = () => pending.promise
      await update("session.step.ended")
      last = "last"
      response = () => files
      await update("session.execution.succeeded")
      pending.resolve([])
      await Bun.sleep(0)
      expect(requests.at(-1)).toEqual({ sessionID, from: "first", to: "last", context: 0 })
      expect(await read()).toBe("+0 -1  list.txt\n+2 -1  notes.txt")
      response = () => Promise.reject(new Error("Turn range spans a location change"))
      await update("session.step.ended")
      expect(await read()).toBe("Can't compare changes across worktrees.")
      response = () => Promise.reject(new Error("offline"))
      await update("session.step.ended")
      expect(await read()).toBe("Could not load changes.")
    })
    expect(signal.aborted).toBe(true)
  })
}
