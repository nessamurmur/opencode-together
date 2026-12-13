import yjs from "../../vendor/yjs/yjs.cjs" with { type: "text" }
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

// Desktop loads one CommonJS bundle. Keep the pinned vendor file intact and load it only in the editor.
let Y
function documentFor(summary) {
  if (!Y) {
    const library = {}
    Function("module", "globalThis", yjs)(library, {})
    Y = library.exports
  }
  const doc = new Y.Doc()
  Y.applyUpdate(
    doc,
    Uint8Array.from(atob(summary.update), (c) => c.charCodeAt(0)),
  )
  return doc
}

// Match SharedText's insertion ID so even a lost reply can be recognized after a seat change.
async function insertionID(member, { version, diff: { start, remove, insert } }) {
  const key = JSON.stringify([member, version, start, remove, insert, null])
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
  return 2 ** 52 + Number(new DataView(digest).getBigUint64(0) >> 12n)
}

export function rangeQueue(base) {
  let doc
  const queue = []
  const deletedBefore = new Map()
  let chars = Array.from({ length: base.text.length }, (_, index) => ({ index }))
  let text = base.text

  function position({ source, index }, after = false) {
    return source
      ? { item: { client: source.client, clock: index }, tname: "text", assoc: after ? -1 : 0 }
      : Y.createRelativePositionFromTypeIndex(doc.getText("text"), index + Number(after), after ? -1 : 0)
  }

  function change({ start, remove, insert }) {
    const end = start + remove
    const left = chars[start - 1]
    const right = chars[end]
    let replacement
    if (insert && (!remove || right?.source)) {
      const deleted = deletedBefore.get(right)
      const after = !remove && !!left && (!!left.source || (!right && !deleted))
      const anchor = after ? left : right?.source ? right : (deleted ?? right)
      replacement = { anchor, after, remove: 0, insert }
      queue.push(replacement)
    }
    if (!insert && chars[start]?.source) deletedBefore.set(right, chars[start])
    for (let to = end; to > start; ) {
      let from = to - 1
      while (
        from > start &&
        chars[from - 1].source === chars[from].source &&
        chars[from - 1].index + 1 === chars[from].index
      )
        from--
      const edit = { anchor: chars[from], after: false, remove: to - from, insert: replacement ? "" : insert }
      queue.push(edit)
      replacement ??= edit
      to = from
    }
    const added = Array.from({ length: insert.length }, (_, index) => ({ source: replacement, index }))
    chars = chars.slice(0, start).concat(added, chars.slice(end))
    text = text.slice(0, start) + insert + text.slice(end)
  }

  function reject(input) {
    const failed = queue.shift()
    deletedBefore.clear()
    const kept = []
    let corrected = ""
    for (const [i, char] of chars.entries()) {
      if (char.source === failed) continue
      kept.push(char)
      corrected += text[i]
    }
    for (const edit of queue) {
      if (edit.anchor?.source !== failed) continue
      edit.anchor = failed.anchor
      edit.after = failed.after
      edit.remove = failed.remove
    }
    chars = kept
    input.value = text = corrected
  }

  function requests({ anchor, after, remove, insert }, latest) {
    const { draftID, version } = base
    if (!anchor?.source) {
      const start = (anchor?.index ?? 0) + Number(after)
      return [{ draftID, version, diff: { start, remove, insert } }]
    }

    const current = documentFor(latest)
    const locate = (index, end) =>
      Y.createAbsolutePositionFromRelativePosition(position({ ...anchor, index }, end), current).index
    const ranges = []
    // A teammate can insert between two characters of our unacknowledged paste.
    const end = anchor.index + remove
    for (let clock = anchor.index; clock < end; ) {
      const item = Y.getItem(current.store, { client: anchor.source.client, clock })
      const to = Math.min(end, item.id.clock + item.length)
      if (!item.deleted) ranges.push({ start: locate(clock, false), remove: to - clock, insert: "" })
      clock = to
    }
    const at = remove ? locate(end - 1, true) : locate(anchor.index, after)
    const last = ranges.at(-1)
    if (!last || last.start + last.remove !== at) ranges.push({ start: at, remove: 0, insert })
    else last.insert = insert
    current.destroy()
    return ranges.reverse().map((diff) => ({ draftID, version: latest.version, diff }))
  }

  async function request(latest, member) {
    const edit = queue[0]
    if (!edit.request) {
      const [first, ...rest] = requests(edit, latest)
      edit.request = first
      queue.splice(1, 0, ...rest.map((request) => ({ request })))
    }
    if (edit.insert) edit.client = await insertionID(member, edit.request)
    return edit.request
  }

  function render(input, next) {
    if (base.version === next.version && text === next.text) return
    doc = documentFor(base)
    const { selectionStart: start, selectionEnd: end, selectionDirection } = input
    const caret = (index, after) => {
      if (!chars.length) return 0
      index = Math.min(index, chars.length)
      if (index === chars.length || (index && (after || chars[index - 1].source)))
        return position(chars[index - 1], true)
      return position(chars[index])
    }
    const first = caret(start, false)
    const last = start === end ? first : caret(end, true)
    Y.applyUpdate(
      doc,
      Uint8Array.from(atob(next.update), (c) => c.charCodeAt(0)),
    )
    const offset = (relative) => (relative ? Y.createAbsolutePositionFromRelativePosition(relative, doc).index : 0)
    input.value = next.text
    input.setSelectionRange(offset(first), offset(last), selectionDirection)
    doc.destroy()
  }

  return {
    change,
    reject,
    request,
    render,
    queue,
    lateText() {
      if (queue.some((item) => item.remove)) return text
      const pending = new Set(queue)
      return chars
        .filter(({ source }) => pending.has(source))
        .map(({ source, index }) => source.insert[index])
        .join("")
    },
    get text() {
      return text
    },
  }
}

