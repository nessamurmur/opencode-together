import { parseModel, pickModel, summaryPrompt } from "../summary.ts"
import { el } from "./dom.js"
import { Together } from "./room.js"

// The terminal's diff imports a top-level await that Desktop's CommonJS bundle cannot load.
function diff(before, after) {
  const a = [...before]
  const b = [...after]
  let left = 0
  let right = 0
  while (left < a.length && a[left] === b[left]) left++
  while (right < Math.min(a.length, b.length) - left && a.at(-1 - right) === b.at(-1 - right)) right++
  const middle = (chars) => chars.slice(left, chars.length - right).join("")
  return { start: a.slice(0, left).join("").length, remove: middle(a).length, insert: middle(b) }
}

function move(before, { start, remove, insert }, offset) {
  if (offset <= start) return offset
  if (offset >= start + remove) return offset + insert.length - remove
  // Two edits can surround the caret. Find unchanged text on either side, as in the terminal.
  for (let size = Math.min(32, remove); size; size--) {
    for (const from of [offset - size, offset]) {
      if (from < start || from + size > start + remove) continue
      const anchor = before.slice(from, from + size)
      const at = insert.indexOf(anchor)
      if (at >= 0 && at === insert.lastIndexOf(anchor)) return start + at + offset - from
    }
  }
  return start + insert.length
}

function merge(input, before, after) {
  if (before === after) return
  const local = input.value
  if (before !== local) {
    const { start, remove, insert } = diff(before, local)
    const remote = diff(before, after)
    const at = move(before, remote, start)
    const end = remove ? Math.max(at, move(before, remote, start + remove)) : at
    after = after.slice(0, at) + insert + after.slice(end)
  }
  const change = diff(local, after)
  const selection = [input.selectionStart, input.selectionEnd].map((offset) => move(local, change, offset))
  input.value = after
  input.setSelectionRange(...selection)
}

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

export function summaryRoom(session, option) {
  const { id: room, location } = session
  const method = Together.methods.say
  const client = session.server.client.rpc({
    ...Together,
    methods: { ...Together.methods, open: method, update: method, send: method },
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
  let seat, draft, receipt, sending, opening, refresh
  const locked = (value = draft) => !!(value?.sentBy || value?.sendUncertain)
  let pending = Promise.resolve()

  // The local draft was editable, and the reply shows it was sent or replaced by a newer draft.
  function movedOn(draft, next, draftID) {
    return !!draft && !locked(draft) && !next.sendUncertain && !!(next.sentBy || next.draftID !== draftID)
  }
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
    send.hidden = !input.value || fixed
    send.disabled = input.readOnly || !input.value.trim()
    help.hidden = write.hidden = !draft || fixed || !!input.value
    hint.textContent = fixed ? "" : `${input.value ? "Enter sends · " : ""}Shift+Enter new line · Esc leaves`
  }

  async function requestNext(draftID, version, text, target) {
    if (opening) {
      opening = false
      return { next: await call("open") }
    }
    if (!draft || locked()) return { stop: "break" }
    if (receipt) return { next: receipt }
    if (target !== text) return { next: await call("update", { draftID, version, diff: diff(text, target) }) }
    if (refresh) {
      refresh = false
      const next = (await call("snapshot")).summary
      if (!next || receipt || (!next.sendUncertain && input.value !== target)) return { stop: "continue" }
      return { next }
    }
    if (sending) {
      const next = await call("send", { draftID, expectedVersion: version })
      sending = false
      if (!next.sentBy) note.textContent = "The draft changed. Review it before sending."
      return { next }
    }
    return { stop: "break" }
  }

  async function recoverSent(error, text, target) {
    if (error?.type !== "draft_sent") throw error
    const next = receipt ?? (await call("snapshot")).summary
    if (!next) throw error
    return { next, base: text ?? target }
  }

  // One pass of the sync loop: ask the server, then fold the reply into the editor.
  async function syncOnce() {
    const { draftID, version, text } = draft ?? {}
    const target = opening && draft && !locked(draft) ? text : input.value
    let base = target
    let next
    try {
      const step = await requestNext(draftID, version, text, target)
      if (step.stop) return step.stop
      next = step.next
    } catch (error) {
      ;({ next, base } = await recoverSent(error, text, target))
    }
    await applyReply(next, base, { draftID, text, target })
    return "continue"
  }

  async function applyReply(next, base, { draftID, text, target }) {
    if (sending && (next.text !== target || locked(next) || next.draftID !== draftID)) {
      sending = false
      note.textContent = "The draft changed. Review it before sending."
    }
    if (movedOn(draft, next, draftID) && input.value !== text) {
      next = await call("open")
      const edit = diff(text, input.value)
      input.value = [next.text, edit.remove ? input.value : edit.insert].filter(Boolean).join("\n")
      note.textContent = "Your edit moved to a new draft."
      refresh = true
    } else merge(input, base, next.text)
    draft = next
    if (locked() || draftID !== next.draftID) receipt = undefined
    if (locked()) note.textContent = ""
    draw()
  }

  async function sync() {
    while (seat) {
      if ((await syncOnce()) === "break") break
    }
  }
  function flush() {
    refresh = true
    draw()
    pending = pending.then(sync).catch(() => {
      sending = false
      note.textContent = "Could not sync the summary. Select Summary to retry."
      draw()
    })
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
  input.oninput = () => {
    note.textContent = ""
    flush()
  }
  send.onclick = () => {
    sending = true
    flush()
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
    if (data.summary.sentBy) receipt = data.summary
    flush()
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
      }
      page.style.cssText = "padding:16px;gap:12px;overflow:auto;overflow-wrap:anywhere"
      page.replaceChildren(heading, note, help, write, input, hint, send)
      flush()
      if (!document.activeElement?.matches(":focus-visible")) input.focus()
    },
    async stop() {
      off()
      await pending
      seat = undefined
    },
  }
}
