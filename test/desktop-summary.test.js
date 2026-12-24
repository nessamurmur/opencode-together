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
              if (name === "summary") editor?.receive(data.summary, data.op)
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

test.each([" Next", " "])("a pending Desktop insertion avoids resend while saving %j", async (first) => {
  await together(async ({ input, type, editor, rpc, ada }) => {
    editor.change("send it now.")
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      if (first === " ") type("send it now. Next")
      type("send all of it now. Next")
      const { draftID, version } = request
      const next = await update({
        ...ada,
        draftID,
        version,
        diff: { start: 8, remove: 3, insert: "and resend later" },
      })
      await update({ ...ada, draftID, version: next.version, diff: { start: 0, remove: 5, insert: "review " } })
      return update(request)
    }
    type(`send it now.${first}`)
    await Bun.sleep(0)
    expect((await rpc.snapshot(ada)).summary.text).toBe("review all of it and resend later. Next")
    expect(input.value).toBe("review all of it and resend later. Next")
  })
})

test("a pending replacement ends after a long identifier", async () => {
  await together(async ({ type, editor, rpc, ada }) => {
    const name = "internationalizationConfigurationSettings"
    const before = `Use dog ${name} now.`
    editor.change(before)
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      type("Use cat now. Next")
      const { draftID, version } = request
      await update({
        ...ada,
        draftID,
        version,
        diff: { start: 0, remove: before.length, insert: `Check dog ${name} tomorrow.` },
      })
      return update(request)
    }
    type(`${before} Next`)
    await Bun.sleep(0)
    expect((await rpc.snapshot(ada)).summary.text).toBe("Check cat tomorrow. Next")
  })
})

test("the Desktop caret stays before it when send becomes part of resend", async () => {
  await together(async ({ input, editor }) => {
    editor.change("send it now.")
    await Bun.sleep(0)
    input.setSelectionRange(5, 5)
    editor.change("review it and resend later.")
    await Bun.sleep(0)
    expect([input.selectionStart, input.selectionEnd]).toEqual([7, 7])
  })
})

test("retyping a deleted character while saving keeps the new insertion", async () => {
  await together(async ({ type, rpc, ada, input }) => {
    type("dog")
    await Bun.sleep(0)
    type("dog!")
    type("dog")
    type("dog!")
    await Bun.sleep(0)
    expect((await rpc.snapshot(ada)).summary.text).toBe("dog!")
    expect(input.value).toBe("dog!")
  })
})

test("a replacement stays before its unsaved suffix", async () => {
  await together(async ({ type, rpc, ada, input }) => {
    for (let i = 0; i < 16; i++) {
      type("dog")
      await Bun.sleep(0)
      type("dog.")
      type("cat.")
      await Bun.sleep(0)
      expect((await rpc.snapshot(ada)).summary.text).toBe("cat.")
      expect(input.value).toBe("cat.")
    }
  })
})

test("a teammate sending during a queued replacement sees the complete replacement", async () => {
  await together(async ({ type, rpc, ada, prompts }) => {
    type("dog")
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async (request) => {
      const next = await update(request)
      if (next.text !== "dog.") {
        rpc.update = update
        await rpc.send({ ...ada, draftID: next.draftID, expectedVersion: next.version })
      }
      return next
    }
    type("dog.")
    type("cat.")
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\ncat."])
  })
})

test("a selection follows the second of two repeated words after a third is inserted before both", async () => {
  await together(async ({ input, type, read, rpc, ada }) => {
    type("dog dog")
    await Bun.sleep(0)
    input.setSelectionRange(4, 7)
    const { draftID, version } = read().summary
    await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "dog " } })
    await Bun.sleep(0)
    expect(input.value).toBe("dog dog dog")
    expect([input.selectionStart, input.selectionEnd]).toEqual([8, 11])
  })
})

