import { parseModel, pickModel, summaryPrompt } from "../summary.ts"
import { createDraft } from "../tui/summary-diff.ts"
import { el } from "./dom.js"
import { Together } from "./room.js"

async function summarize({ server, id, location }, option, messages) {
  const { client } = server
  const config = await client.config.get({ location })
  const small = config
    .map((entry) => entry.info?.agents?.title?.model)
    .filter(Boolean)
    .at(-1)
  const model = pickModel(
    option,
    typeof small === "object"
      ? { providerID: small.providerID, id: small.model, variant: small.variant }
      : parseModel(small),
    server.data.session.get(id)?.model,
  )
  const { id: sessionID } = await client.session.create({
    location: { directory: location.directory },
    title: "Room summary (temporary)",
    model,
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
  })
  try {
    const text = summaryPrompt(messages.map(({ from, text }) => ({ name: from.name, text })))
    await client.session.prompt({ sessionID, text })
    await client.experimental.session.wait({ sessionID })
    const { data } = await client.message.list({ sessionID, type: "assistant", order: "desc", limit: 1 })
    const result = data[0]?.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("")
      .trim()
    if (!result) throw new Error("The model sent back no summary.")
    return result
  } finally {
    await client.session.remove({ sessionID }).catch(() => {})
  }
}

