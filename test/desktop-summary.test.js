import { expect, test } from "bun:test"
import { createRoom } from "../src/desktop/room.js"
import { summaryRoom } from "../src/desktop/summary.js"
import { diff } from "../src/rpc.ts"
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
  let now = 0
  const stop = await createPlugin({ now: () => now }).setup({
    storage: { scan: async () => ({ entries: [] }), set: async () => {} },
    tool: { transform: async () => {} },
    session: { hook: async () => {}, prompt: async ({ text }) => prompts.push(text) },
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
  const session = { id: room, key: room, location, server: { client: { rpc: () => rpc } } }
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
      const { start, remove, insert } = diff(input.value, value)
      input.setSelectionRange(start, start + remove)
      input.onbeforeinput({ data: insert })
      input.value = value
      input.setSelectionRange(start + insert.length, start + insert.length)
      input.oninput({ data: insert })
    }
    expect(heading.textContent).toBe("Editing · Ada, Bo")
    expect(terminal.summary.editors.map((m) => m.name)).toEqual(["Ada", "Bo"])
    await run({
      settle: async () => {
        await Bun.sleep(0)
        await desktop.settled()
      },
      desktop,
      chat,
      advance: (ms) => {
        now += ms
      },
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
  await together(async ({ settle, heading, input, send, type, editor, read, prompts }) => {
    editor.change("room")
    await settle()
    expect(input.value).toBe("room")
    editor.change("Hello room")
    type("room 🌵")
    type("room 🌴")
    await settle()
    expect(input.value).toBe("Hello room 🌴")
    expect(read().text).toBe(input.value)
    send.click()
    editor.send()
    await settle()
    const name = read().summary.sentBy.name
    expect(heading.textContent).toBe(`Sent by ${name}`)
    expect(input.readOnly).toBe(true)
    expect(prompts).toEqual([`Room summary from ${name}\nHello room 🌴`])
  })
})

test("remounting a visible Summary preserves the sender until the user selects it again", async () => {
  await together(async ({ settle, desktop, page, type, send, heading, input }) => {
    page.hidden = true
    expect(desktop.visible()).toBe(false)
    page.hidden = false
    type("Ready")
    await settle()
    send.click()
    await settle()
    expect(desktop.visible()).toBe(true)
    const replacement = new Element()
    desktop.visit(replacement)
    await settle()
    expect(heading.textContent).toBe("Sent by Bo")
    expect(input.value).toBe("Ready")
    desktop.visit(replacement)
    await settle()
    expect(input.readOnly).toBe(false)
    expect(input.value).toBe("")
  })
})

test("Desktop asks for review if a terminal edit beats the version check", async () => {
  await together(async ({ settle, heading, note, input, send, type, read, prompts, rpc, ada }) => {
    type("Monday")
    await settle()
    const deliver = rpc.send
    rpc.send = async (request) => {
      rpc.send = deliver
      const { draftID, version } = read().summary
      await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 6, insert: "Friday" } })
      return deliver(request)
    }
    send.click()
    await settle()
    expect(prompts).toEqual([])
    expect(input.value).toBe("Friday")
    expect(note.textContent).toContain("Review")
    send.click()
    await settle()
    expect(heading.textContent).toBe("Sent by Bo")
    expect(read().summary.sentBy.name).toBe("Bo")
    expect(prompts).toEqual(["Room summary from Bo\nFriday"])
  })
})

test("Desktop carries typing that missed a terminal send to the next draft", async () => {
  await together(async ({ settle, note, input, type, read, prompts, rpc, ada }) => {
    type("Monday")
    await settle()
    const { draftID, version } = read().summary
    const sending = rpc.send({ ...ada, draftID, expectedVersion: version })
    type("Monday afternoon")
    await sending
    await settle()
    expect(prompts).toEqual(["Room summary from Ada\nMonday"])
    expect(note.textContent).toContain("new draft")
    expect(input.value).toBe(" afternoon")
    expect((await rpc.snapshot(ada)).summary.text).toBe(" afternoon")
  })
})

test("a pending Desktop insertion stays beside unchanged words between two remote edits", async () => {
  await together(async ({ settle, input, type, editor, rpc, ada }) => {
    editor.change("cat dog owl")
    await settle()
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
    await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 3, insert: "fox" } })
    await rpc.update({ ...ada, draftID, version, diff: { start: 8, remove: 3, insert: "bat" } })
    resume.resolve()
    await settle()
    expect(input.value).toBe("fox big dog bat!")
    expect((await rpc.snapshot(ada)).summary.text).toBe("fox big dog bat!")
  })
})

function queuedEdit(before, local, first, second, expected) {
  return together(async ({ settle, input, type, editor, rpc, ada }) => {
    editor.change(`${before}!`)
    await settle()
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
    await settle()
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

test("a selection follows the second of two repeated words after a third is inserted before both", async () => {
  await together(async ({ settle, input, type, read, rpc, ada }) => {
    type("dog dog")
    await settle()
    input.setSelectionRange(4, 7)
    const { draftID, version } = read().summary
    await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "dog " } })
    await settle()
    expect(input.value).toBe("dog dog dog")
    expect([input.selectionStart, input.selectionEnd]).toEqual([8, 11])
  })
})