test("rejecting a replacement keeps later edits on either side of it", async () => {
  await together(async ({ type, input, rpc, ada }) => {
    type("Status: ready")
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async () => {
      rpc.update = update
      throw Object.assign(new Error("invalid_update"), { type: "invalid_update" })
    }
    type("Status: waiting")
    type("(waiting")
    type("(waiting)")
    await Bun.sleep(0)
    expect(input.value).toBe("(ready)")
    expect((await rpc.snapshot(ada)).summary.text).toBe(input.value)
  })
})

test("an insertion sent before its reply was lost stays out of the next draft", async () => {
  await together(async ({ type, rpc, ada, input, prompts }) => {
    type("dog")
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      const { draftID, version } = await update(request)
      await rpc.send({ ...ada, draftID, expectedVersion: version })
      throw new Error("lost reply")
    }
    type("cat dog")
    type("big cat dog")
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\ncat dog"])
    expect((await rpc.snapshot(ada)).summary.text).toBe("big ")
    expect(input.value).toBe("big ")
  })
})

test("two valid pastes move to the next draft within the per-request limit", async () => {
  await together(async ({ type, rpc, ada, read, input, prompts }) => {
    type("dog")
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async (request) => {
      if (request.diff.insert.length > 65_536) throw Object.assign(new Error("too long"), { type: "rpc.invalid_input" })
      return update(request)
    }
    const first = "a".repeat(32_769)
    const second = `${"b".repeat(32_766)}🦊b`
    const { draftID, version } = read().summary
    const sent = rpc.send({ ...ada, draftID, expectedVersion: version })
    type(`${first}dog`)
    type(`${first}${second}dog`)
    await sent
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\ndog"])
    expect(input.value.length).toBe(65_538)
    expect(input.value).toBe(first + second)
    expect((await rpc.snapshot(ada)).summary.text).toBe(first + second)
  })
})

test("replacing pending typing leaves a teammate's insertion between its characters", async () => {
  await together(async ({ type, rpc, ada, input }) => {
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      const { draftID, version } = await update(request)
      type("X")
      return update({ ...ada, draftID, version, diff: { start: 1, remove: 0, insert: "!" } })
    }
    type("ab")
    await Bun.sleep(0)
    expect((await rpc.snapshot(ada)).summary.text).toBe("!X")
    expect(input.value).toBe("!X")
  })
})
function queuedEdit(before, local, first, second, expected) {
  return together(async ({ input, type, editor, rpc, ada }) => {
    editor.change(`${before}!`)
    await Bun.sleep(0)
    const { memberID, secret } = await rpc.join({ room: ada.room, name: "Cy" })
    const cy = { room: ada.room, memberID, secret }
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      type(local)
      const { draftID, version } = request
      await update({ ...ada, draftID, version, diff: first })
      await update({ ...cy, draftID, version, diff: second })
      return update(request)
    }
    type(before)
    await Bun.sleep(0)
    await rpc.leave(cy)
    expect((await rpc.snapshot(ada)).summary.text).toBe(expected)
    expect(input.value).toBe(expected)
  })
}

test("a pending replacement next to a long identifier keeps the distant phrase", () => {
  const phrase = "dog internationalizationConfigurationSettings"
  const suffix = " in the lab."
  return queuedEdit(
    `Use ${phrase}${suffix}`,
    "Use cat in the lab.",
    { start: 0, remove: 3, insert: "Check" },
    { start: 4 + phrase.length, remove: suffix.length, insert: " tomorrow. Meet in the hall." },
    "Check cat tomorrow. Meet in the hall.",
  )
})

test("a third writer deleting the anchor leaves the insertion inside a replacement", () =>
  queuedEdit("abcde", "aXe", { start: 2, remove: 2, insert: "" }, { start: 2, remove: 0, insert: "!" }, "a!Xe"))

test("insertions after b and c stay in order inside a replacement", () =>
  queuedEdit("abcde", "abc?de", { start: 1, remove: 3, insert: "X" }, { start: 2, remove: 0, insert: "!" }, "a!?Xe"))