const unfinished = new Map()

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
  const key = session.key ?? room
  let edits, selection
  let pending = Promise.resolve(unfinished.get(key)).then((saved) => {
    if (!saved) return
    ;({ draft, edits } = saved)
    input.value = edits.text
    opening = true
    if (seat) flush()
    draw()
  })
  unfinished.delete(key)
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

  function show(next) {
    if (draft?.draftID === next.draftID) edits.render(input, next)
    else input.value = next.text
    draft = next
    edits = rangeQueue(next)
    draw()
  }

  async function sync() {
    while (seat) {
      const { draftID, version } = draft ?? {}
      const sender = seat
      const edit = edits?.queue[0]
      let next
      try {
        if (opening) {
          next = await call("open")
          opening = seat !== sender
          if (edit?.client) {
            const current = documentFor(next)
            if (Y.getState(current.store, edit.client)) edits.queue.shift()
            current.destroy()
          }
        } else if (!draft || draft.sentBy) break
        else if (receipt) next = receipt
        else if (edit) {
          const request = await edits.request(draft, sender.memberID)
          next = await client.update({ ...sender, ...request }, { location })
          edits.queue.shift()
        } else if (refresh) {
          refresh = false
          next = (await call("snapshot")).summary
          if (receipt || edits.queue.length) continue
        } else if (sending) {
          next = await call("send", { draftID, expectedVersion: version })
          sending = false
          if (!next.sentBy) note.textContent = "The draft changed. Review it before sending."
        } else break
      } catch (error) {
        if (error.type === "not_member" && seat === sender) seat = undefined
        if (edit && (error.type === "invalid_update" || error.type === "rpc.invalid_input")) {
          edits.reject(input)
          if (!edits.queue.length) {
            input.value = draft.text
            edits = rangeQueue(draft)
          }
          note.textContent = "The room rejected that edit."
          draw()
          continue
        }
        if (error.type !== "draft_sent") throw error
        next = receipt ?? (await call("snapshot")).summary
      }
      if (next.sentBy || draftID !== next.draftID) {
        receipt = undefined
        if (edits?.queue.length) {
          if (next.sentBy) next = await call("open")
          const late = edits.lateText()
          show(next)
          const insert = next.text && late ? `\n${late}` : late
          edits.change({ start: next.text.length, remove: 0, insert })
          input.value = edits.text
          sending = false
          note.textContent = "Your edit moved to a new draft."
          continue
        }
      } else if (edits.queue.length) {
        draft = next
        continue
      }
      if (sending && (next.text !== input.value || next.sentBy || next.draftID !== draftID)) {
        sending = false
        note.textContent = "The draft changed. Review it before sending."
      }
      if (next.sentBy) note.textContent = ""
      show(next)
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
  input.onbeforeinput = (event) => {
    selection = [input.selectionStart, input.selectionEnd]
    if (event.data?.length > 65_536) {
      event.preventDefault()
      selection = undefined
      note.textContent = "Paste up to 65,536 characters at a time."
      draw()
    }
  }
  input.oninput = () => {
    const before = edits.text
    let change
    if (selection) {
      const [start, end] = selection
      if (input.value.length < before.length && input.selectionStart <= start) {
        const at = input.selectionStart
        const remove = before.length - input.value.length
        if (before.slice(0, at) + before.slice(at + remove) === input.value) change = { start: at, remove, insert: "" }
      }
      const insert = input.value.slice(start, input.selectionStart)
      if (before.slice(0, start) + insert + before.slice(end) === input.value)
        change = { start, remove: end - start, insert }
      selection = undefined
    }
    if (before !== input.value) edits.change(change ?? diff(before, input.value))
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
    settled: () => pending,
    visible: () => input.parentElement?.hidden === false,
    visit(page) {
      // Desktop can remount the panel when the agent replies. Keep the receipt until a deliberate visit.
      if (!input.parentElement || input.parentElement === page) {
        opening ||= !draft || !!draft.sentBy
        note.textContent = ""
      }
      page.style.cssText = "padding:16px;gap:12px;overflow:auto;overflow-wrap:anywhere"
      page.replaceChildren(heading, note, help, write, input, hint, send)
      flush()
      if (!document.activeElement?.matches(":focus-visible")) input.focus()
    },
    async stop() {
      off()
      if (edits?.queue.length) flush()
      const saving = pending.then(() => {
        seat = undefined
        if (edits?.queue.length) return { draft, edits }
        if (unfinished.get(key) === saving) unfinished.delete(key)
      })
      unfinished.set(key, saving)
      await saving
    },
  }
}
