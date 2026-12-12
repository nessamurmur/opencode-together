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

function merge(input, before, after) {
  if (before === after) return
  if (before !== input.value) {
    const [a, b] = [diff(before, input.value), diff(before, after)].sort((x, y) => x.start - y.start)
    const end = a.start + a.remove
    const tail = before.slice(Math.max(end, b.start + b.remove))
    after = before.slice(0, a.start) + a.insert + before.slice(end, b.start) + b.insert + tail
  }
  const { start, remove, insert } = diff(input.value, after)
  input.setRangeText(insert, start, start + remove, "preserve")
}

export function summaryRoom(session) {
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
  input.placeholder = "Type together"
  let seat, draft, receipt
  let sending = false
  let pending = Promise.resolve()
  let opening = false
  let refresh = false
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
    hint.textContent = sender ? "" : `${input.value ? "Enter sends · " : ""}Shift+Enter new line · Esc leaves`
  }

  async function sync() {
    while (seat) {
      const { draftID, version, text } = draft ?? {}
      const target = opening && draft && !draft.sentBy ? text : input.value
      let next
      try {
        if (opening) {
          opening = false
          refresh = true
          next = await call("open")
        } else if (!draft || draft.sentBy) break
        else if (receipt) next = receipt
        else if (target !== text) next = await call("update", { draftID, version, diff: diff(text, target) })
        else if (refresh) {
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
      } else merge(input, target, next.text)
      draft = next
      if (draft.sentBy || draftID !== next.draftID) receipt = undefined
      if (draft.sentBy) note.textContent = ""
      draw()
    }
  }
  function flush() {
    draw()
    pending = pending.then(sync).catch(() => {
      sending = false
      note.textContent = "Could not sync the summary. Select Summary to retry."
      draw()
    })
  }
  input.oninput = () => {
    note.textContent = ""
    flush()
  }
  send.onclick = () => {
    sending = true
    refresh = true
    flush()
  }
  input.onkeydown = (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || input.readOnly) return
    event.preventDefault()
    event.stopPropagation()
    send.click()
  }
  const off = client.events.on("summary", ({ data }) => {
    if (data.room !== room || data.summary.draftID !== draft?.draftID || draft.sentBy) return
    if (data.summary.sentBy) receipt = data.summary
    refresh = true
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
        refresh = true
        flush()
        return client.snapshot(...args)
      },
    },
    visit(page) {
      page.style.cssText = "padding:16px;gap:12px;overflow:auto;overflow-wrap:anywhere"
      page.replaceChildren(heading, note, input, hint, send)
      opening = !draft || !!draft.sentBy
      refresh = true
      note.textContent = ""
      flush()
      input.focus()
    },
    async stop() {
      off()
      await pending
      seat = undefined
    },
  }
}