test("backspace removes the selected occurrence of a repeated character", async () => {
  await together(async ({ type, input, rpc, ada, read }) => {
    type("aa")
    await Bun.sleep(0)
    const { draftID, version } = read().summary
    input.setSelectionRange(1, 1)
    input.onbeforeinput({ inputType: "deleteContentBackward" })
    input.setSelectionRange(0, 0)
    input.value = "a"
    input.oninput({ inputType: "deleteContentBackward" })
    await rpc.update({ ...ada, draftID, version, diff: { start: 1, remove: 0, insert: "!" } })
    await Bun.sleep(0)
    expect(input.value).toBe("!a")
  })
})

test("Enter during a rejected paste restores the selection and requires another review", async () => {
  await together(async ({ type, rpc, input, prompts }) => {
    type("Ready")
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async (request) => {
      if (request.diff.insert === "paste") throw Object.assign(new Error("invalid_update"), { type: "invalid_update" })
      return update(request)
    }
    type("Ready.")
    input.setSelectionRange(0, 5)
    input.onbeforeinput({ inputType: "insertFromPaste", data: null })
    input.setSelectionRange(5, 5)
    input.value = "paste."
    input.oninput({ inputType: "insertFromPaste", data: null })
    input.onkeydown({ key: "Enter", preventDefault() {}, stopPropagation() {} })
    await Bun.sleep(0)
    expect(prompts).toEqual([])
    expect(input.value).toBe("Ready.")
    input.onkeydown({ key: "Enter", preventDefault() {}, stopPropagation() {} })
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Bo\nReady."])
  })
})

test("revisiting a logged Desktop draft explicitly retries a same-seat save with Send still off", async () => {
  const room = freshRoom()
  const location = { directory: "/project" }
  const host = await startRoom(0, async () => {}, location.directory, undefined, { summaryLog: () => true })
  const prior = globalThis.document
  globalThis.document = { createElement: () => new Element() }
  const rpc = serverRpc(host)
  const update = rpc.update
  const attempts = []
  rpc.update = async (input) => {
    attempts.push(input)
    if (attempts.length === 1) throw new Error("Offline")
    return update(input)
  }
  const desktop = summaryRoom({ id: room, location, server: { client: { rpc: () => rpc } } })
  const chat = createRoom({ rpc: desktop.rpc, room, location: { location }, name: "Bo" })
  try {
    chat.start()
    const page = new Element()
    desktop.visit(page)
    const [heading, note] = page.children
    const input = page.children.find((child) => child.ariaLabel === "Room summary")
    const send = page.children.at(-1)
    await settle(() => heading.textContent.startsWith("Editing"))
    input.value = "Hello"
    input.oninput()
    await settle(() => note.textContent.includes("retry"))
    await desktop.rpc.snapshot({ room })
    expect(attempts).toHaveLength(1)
    desktop.visit(page)
    await settle(() => attempts.length === 2 && !note.textContent)
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toEqual(attempts[0])
    expect((await host.snapshot(room)).summary?.text).toBe("Hello")
    expect(send.hidden).toBeTrue()
    expect(send.disabled).toBeTrue()
  } finally {
    globalThis.document = prior
    await desktop.stop()
    await chat.stop()
    await host.stop()
  }
})

test("Desktop keeps unconfirmed text for copying and stops on an expired retry", async () => {
  await together(async ({ rpc, type, input, send, note, prompts }) => {
    let attempts = 0
    rpc.update = async () => {
      attempts++
      throw { type: "request_expired" }
    }
    type("A")
    await Bun.sleep(0)
    expect(note.textContent).toContain("Copy your edits")
    type("AB")
    send.click()
    await Bun.sleep(0)
    expect(attempts).toBe(1)
    expect(prompts).toEqual([])
    expect(input.value).toBe("AB")
    expect(input.readOnly).toBe(false)
    expect(note.textContent).toContain("Copy your edits")
  })
})

