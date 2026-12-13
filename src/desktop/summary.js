import yjs from "../../vendor/yjs/yjs.cjs" with { type: "text" }
import { parseModel, pickModel, summaryPrompt } from "../summary.ts"
import { el } from "./dom.js"
import { Together } from "./room.js"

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

// Each range is in the coordinates of the base plus the local edits before it.
// Runs map those offsets back to the base or to a later acknowledged insertion.
function sliceRuns(runs, start, end = Infinity) {
  const result = []
  for (const run of runs) {
    const from = Math.max(0, start)
    const length = Math.min(run.length, end) - from
    if (length > 0) result.push({ ...run, offset: run.offset + from, length })
    start -= run.length
    end -= run.length
    if (end <= 0) break
  }
  return result
}

function spliceRuns(runs, edit) {
  const { start, remove, insert } = edit
  const before = sliceRuns(runs, 0, start)
  if (insert) before.push({ source: edit, offset: 0, length: insert.length })
  return before.concat(sliceRuns(runs, start + remove))
}

export function rangeQueue(base) {
  const queue = []
  const initial = [{ offset: 0, length: base.text.length }]
  let runs = initial
  let saved = base.text
  let text = saved

  function change(diff) {
    if (!diff.remove && !diff.insert) return
    queue.push({ ...diff })
    text = replace(text, diff)
  }

  function replace(value, { start, remove, insert }) {
    return value.slice(0, start) + insert + value.slice(start + remove)
  }

  function accept() {
    const edit = queue.shift()
    runs = spliceRuns(runs, edit)
    saved = replace(saved, edit)
  }

  function reject(input) {
    const [failed, ...later] = queue.splice(0)
    let projected = spliceRuns([{ offset: 0, length: saved.length }], failed)
    const restored = saved.slice(failed.start, failed.start + failed.remove)
    let gap = failed.start
    text = saved
    // Replay later ranges without the rejected insertion. Edits at the gap follow the restored text.
    const kept = (from, to) =>
      sliceRuns(projected, from, to).reduce((total, run) => total + (run.source === failed ? 0 : run.length), 0)
    for (const edit of later) {
      const end = edit.start + edit.remove
      const start = kept(0, edit.start) + (edit.start >= gap ? restored.length : 0)
      const crosses = edit.start < gap && end > gap
      const remove = kept(edit.start, end) + (crosses ? restored.length : 0)
      change({ start, remove, insert: crosses ? restored + edit.insert : edit.insert })
      if (crosses) gap = edit.start
      else if (edit.start < gap) gap += edit.insert.length - edit.remove
      projected = spliceRuns(projected, edit)
    }
    input.value = text
  }

  function rebase(edit, latest) {
    const { start, remove, insert } = edit
    const end = start + remove
    const targets = sliceRuns(runs, start, end)
    const left = sliceRuns(runs, start - 1, start)[0]
    const right = sliceRuns(runs, end, end + 1)[0]
    // Keep independent ranges on their original version. Yjs orders concurrent
    // insertions at the same gap by client ID and preserves interior insertions.
    if (runs === initial) return { version: base.version, diff: { start, remove, insert } }
    if (targets.length === 1 && !targets[0].source && !right?.source)
      return { version: base.version, diff: { start: targets[0].offset, remove, insert } }
    if (!remove && left && right && !left.source && sliceRuns(runs, start - 1, start + 1).length === 1)
      return { version: base.version, diff: { start: right.offset, remove, insert } }

    const original = documentFor(base)
    const current = documentFor(latest)
    const position = (run, after) => locate(run, after, original, current)
    // Follow a local insertion. Otherwise stay before the character on the right.
    // Remote insertions split runs and deletions drop them. Carry gaps through the
    // replacement in order so the room never sees half of a replacement.
    let at = left && (left.source || !right) ? position(left, true) : right ? position(right, false) : 0
    let from
    let kept = ""
    for (const run of targets) {
      for (let i = 0; i < run.length; ) {
        const point = { ...run, offset: run.offset + i }
        const id = relative(point, false, original).item
        const item = Y.getItem(current.store, id)
        const size = Math.min(run.length - i, item.id.clock + item.length - id.clock)
        if (!item.deleted) {
          const index = position(point, false)
          if (from !== undefined) kept += latest.text.slice(at, index)
          from ??= index
          at = index + size
        }
        i += size
      }
    }
    original.destroy()
    current.destroy()
    from ??= at
    return { version: latest.version, diff: { start: from, remove: at - from, insert: kept + insert } }
  }

  function relative({ source, offset }, after, original) {
    if (!source)
      return Y.createRelativePositionFromTypeIndex(original.getText("text"), offset + Number(after), after ? -1 : 0)
    return { item: { client: source.client, clock: offset + source.prefix }, tname: "text", assoc: after ? -1 : 0 }
  }

  function locate(run, after, original, current) {
    return Y.createAbsolutePositionFromRelativePosition(relative(run, after, original), current).index
  }

  async function request(latest, member) {
    const edit = queue[0]
    if (!edit.request) {
      const { version, diff } = rebase(edit, latest)
      edit.prefix = diff.insert.length - edit.insert.length
      edit.request = { draftID: base.draftID, version, diff }
    }
    if (edit.request.diff.insert) edit.client = await insertionID(member, edit.request)
    return edit.request
  }

  function render(input, next) {
    if (base.version === next.version && runs === initial) return
    const original = documentFor(base)
    const current = documentFor(next)
    const { selectionStart: start, selectionEnd: end, selectionDirection } = input
    const caret = (index, after) => {
      index = Math.min(index, saved.length)
      const left = sliceRuns(runs, index - 1, index)[0]
      const right = sliceRuns(runs, index, index + 1)[0]
      if (left && (after || left.source || !right)) return locate(left, true, original, current)
      return right ? locate(right, false, original, current) : 0
    }
    const first = caret(start, false)
    input.value = next.text
    input.setSelectionRange(first, start === end ? first : caret(end, true), selectionDirection)
    original.destroy()
    current.destroy()
  }

  return {
    change,
    accept,
    reject,
    request,
    render,
    queue,
    lateText() {
      const late = queue.reduce(spliceRuns, [{ offset: 0, length: saved.length }])
      const pending = late.map(({ source, offset, length }) => source?.insert.slice(offset, offset + length)).join("")
      return text.length - pending.length < saved.length ? text : pending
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
        } else if (!draft || draft.sentBy) break
        else if (receipt) next = receipt
        else if (edit) {
          const request = await edits.request(draft, sender.memberID)
          next =
            request.diff.remove || request.diff.insert
              ? await client.update({ ...sender, ...request }, { location })
              : draft
          edits.accept()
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
      if (edit?.client && edits.queue[0] === edit) {
        const current = documentFor(receipt ?? next)
        if (Y.getState(current.store, edit.client)) edits.accept()
        current.destroy()
      }
      if (next.sentBy || draftID !== next.draftID) {
        receipt = undefined
        if (edits?.queue.length) {
          if (next.sentBy) next = await call("open")
          const late = edits.lateText()
          show(next)
          const insert = next.text && late ? `\n${late}` : late
          for (let from = 0; from < insert.length; ) {
            let end = Math.min(from + 65_536, insert.length)
            if (end < insert.length && !insert.slice(from, end).isWellFormed()) end--
            edits.change({ start: edits.text.length, remove: 0, insert: insert.slice(from, end) })
            from = end
          }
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
  input.oninput = (event) => {
    const caret = input.selectionStart
    const delta = input.value.length - edits.text.length
    const [from, to] = selection ?? [caret - (event.data?.length ?? Math.max(0, delta)), caret - delta]
    selection = undefined
    const start =
      event.inputType === "insertCompositionText" && event.data ? caret - event.data.length : Math.min(from, caret)
    const end = Math.max(to, input.selectionEnd - delta)
    const insert = input.value.slice(start, end + delta)
    edits.change({ start, remove: end - start, insert })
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
