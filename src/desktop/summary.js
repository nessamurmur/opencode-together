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

const words = new Intl.Segmenter("en", { granularity: "word" })

function boundaries(text) {
  const edges = new Set([text.length])
  for (const { index } of words.segment(text)) edges.add(index)
  return edges
}

function uniqueAnchor(insert, edges, start, anchor) {
  let match = -1
  for (let at = insert.indexOf(anchor); at >= 0; at = insert.indexOf(anchor, at + 1)) {
    if (!edges.has(start + at) || !edges.has(start + at + anchor.length)) continue
    if (match >= 0) return -1
    match = at
  }
  return match
}

function move(before, { start, remove, insert }, offset) {
  if (offset <= start) return offset
  if (offset >= start + remove) return offset + insert.length - remove
  const source = boundaries(before)
  const target = boundaries(before.slice(0, start) + insert + before.slice(start + remove))
  let left = offset
  let right = offset
  while (!source.has(left)) left--
  while (!source.has(right)) right++
  for (let size = Math.min(32, remove); size >= 0; size--) {
    for (const [from, to] of [
      [left - size, right],
      [left, right + size],
    ]) {
      if (from < start || to > start + remove || !source.has(from) || !source.has(to)) continue
      const anchor = before.slice(from, to)
      if (!anchor.trim()) continue
      const at = uniqueAnchor(insert, target, start, anchor)
      if (at >= 0) return start + at + offset - from
    }
  }
  return start + insert.length
}

function merge(input, before, after, edits) {
  if (before === after) return
  const local = input.value
  // A single diff across separate inputs would replace the teammate's text between them.
  for (const value of edits.length ? edits : [local]) {
    if (before === value) continue
    const { start, remove, insert } = diff(before, value)
    const remote = diff(before, after)
    const at = move(before, remote, start)
    const end = remove ? Math.max(at, move(before, remote, start + remove)) : at
    after = after.slice(0, at) + insert + after.slice(end)
    before = value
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
  let seat, draft, receipt, sending, opening, refresh, typing
  let pending = Promise.resolve()
  const call = (name, data) => client[name]({ ...seat, ...data }, { location })
  function draw() {
    const sender = draft?.sentBy
    if (draft)
      heading.textContent = sender
        ? `Sent by ${sender.name}`
        : `Editing · ${draft.editors.map((m) => m.name).join(", ")}`
    note.hidden = !note.textContent
    input.readOnly = !draft || !!sender || sending
    send.hidden = !input.value || !!sender
    send.disabled = input.readOnly || !input.value.trim()
    help.hidden = write.hidden = !draft || !!input.value
    hint.textContent = sender ? "" : `${input.value ? "Enter sends · " : ""}Shift+Enter new line · Esc leaves`
  }

  async function sync() {
    while (seat) {
      const { draftID, version, text } = draft ?? {}
      const target = opening && draft && !draft.sentBy ? text : input.value
      const edits = []
      let next
      try {
        if (opening) {
          opening = false
          next = await call("open")
        } else if (!draft || draft.sentBy) break
        else if (receipt) next = receipt
        else if (target !== text) {
          typing = edits
          next = await call("update", { draftID, version, diff: diff(text, target) })
        } else if (refresh) {
          refresh = false
          next = (await call("snapshot")).summary
          if (receipt || input.value !== target) continue
        } else if (sending) {
          next = await call("send", { draftID, expectedVersion: version })
          sending = false
          if (!next.sentBy) note.textContent = "The draft changed. Review it before sending."
        } else break
      } catch (error) {
        if (error.type !== "draft_sent") throw error
        next = receipt ?? (await call("snapshot")).summary
      } finally {
        typing = undefined
      }
      if (sending && (next.text !== target || next.sentBy || next.draftID !== draftID)) {
        sending = false
        note.textContent = "The draft changed. Review it before sending."
      }
      if (draft && !draft.sentBy && (next.sentBy || next.draftID !== draftID) && input.value !== text) {
        next = await call("open")
        const edit = diff(text, input.value)
        input.value = [next.text, edit.remove ? input.value : edit.insert].filter(Boolean).join("\n")
        note.textContent = "Your edit moved to a new draft."
        refresh = true
      } else merge(input, target, next.text, edits)
      draft = next
      if (draft.sentBy || draftID !== next.draftID) receipt = undefined
      if (draft.sentBy) note.textContent = ""
      draw()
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
      if (seat && !draft.sentBy && draft.draftID === draftID && !input.value) {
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
    typing?.push(input.value)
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
    if (data.room !== room || data.summary.draftID !== draft?.draftID || draft.sentBy) return
    if (data.summary.sentBy) receipt = data.summary
    flush()
  })
  return {
    rpc: {
      ...client,
      async join(...args) {
        const joined = await client.join(...args)
        seat = { room, memberID: joined.memberID, secret: joined.secret }
        if (draft && !draft.sentBy) opening = true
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
