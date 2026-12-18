import { expect, test } from "bun:test"
import { createRoom } from "../src/desktop/room.js"
import { summaryRoom } from "../src/desktop/summary.js"
import { createPlugin } from "../src/server.ts"
import { createDraft } from "../src/tui/summary-diff.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"

class Element {
  hidden = false
  selectionStart = 0
  selectionEnd = 0
  value = ""
  style = {}
  append(...children) {
    this.children = children
    if (children.length === 1 && typeof children[0] === "string") this.textContent = children[0]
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
    location,
    storage: { scan: async () => ({ entries: [] }), set: async () => {} },
    tool: { transform: async () => {} },
    session: { get: async () => ({ location }), hook: async () => {}, prompt: async ({ text }) => prompts.push(text) },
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

test("Desktop summarizes only on request and never replaces a teammate's edit", async () => {
  await together(async ({ page, note, prompts, editor, rpc, session, input }) => {
    const write = page.children.find((child) => child.children[0] === "Summarize chat · Enter")
    await write.click()
    expect(note.textContent).toBe("No room chat to summarize yet.")
    const snapshot = rpc.snapshot
    rpc.snapshot = async (seat) => ({
      ...(await snapshot(seat)),
      messages: [{ from: { name: "Ada" }, text: "Talk tomorrow?" }],
    })
    const sent = []
    const removed = []
    const created = []
    const model = { providerID: "local", model: "notes", variant: "low" }
    const waiting = Promise.withResolvers()
    const started = Promise.withResolvers()
    session.server.data = { session: { get: () => ({}) } }
    Object.assign(session.server.client, {
      config: { get: async () => [{ info: { agents: { title: { model } } } }] },
      session: {
        async create(options) {
          created.push(options)
          return { id: "temporary" }
        },
        async prompt(request) {
          sent.push(request)
        },
        async remove({ sessionID }) {
          removed.push(sessionID)
        },
      },
      experimental: {
        session: {
          wait: () => {
            started.resolve()
            return waiting.promise
          },
        },
      },
      message: {
        list: async () => ({ data: [{ type: "assistant", content: [{ type: "text", text: "Tomorrow." }] }] }),
      },
    })
    const writing = write.click()
    await started.promise
    editor.change("Today")
    await Bun.sleep(0)
    waiting.resolve()
    await writing
    expect(created[0].permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
    expect(created[0].model).toEqual({ providerID: "local", id: "notes", variant: "low" })
    expect(input.value).toBe("Today")
    expect(sent).toEqual([{ sessionID: "temporary", text: expect.stringContaining("Ada: Talk tomorrow?") }])
    expect(removed).toEqual(["temporary"])
    expect(prompts).toEqual([])
  })
})

test("holding Enter does not send a draft that appears after the first keypress", async () => {
  await together(async ({ input, editor, prompts }) => {
    const enter = { key: "Enter", preventDefault() {}, stopPropagation() {} }
    input.onkeydown(enter)
    editor.change("Meet tomorrow.")
    await Bun.sleep(0)
    expect(input.value).toBe("Meet tomorrow.")
    input.onkeydown({ ...enter, repeat: true })
    await Bun.sleep(0)
    expect(prompts).toEqual([])
    input.onkeydown(enter)
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Bo\nMeet tomorrow."])
  })
})

function serverRpc(server) {
  const rpc = {
    events: {
      on() {
        return () => {}
      },
    },
  }
  for (const name of ["join", "leave", "beat", "say", "snapshot", "open", "update", "send"]) {
    rpc[name] = async (input) => {
      const result = await server.call(name, input)
      if (result && typeof result === "object" && "type" in result && !("draftID" in result) && !("room" in result)) {
        throw Object.assign(new Error(result.type), result)
      }
      return result
    }
  }
  return rpc
}

const settle = async (done) => {
  for (let i = 0; i < 50 && !done(); i++) await Bun.sleep(5)
}

test("Desktop opens an interrupted Send read-only after opt-in and shows the saved text", async () => {
  const room = freshRoom()
  const location = { directory: "/project" }
  let enabled = false
  const server = await startRoom(
    0,
    async () => {
      throw new Error("lost prompt reply")
    },
    location.directory,
    undefined,
    { summaryLog: () => enabled },
  )
  const prior = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  const rpc = serverRpc(server)
  let openErrors = 0
  const open = rpc.open
  rpc.open = async (input) => {
    try {
      return await open(input)
    } catch (error) {
      openErrors++
      throw error
    }
  }
  const desktop = summaryRoom({ id: room, location, server: { client: { rpc: () => rpc } } })
  const chat = createRoom({ rpc: desktop.rpc, room, location: { location }, name: "Bo" })
  try {
    const ada = await server.join(room, "Ada")
    const { draftID, version } = await server.call("open", ada)
    await server.call("update", { ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "Hello" } })
    await expect(server.call("send", { ...ada, draftID })).rejects.toThrow("lost prompt reply")
    enabled = true
    await server.reload()

    chat.start()
    const page = new Element()
    desktop.visit(page)
    const [heading, note] = page.children
    const input = page.children.find((child) => child.ariaLabel === "Room summary")
    const hint = page.children.at(-2)
    const send = page.children.at(-1)
    await settle(() => input.value === "Hello" && heading.textContent !== "Opening summary…")

    expect(openErrors).toBe(0)
    expect((await server.call("snapshot", { room, protocol: "v2" })).cursor).toMatchObject({
      draftID,
      sendStatus: "delivery_unknown",
    })
    expect(heading.textContent).toBe("Earlier Send unconfirmed. Check the session. Read only.")
    expect(note.textContent).toBe("")
    expect(input.value).toBe("Hello")
    expect(input.readOnly).toBe(true)
    expect(send.hidden).toBe(true)
    expect(send.disabled).toBe(true)
    expect(hint.textContent).toBe("")
    await server.leave(ada)
  } finally {
    globalThis.document = prior
    await desktop.stop()
    await chat.stop()
    await server.stop()
  }
})

test("Desktop locks an already open draft read-only when server reports delivery_unknown", async () => {
  const room = freshRoom()
  const location = { directory: "/project" }
  let enabled = false
  const server = await startRoom(
    0,
    async () => {
      throw new Error("lost prompt reply")
    },
    location.directory,
    undefined,
    { summaryLog: () => enabled },
  )
  const prior = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  const rpc = serverRpc(server)
  const desktop = summaryRoom({ id: room, location, server: { client: { rpc: () => rpc } } })
  const chat = createRoom({ rpc: desktop.rpc, room, location: { location }, name: "Bo" })
  try {
    const ada = await server.join(room, "Ada")
    chat.start()
    const page = new Element()
    desktop.visit(page)
    const [heading, note] = page.children
    const input = page.children.find((child) => child.ariaLabel === "Room summary")
    const hint = page.children.at(-2)
    const send = page.children.at(-1)
    await settle(() => heading.textContent.startsWith("Editing"))
    expect(input.readOnly).toBeFalsy()

    const { draftID, version } = (await server.snapshot(room)).summary
    await server.call("update", { ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "Hello" } })
    await desktop.rpc.snapshot({ room })
    await settle(() => input.value === "Hello")
    expect(input.readOnly).toBeFalsy()

    await expect(server.call("send", { ...ada, draftID })).rejects.toThrow("lost prompt reply")
    enabled = true
    await server.reload()

    expect(await server.call("open", ada)).toMatchObject({ draftID, text: "Hello", logged: true, sendUncertain: true })
    expect((await server.call("snapshot", { room, protocol: "v2" })).cursor).toMatchObject({
      draftID,
      sendStatus: "delivery_unknown",
    })
    await desktop.rpc.snapshot({ room })
    await settle(() => input.readOnly)

    expect(heading.textContent).toBe("Earlier Send unconfirmed. Check the session. Read only.")
    expect(note.textContent).toBe("")
    expect(input.value).toBe("Hello")
    expect(input.readOnly).toBe(true)
    expect(send.hidden).toBe(true)
    expect(send.disabled).toBe(true)
    expect(hint.textContent).toBe("")
    await server.leave(ada)
  } finally {
    globalThis.document = prior
    await desktop.stop()
    await chat.stop()
    await server.stop()
  }
})