test("remote edits on both sides of the Desktop caret keep it collapsed", async () => {
  await together(async ({ settle, input, editor, read, rpc, ada }) => {
    editor.change("cat dog owl")
    await settle()
    input.setSelectionRange(4, 4)
    const { draftID, version } = read().summary
    await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 3, insert: "little fox" } })
    await rpc.update({ ...ada, draftID, version, diff: { start: 8, remove: 3, insert: "bat" } })
    await settle()
    expect(input.value).toBe("little fox dog bat")
    expect([input.selectionStart, input.selectionEnd]).toEqual([11, 11])
  })
})

test.each(["save failure", "session switch", "rename", "seat expiry"])(
  "Desktop retries the same range and keeps later typing after a %s",
  async (cause) => {
    await together(async ({ settle, type, rpc, ada, read, session, page, desktop, chat, advance }) => {
      type("dog dog")
      await settle()
      const { draftID, version } = read().summary
      const update = rpc.update
      const attempts = []
      let offline = true
      rpc.update = async (request) => {
        const { room, memberID, secret, ...edit } = request
        attempts.push(edit)
        if (offline) throw new Error("offline")
        return update(request)
      }
      type("cat dog")
      await settle()
      type("cat dog!")
      await settle()
      let current = desktop
      if (cause === "session switch") {
        await desktop.stop()
        await chat.stop()
        current = summaryRoom({ ...session })
      } else if (cause === "rename") {
        await chat.stop()
      } else if (cause === "seat expiry") {
        advance(10_000)
        await rpc.beat(ada)
        advance(5_000)
        offline = false
      }
      await update({ ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "big " } })
      await settle()
      const retry = attempts.length
      offline = false
      const name = cause === "rename" ? "Bob" : "Bo"
      const joined = cause === "save failure" ? undefined : await current.rpc.join({ room: ada.room, name })
      try {
        if (!joined) current.visit(page)
        if (current !== desktop) current.visit(new Element())
        await current.settled()
        const edit = { draftID, version, diff: { start: 0, remove: 3, insert: "cat" } }
        expect(attempts[0]).toEqual(edit)
        expect(attempts[retry]).toEqual(edit)
        expect(attempts[retry + 1]?.diff.insert).toBe("!")
        expect((await rpc.snapshot(ada)).summary.text).toBe("big cat dog!")
      } finally {
        if (current !== desktop) await current.stop()
        if (joined) await rpc.leave({ room: ada.room, memberID: joined.memberID, secret: joined.secret })
      }
    })
  },
)

test("retyping a deleted character while saving keeps the new insertion", async () => {
  await together(async ({ type, settle, rpc, ada, input }) => {
    type("dog")
    await settle()
    type("dog!")
    type("dog")
    type("dog!")
    await settle()
    expect((await rpc.snapshot(ada)).summary.text).toBe("dog!")
    expect(input.value).toBe("dog!")
  })
})

test.each(["before", "after"])("retyping after deleting original and pending text, remote prefix %s", async (order) => {
  await together(async ({ type, settle, rpc, ada, read, input }) => {
    type("dog")
    await settle()
    const { draftID, version } = read().summary
    type("do!g")
    type("dg")
    type("d!g")
    if (order === "after") await settle()
    await rpc.update({ ...ada, draftID, version, diff: { start: 0, remove: 0, insert: "big " } })
    await settle()
    expect((await rpc.snapshot(ada)).summary.text).toBe("big d!g")
    expect(input.value).toBe("big d!g")
  })
})

test("a replacement stays before its unsaved suffix", async () => {
  await together(async ({ type, settle, rpc, ada, input }) => {
    for (let i = 0; i < 16; i++) {
      type("dog")
      await settle()
      type("dog.")
      type("cat.")
      await settle()
      expect((await rpc.snapshot(ada)).summary.text).toBe("cat.")
      expect(input.value).toBe("cat.")
    }
  })
})

test("a teammate sending during a queued replacement sees the complete replacement", async () => {
  await together(async ({ type, settle, rpc, ada, prompts }) => {
    type("dog")
    await settle()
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
    await settle()
    expect(prompts).toEqual(["Room summary from Ada\ncat."])
  })
})

test("Enter keeps the word after a rejected replacement paste before a pending period", async () => {
  await together(async ({ type, settle, rpc, input, prompts }) => {
    type("Ready")
    await settle()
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
    await settle()
    expect(prompts).toEqual(["Room summary from Bo\nReady."])
  })
})