test("Desktop keeps the recovery copy on a second return to a changed draft", async () => {
  await together(async ({ session, rpc, ada, prompts }) => {
    const saved = new Map()
    const update = rpc.update
    async function visit(write) {
      const desktop = summaryRoom(session, undefined, saved)
      const seat = await desktop.rpc.join({ room: session.id, name: "Cal" })
      try {
        const page = new Element()
        desktop.visit(page)
        const [heading, note] = page.children
        const input = page.children.find((child) => child.ariaLabel === "Room summary")
        await settle(() => heading.textContent.startsWith("Editing"))
        if (write) {
          input.value = write
          input.oninput()
        }
        await Bun.sleep(0)
        return { text: input.value, note: note.textContent }
      } finally {
        await desktop.stop()
        await rpc.leave({ room: session.id, memberID: seat.memberID, secret: seat.secret })
      }
    }
    rpc.update = async () => {
      throw new Error("offline")
    }
    await visit("Plan B")
    const { draftID, version } = await rpc.open(ada)
    await update({ ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "Plan A" } })
    rpc.update = update
    for (let visitNumber = 1; visitNumber <= 2; visitNumber++) {
      const returned = await visit()
      expect(returned.text).toBe("Plan A")
      expect(returned.note).toContain("Plan B")
    }
    expect((await rpc.snapshot(ada)).summary.text).toBe("Plan A")
    expect(prompts).toEqual([])
  })
})

test("a deletion that missed a peer Send carries the revision to Desktop", async () => {
  await together(async ({ type, rpc, ada, input, prompts }) => {
    type("Plan!")
    await Bun.sleep(0)
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      await rpc.send({ ...ada, draftID: request.draftID, expectedVersion: request.version })
      return update(request)
    }
    type("Plan")
    await Bun.sleep(0)
    expect(prompts).toEqual(["Room summary from Ada\nPlan!"])
    expect((await rpc.snapshot(ada)).summary.text).toBe("Plan")
    expect(input.value).toBe("Plan")
  })
})

for (const [second, olderLast] of [
  ["", false],
  ["Plan C", false],
  ["Plan C", true],
]) {
  test(`overlapping visits preserve ${second ? "both unsaved copies" : "the older failed save"}, older last ${olderLast}`, async () => {
    await together(async ({ session, rpc, ada, prompts }) => {
      const saved = new Map()
      async function visit(name) {
        const desktop = summaryRoom(session, undefined, saved)
        const joined = await desktop.rpc.join({ room: session.id, name })
        const page = new Element()
        desktop.visit(page)
        const [heading, note] = page.children
        const input = page.children.find((child) => child.ariaLabel === "Room summary")
        await settle(() => heading.textContent.startsWith("Editing"))
        return {
          note,
          input,
          type(text) {
            input.value = text
            input.oninput()
          },
          async close() {
            await desktop.stop()
            await rpc.leave({ room: session.id, memberID: joined.memberID, secret: joined.secret })
          },
        }
      }
      const update = rpc.update
      const blocked = Promise.withResolvers()
      const old = await visit("Cal")
      let olderID
      rpc.update = async ({ memberID }) => {
        olderID ??= memberID
        if (memberID === olderID) await blocked.promise
        throw new Error("offline")
      }
      old.type("Plan B")
      const closing = old.close()
      const { draftID, version } = await rpc.open(ada)
      await update({ ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "Plan A" } })
      const current = await visit("Dee")
      expect(current.input.value).toBe("Plan A")
      if (second) current.type(second)
      if (olderLast) await current.close()
      blocked.resolve()
      await closing
      if (!olderLast) await current.close()
      rpc.update = update
      const returned = await visit("Eve")
      try {
        expect(returned.note.textContent).toContain("Plan B")
        if (second) expect(returned.note.textContent).toContain("Plan C")
        expect(returned.input.value).toBe("Plan A")
        expect((await rpc.snapshot(ada)).summary.text).toBe("Plan A")
        expect(prompts).toEqual([])
      } finally {
        await returned.close()
      }
    })
  })
}