export function summaryRoom(session, option, saved = new Map()) {
  const { id: room, location } = session
  const key = JSON.stringify([session.key, room, location])
  const method = Together.methods.say
  const client = session.server.client.rpc({
    ...Together,
    methods: { ...Together.methods, open: method, catchUp: method, update: method, send: method },
    events: { ...Together.events, summary: Together.events.chat },
  })
  const heading = el("b", "", "Opening summary…")
  const note = el("p")
  note.role = "status"
  const input = el("textarea")
  input.ariaLabel = "Room summary"
  input.style.maxHeight = "none"
  const send = el("button", "send", "Send")
  const hint = el("div", "hint")
  const help = el("p", "", "Type together or let a separate model summarize the room chat.")
  const write = el("button", "more", "Summarize chat · Enter")
  let seat, draft, editor, opening, selection, sending, visibleText
  const locked = (value = draft) => !!(value?.sentBy || value?.sendUncertain)
  const call = (name, data) => client[name]({ ...seat, ...data }, { location })
  function draw() {
    const sender = draft?.sentBy
    const fixed = locked()
    if (draft)
      heading.textContent = draft.sendUncertain
        ? "Earlier Send unconfirmed. Check the session. Read only."
        : sender
          ? `Sent by ${sender.name}`
          : `Editing · ${draft.editors.map((m) => m.name).join(", ")}`
    note.hidden = !note.textContent
    input.readOnly = !draft || fixed || !!sending
    send.hidden = !input.value || fixed || !!draft?.logged
    send.disabled = input.readOnly || !!draft?.logged || !input.value.trim()
    help.hidden = write.hidden = !draft || fixed || !!input.value
    hint.textContent = fixed
      ? ""
      : `${draft?.logged ? "Edit log · Send off · " : input.value ? "Enter sends · " : ""}Shift+Enter new line · Esc leaves`
  }

  const owner = {
    get memberID() {
      return seat?.memberID
    },
    open: () => call("open"),
    catchUp: client.catchUp && ((draftID, version) => call("catchUp", { draftID, version })),
    snapshot: () => call("snapshot"),
    update(draftID, change, memberID) {
      if (memberID !== seat?.memberID) throw new Error("Your seat changed.")
      return call("update", { draftID, ...change })
    },
    send: (draftID, expectedVersion) => call("send", { draftID, expectedVersion }),
  }

  function display({ summary, text, note: message, move }) {
    draft = summary
    visibleText = text
    if (input.value !== text) {
      const { selectionStart: start, selectionEnd: end, selectionDirection } = input
      input.value = text
      if (move) input.setSelectionRange(move(start, start !== end), move(end), selectionDirection)
    }
    if (message || locked()) sending = false
    note.textContent = message ?? ""
    draw()
  }

  function report(cause) {
    sending = false
    if (cause?.type === "request_expired") return draw()
    note.textContent = "Could not sync the summary. Select Summary to retry."
    draw()
  }

  function remember() {
    const local = editor.unsaved()
    if (local) saved.set(key, { ...local, server: session.server })
    else saved.delete(key)
  }

  let ready = Promise.resolve()
  function flush() {
    draw()
    if (!seat) return
    if (!opening) return editor?.resync()
    opening = false
    const ownerID = seat.memberID
    ready = ready
      .then(async () => {
        const next = await call("open")
        if (ownerID !== seat?.memberID) return
        if (editor && !locked()) {
          if (next.draftID === draft.draftID) editor.apply(next)
          else editor.resync()
          return
        }
        await editor?.stop()
        const local = saved.get(key)
        editor = createDraft(owner, next, display, report, local?.server === session.server ? local : undefined)
        remember()
        editor.resync()
      })
      .catch(report)
  }
  write.onclick = async () => {
    const { draftID, version } = draft
    note.textContent = ""
    write.disabled = true
    write.textContent = "Writing a summary…"
    try {
      const { messages } = await call("snapshot")
      if (!messages.length) {
        note.textContent = "No room chat to summarize yet."
        return
      }
      const insert = await summarize(session, option, messages)
      if (seat && !locked() && draft.draftID === draftID && !input.value) {
        await call("update", { draftID, version, expectedVersion: version, diff: { start: 0, remove: 0, insert } })
        flush()
      }
    } catch {
      note.textContent = "Couldn't write a summary, so nothing was sent."
    } finally {
      draw()
      write.disabled = false
      write.textContent = "Summarize chat · Enter"
    }
  }
  input.onbeforeinput = (event) => {
    if (event.inputType === "insertFromPaste" && event.data && [...event.data].length > 65_536) {
      event.preventDefault()
      note.textContent = "Paste up to 65,536 characters at a time."
      return draw()
    }
    const { selectionStart, selectionEnd } = input
    selection = { start: selectionStart, remove: selectionEnd - selectionStart }
  }
  input.oninput = () => {
    const range = selection
    selection = undefined
    // Chromium can omit clipboard text from beforeinput for textareas.
    if (
      range &&
      input.value.length - visibleText.length + range.remove > 65_536 &&
      [...input.value.slice(range.start, input.selectionStart)].length > 65_536
    ) {
      input.value = visibleText
      input.setSelectionRange(range.start, range.start + range.remove)
      note.textContent = "Paste up to 65,536 characters at a time."
      return draw()
    }
    editor?.change(input.value, input.selectionStart, range)
  }
  send.onclick = () => {
    if (!editor || draft.logged || locked()) return
    sending = true
    draw()
    editor.send()
  }
  input.onkeydown = (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || input.readOnly) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat) return
    if (input.value) send.click()
    else write.click()
  }
  const off = client.events.on("summary", ({ data }) => {
    if (data.room !== room || data.summary.draftID !== draft?.draftID || locked()) return
    editor?.receive(data.summary, data.op)
  })
  return {
    rpc: {
      ...client,
      async join(...args) {
        const joined = await client.join(...args)
        seat = { room, memberID: joined.memberID, secret: joined.secret }
        if (draft && !locked()) opening = true
        if (opening) flush()
        return joined
      },
      snapshot(...args) {
        flush()
        return client.snapshot(...args)
      },
    },
    visible: () => input.parentElement?.hidden === false,
    visit(page) {
      // Desktop can remount the panel when the agent replies. Keep the receipt until a deliberate visit.
      if (!input.parentElement || input.parentElement === page) {
        opening = !draft || !!draft.sentBy
        note.textContent = ""
        if (draft?.logged && !locked()) editor?.retryOrRefresh()
      }
      page.style.cssText = "padding:16px;gap:12px;overflow:auto;overflow-wrap:anywhere"
      page.replaceChildren(heading, note, help, write, input, hint, send)
      flush()
      if (!document.activeElement?.matches(":focus-visible")) input.focus()
    },
    async stop() {
      off()
      await ready
      await editor?.stop()
      if (editor) remember()
      seat = undefined
    },
  }
}
