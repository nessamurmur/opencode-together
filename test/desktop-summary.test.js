import { expect, test } from "bun:test"
import { createRoom } from "../src/desktop/room.js"
import { summaryRoom } from "../src/desktop/summary.js"
import { createPlugin } from "../src/server.ts"
import { createDraft } from "../src/tui/summary-diff.ts"
import { freshRoom } from "../tests/property/support/room.ts"

class Element {
  hidden = false
  selectionStart = 0
  selectionEnd = 0
  value = ""
  style = {}
  append(...children) {
    this.children = children
  }
  replaceChildren(...children) {
    for (const child of children) child.parentElement = this
    this.children = children
  }
  setSelectionRange(start, end) {
    this.selectionStart = start
    this.selectionEnd = end
  }
  focus() {}
  click() {
    if (!this.disabled) return this.onclick()
  }
}

async function together(run) {
  const room = freshRoom()
  const location = { directory: "project" }
  const prompts = []
  const listeners = new Map()
  let editor
  const rpc = {
    events: {
      on(name, callback) {
        listeners.set(name, callback)
        return () => listeners.delete(name)
      },
    },
  }
  const stop = await createPlugin().setup({
    storage: { scan: async () => ({ entries: [] }), set: async () => {} },
    session: { prompt: async ({ text }) => prompts.push(text) },
    rpc: {
      register: async (_, methods) => {
        for (const [name, method] of Object.entries(methods)) {
          rpc[name] = (input) =>
            method(input, {
              error(type) {
                throw Object.assign(new Error(type), { type })
              },
            })
        }
        return {
          events: {
            async emit(name, data) {
              listeners.get(name)?.({ data })
              if (name === "summary") editor?.receive(data.summary)
            },
          },
        }
      },
    },
  })
  const { memberID, secret } = await rpc.join({ room, name: "Ada" })
  const ada = { room, memberID, secret }
  let terminal
  const errors = []
  editor = createDraft(
    {
      open: () => rpc.open(ada),
      snapshot: () => rpc.snapshot(ada),
      update: (draftID, change) => rpc.update({ ...ada, draftID, ...change }),
      send: (draftID, expectedVersion) => rpc.send({ ...ada, draftID, expectedVersion }),
    },
    await rpc.open(ada),
    (state) => {
      terminal = state
    },
    (error) => errors.push(error),
  )
  const prior = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  const session = { id: room, location, server: { client: { rpc: () => rpc } } }
  const desktop = summaryRoom(session)
  const chat = createRoom({ rpc: desktop.rpc, room, location: { location }, name: "Bo" })
  const page = new Element()
  try {
    chat.start()
    desktop.visit(page)
    await Bun.sleep(0)
    const [heading, note] = page.children
    const input = page.children.find((child) => child.ariaLabel === "Room summary")
    const send = page.children.at(-1)
    const type = (value) => {
      input.value = value
      input.oninput()
    }
    expect(heading.textContent).toBe("Editing · Ada, Bo")
    expect(terminal.summary.editors.map((m) => m.name)).toEqual(["Ada", "Bo"])
    await run({
      desktop,
      heading,
      note,
      input,
      send,
      type,
      editor,
      read: () => terminal,
      prompts,
      rpc,
      ada,
      session,
      page,
    })
    expect(errors).toEqual([])
  } finally {
    globalThis.document = prior
    await desktop.stop()
    await chat.stop()
    await editor.stop()
    await rpc.leave(ada)
    await stop()
  }
}

test("Desktop and terminal edits converge and simultaneous sends deliver one prompt", async () => {
  await together(async ({ heading, input, send, type, editor, read, prompts }) => {
    editor.change("room")
    await Bun.sleep(0)
    expect(input.value).toBe("room")
    editor.change("Hello room")
    type("room 🌵")
    type("room 🌴")
    await Bun.sleep(0)
    expect(input.value).toBe("Hello room 🌴")
    expect(read().text).toBe(input.value)
    send.click()
    editor.send()
    await Bun.sleep(0)
    const name = read().summary.sentBy.name
    expect(heading.textContent).toBe(`Sent by ${name}`)
    expect(input.readOnly).toBe(true)
    expect(prompts).toEqual([`Room summary from ${name}\nHello room 🌴`])
  })
})