test("rejecting a replacement keeps later edits on either side of it", async () => {
  await together(async ({ type, settle, input, rpc, ada }) => {
    type("Status: ready")
    await settle()
    const update = rpc.update
    rpc.update = async () => {
      rpc.update = update
      throw Object.assign(new Error("invalid_update"), { type: "invalid_update" })
    }
    type("Status: waiting")
    type("(waiting")
    type("(waiting)")
    await settle()
    expect(input.value).toBe("(ready)")
    expect((await rpc.snapshot(ada)).summary.text).toBe(input.value)
  })
})

test.each([
  ["big cat dog", "big cat "],
  ["Big cat dog", "Big cat "],
])("late insertions move to the next draft in display order from '%s'", async (final, expected) => {
  await together(async ({ type, settle, rpc, ada, read, input, prompts }) => {
    type("dog")
    await settle()
    const { draftID, version } = read().summary
    const sent = rpc.send({ ...ada, draftID, expectedVersion: version })
    type("cat dog")
    type("big cat dog")
    if (final !== input.value) type(final)
    await sent
    await settle()
    expect(prompts).toEqual(["Room summary from Ada\ndog"])
    expect((await rpc.snapshot(ada)).summary.text).toBe(expected)
    expect(input.value).toBe(expected)
  })
})

test("an insertion sent before its reply was lost stays out of the next draft", async () => {
  await together(async ({ type, settle, rpc, ada, input, prompts }) => {
    type("dog")
    await settle()
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      const { draftID, version } = await update(request)
      await rpc.send({ ...ada, draftID, expectedVersion: version })
      throw new Error("lost reply")
    }
    type("cat dog")
    type("big cat dog")
    await settle()
    expect(prompts).toEqual(["Room summary from Ada\ncat dog"])
    expect((await rpc.snapshot(ada)).summary.text).toBe("big ")
    expect(input.value).toBe("big ")
  })
})

test("two valid pastes move to the next draft within the per-request limit", async () => {
  await together(async ({ type, settle, rpc, ada, read, input, prompts }) => {
    type("dog")
    await settle()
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
    await settle()
    expect(prompts).toEqual(["Room summary from Ada\ndog"])
    expect(input.value.length).toBe(65_538)
    expect(input.value).toBe(first + second)
    expect((await rpc.snapshot(ada)).summary.text).toBe(first + second)
  })
})

test("replacing pending typing leaves a teammate's insertion between its characters", async () => {
  await together(async ({ type, settle, rpc, ada, input }) => {
    const update = rpc.update
    rpc.update = async (request) => {
      rpc.update = update
      const { draftID, version } = await update(request)
      type("X")
      return update({ ...ada, draftID, version, diff: { start: 1, remove: 0, insert: "!" } })
    }
    type("ab")
    await settle()
    expect((await rpc.snapshot(ada)).summary.text).toBe("!X")
    expect(input.value).toBe("!X")
  })
})

test("a lost reply before rejoining saves the insertion only once", async () => {
  await together(async ({ type, settle, chat, desktop, rpc, ada }) => {
    const update = rpc.update
    rpc.update = async (request) => {
      await update(request)
      throw new Error("lost reply")
    }
    type("A")
    type("AB")
    await settle()
    await chat.stop()
    await settle()
    rpc.update = update
    const { memberID, secret } = await desktop.rpc.join({ room: ada.room, name: "Bo" })
    await settle()
    expect((await rpc.snapshot(ada)).summary.text).toBe("AB")
    await rpc.leave({ room: ada.room, memberID, secret })
  })
})

test("backspace removes the selected occurrence of a repeated character", async () => {
  await together(async ({ type, settle, input, rpc, ada, read }) => {
    type("aa")
    await settle()
    const { draftID, version } = read().summary
    input.setSelectionRange(1, 1)
    input.onbeforeinput({ inputType: "deleteContentBackward" })
    input.setSelectionRange(0, 0)
    input.value = "a"
    input.oninput({ inputType: "deleteContentBackward" })
    await rpc.update({ ...ada, draftID, version, diff: { start: 1, remove: 0, insert: "!" } })
    await settle()
    expect(input.value).toBe("!a")
  })
})

test.each(["invalid_update", "oversized"])("Enter keeps the valid draft after a rejected %s paste", async (reason) => {
  await together(async ({ settle, input, type, prompts, rpc }) => {
    type("Ready")
    await settle()
    rpc.update = async () => {
      throw Object.assign(new Error(reason), { type: reason === "oversized" ? "rpc.invalid_input" : reason })
    }
    const data = reason === "oversized" ? "x".repeat(65_537) : "discard"
    let blocked = false
    input.setSelectionRange(5, 5)
    const event = {
      inputType: "insertFromPaste",
      data,
      preventDefault() {
        blocked = true
      },
    }
    input.onbeforeinput?.(event)
    if (!blocked) {
      input.value += data
      input.setSelectionRange(input.value.length, input.value.length)
      input.oninput(event)
    }
    input.onkeydown({ key: "Enter", preventDefault() {}, stopPropagation() {} })
    await settle()
    expect(prompts).toEqual(["Room summary from Bo\nReady"])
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