test("remounting a visible Summary preserves the sender until the user selects it again", async () => {
  await together(async ({ desktop, page, type, send, heading, input }) => {
    page.hidden = true
    expect(desktop.visible()).toBe(false)
    page.hidden = false
    type("Ready")
    await Bun.sleep(0)
    send.click()
    await Bun.sleep(0)
    expect(desktop.visible()).toBe(true)
    const replacement = new Element()
    desktop.visit(replacement)
    await Bun.sleep(0)
    expect(heading.textContent).toBe("Sent by Bo")
    expect(input.value).toBe("Ready")
    desktop.visit(replacement)
    await Bun.sleep(0)
    expect(input.readOnly).toBe(false)
    expect(input.value).toBe("")
  })
})

test("Desktop asks for review if a terminal edit beats the version check", async () => {
  await together(async ({ heading, note, input, send, type, read, prompts, rpc, ada }) => {
    type("Monday")
    await Bun.sleep(0)
    const deliver = rpc.send
    rpc.send = async (request) => {
      rpc.send = deliver
      const { draftID, version } = read().summary
      await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 6, insert: "Friday" } })
      return deliver(request)
    }
    send.click()
    await Bun.sleep(0)
    expect(prompts).toEqual([])
    expect(input.value).toBe("Friday")
    expect(note.textContent).toContain("Review")
    send.click()
    await Bun.sleep(0)
    expect(heading.textContent).toBe("Sent by Bo")
    expect(read().summary.sentBy.name).toBe("Bo")
    expect(prompts).toEqual(["Room summary from Bo\nFriday"])
  })
})

test("Desktop carries typing that missed a terminal send to the next draft", async () => {
  await together(async ({ note, input, type, read, prompts, rpc, ada }) => {
    type("Monday")
    await Bun.sleep(0)
    const { draftID, version } = read().summary
    const sending = rpc.send({ ...ada, draftID, expectedVersion: version })
    type("Monday afternoon")
    await sending
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\nMonday"])
    expect(note.textContent).toContain("new draft")
    expect(input.value).toBe(" afternoon")
    expect((await rpc.snapshot(ada)).summary.text).toBe(" afternoon")
  })
})

test("a pending Desktop insertion stays beside unchanged words between two remote edits", async () => {
  await together(async ({ input, type, editor, rpc, ada }) => {
    editor.change("cat dog owl")
    await Bun.sleep(0)
    const update = rpc.update
    const started = Promise.withResolvers()
    const resume = Promise.withResolvers()
    rpc.update = async (request) => {
      rpc.update = update
      await update(request)
      started.resolve()
      await resume.promise
      return (await rpc.snapshot(ada)).summary
    }
    type("cat dog owl!")
    await started.promise
    type("cat big dog owl!")
    const { draftID, version } = (await rpc.snapshot(ada)).summary
    await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 11, insert: "fox dog bat" } })
    resume.resolve()
    await Bun.sleep(0)
    expect(input.value).toBe("fox big dog bat!")
    expect((await rpc.snapshot(ada)).summary.text).toBe("fox big dog bat!")
  })
})

test("remote edits on both sides of the Desktop caret keep it collapsed", async () => {
  await together(async ({ input, editor }) => {
    editor.change("cat dog owl")
    await Bun.sleep(0)
    input.setSelectionRange(4, 4)
    editor.change("little fox dog bat")
    await Bun.sleep(0)
    expect(input.value).toBe("little fox dog bat")
    expect([input.selectionStart, input.selectionEnd]).toEqual([11, 11])
  })
})
