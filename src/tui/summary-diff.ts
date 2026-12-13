import { createHash } from "node:crypto"
import { createRequire, Module } from "node:module"
import { diff, type Summary, type TextDiff } from "../rpc.ts"
import type { Seat } from "./seat.ts"

// OpenTUI's Solid transform strips the CommonJS exports of files outside node_modules.
function loadYjs(): typeof import("../../vendor/yjs/yjs.cjs") {
  const require = createRequire(import.meta.url)
  const file = require.resolve("../../vendor/yjs/yjs.cjs")
  const cached = require.cache[file]
  if (cached) return cached.exports
  const bundle = new Module(file)
  require.extensions[".js"](bundle, file)
  return bundle.exports
}
let Y: ReturnType<typeof loadYjs>

type Delta = { retain?: number; insert?: string; delete?: number }
type Observable = { observe(fn: (event: { delta: Delta[] }) => void): void }

declare module "../../vendor/yjs/yjs.cjs" {
  function getTypeChildren(
    text: ReturnType<Doc["getText"]>,
  ): { id: { client: number; clock: number }; length: number; deleted: boolean }[]
}

export type DraftState = { summary: Summary; text: string; note?: string; move?: (offset: number) => number }

function document(summary: Summary) {
  Y ??= loadYjs()
  const doc = new Y.Doc()
  if (summary.update) Y.applyUpdate(doc, Buffer.from(summary.update, "base64"))
  return doc
}

export function moveCursor(before: Summary, after: Summary, offset: number) {
  if (!offset || !after.update) return 0
  const caret = { start: offset, end: offset }
  rebase([caret], before, after)
  return caret.end
}

// SharedText assigns one Yjs client ID per request, even when the reply is lost.
function clientID(member: string, version: string, { start, remove, insert }: TextDiff) {
  const request = [member, version, start, remove, insert, null]
  const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex")
  return 2 ** 52 + Number.parseInt(hash.slice(0, 13), 16)
}

// Each local UTF-16 unit owns a gap on its right. Gap zero precedes the first unit.
// A collapsed interval means a teammate already deleted the unit.
type Gap = { start: number; end: number; base?: number }
function gaps(length: number): Gap[] {
  return Array.from({ length: length + 1 }, (_, end) => ({ start: Math.max(0, end - 1), end, base: end }))
}

function insertion(next: Summary, ...clients: number[]) {
  const doc = document(next)
  const points: Gap[] = []
  let offset = 0
  for (const { id, length, deleted } of Y.getTypeChildren(doc.getText("text"))) {
    if (clients.includes(id.client)) {
      for (let i = 0; i < length; i++) {
        const start = deleted ? offset : offset + i
        points[id.clock + i] = { start, end: deleted ? start : start + 1 }
      }
    }
    if (!deleted) offset += length
  }
  doc.destroy()
  return points.length ? points : undefined
}

// Yjs emits positional changes, including separate edits delivered in one snapshot.
// Insertions split a selection. At a shared gap the caret stays with its left neighbor.
function rebase(points: Gap[], before: Summary, after: Summary) {
  const doc = document(before)
  const text = doc.getText("text") as ReturnType<typeof doc.getText> & Observable
  text.observe(({ delta }) => {
    let at = 0
    for (const { retain = 0, delete: remove = 0, insert: value = "" } of delta) {
      at += retain
      const insert = value.length
      if (!remove && !insert) continue
      const shift = (n: number) => n - Math.min(remove, Math.max(0, n - at))
      for (const p of points) {
        p.start = shift(p.start) + (p.start >= at && p.end > at ? insert : 0)
        p.end = shift(p.end) + (p.end > at ? insert : 0)
      }
      at += insert
    }
  })
  Y.applyUpdate(doc, Buffer.from(after.update, "base64"))
  doc.destroy()
}

// Touching unsent ranges compose by position, even if the writer retypes identical text.
function compose(first: TextDiff, edit: TextDiff) {
  const from = edit.start - first.start
  const to = from + edit.remove
  if (to < 0 || from > first.insert.length) return false
  first.start = Math.min(first.start, edit.start)
  first.remove += Math.max(0, -from) + Math.max(0, to - first.insert.length)
  first.insert = first.insert.slice(0, Math.max(0, from)) + edit.insert + first.insert.slice(to)
  return true
}

function errorType(error: unknown) {
  return typeof error === "object" && error !== null && "type" in error ? error.type : undefined
}

export function createDraft(
  seat: Pick<Seat, "update" | "send" | "open" | "snapshot">,
  initial: Summary,
  render: (state: DraftState) => void,
  error: (error: unknown) => void,
  member = () => initial.editors.at(-1)?.memberID ?? "",
) {
  let summary = initial
  let text = initial.text
  // Each range addresses the base plus preceding local operations. Points map the acknowledged prefix.
  let base = initial
  let points: Gap[] = []
  const edits: TextDiff[] = []
  let note: string | undefined
  let submitted: { text: string; last?: TextDiff } | undefined
  let sent: Summary | undefined
  let observed: Summary | undefined
  let refresh = false
  let busy = false
  let saving: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let rejected = false
  let retry: string | undefined
  const show = (move?: DraftState["move"]) => render({ summary, text, note, move })
  show()

  function display(next: Summary, move?: DraftState["move"], suffix = "") {
    const previous = summary
    base = summary = next
    points = []
    text = next.text + suffix
    show(move ?? ((offset) => moveCursor(previous, next, offset)))
  }

  function correction() {
    const [paste, edit] = edits
    if (!edit) return false
    if (compose(paste, edit)) edits.splice(1, 1)
    else {
      // An unrelated edit can save first while the paste still needs correction.
      if (edit.start < paste.start) paste.start += edit.insert.length - edit.remove
      else edit.start += paste.remove - paste.insert.length
      edits.splice(0, 2, edit, paste)
    }
    if (submitted?.last === edit) submitted.last = paste
    rejected = false
    return true
  }

  async function afterSend(uncertain?: string) {
    const receipt = sent ?? (await seat.snapshot()).summary
    if (!receipt) throw new Error("Could not find the shared draft.")
    submitted = undefined
    retry = undefined
    sent = observed = undefined
    note = uncertain ? `Check whether the previous draft included “${uncertain}”.` : undefined
    if (!edits.length) return display(receipt)
    const next = await seat.open()
    // Project only surviving unsent insertions into the new draft, preserving the caret.
    let late = Array<string>(edits.reduce((n, e) => n + e.remove - e.insert.length, text.length))
    for (const { start, remove, insert } of edits)
      late = late.slice(0, start).concat(insert.split(""), late.slice(start + remove))
    const suffix = late.join("")
    const insert = next.text && suffix ? `\n${suffix}` : suffix
    edits.length = 0
    if (insert) edits.push({ start: next.text.length, remove: 0, insert })
    const who = receipt.sentBy ? `Sent by ${receipt.sentBy.name}. ` : ""
    note = `${who}Your edit moved to a new draft.${note ? ` ${note}` : ""}`
    refresh = true
    display(next, (offset) => next.text.length + insert.length - late.slice(offset).join("").length, insert)
  }

  function flush() {
    if (!busy && !closing && !summary.sentBy && !rejected) saving = save()
  }

  function review() {
    submitted = undefined
    note = "The draft changed. Review it before sending."
  }

  function request(edit: TextDiff) {
    const { start, remove, insert } = edit
    // Independent ranges keep their version. At the same gap Yjs puts the lower client ID first.
    const original = points.length ? points[start].base : start
    const selection = points.slice(start + 1, start + remove + 1)
    if (original !== undefined && selection.every((p, i) => p.base === original + i + 1))
      return { version: base.version, diff: { start: original, remove, insert } }

    // A range touching prior typing needs its acknowledged positions. Drop deleted
    // units and retain the gaps between surviving pieces in the same atomic write.
    const at = selection[0]?.start ?? points[start].end
    let end = at
    let keep = ""
    for (const point of selection) {
      keep += summary.text.slice(end, point.start)
      end = point.end
    }
    return { version: summary.version, diff: { start: at, remove: end - at, insert: keep + insert } }
  }

  async function write(edit: TextDiff) {
    const change = request(edit)
    const { version, diff } = change
    const writer = retry ?? member()
    const find = (next: Summary) => insertion(next, clientID(writer, version, diff), clientID(member(), version, diff))
    const snapshot = retry !== undefined && diff.insert ? (sent ?? (await seat.snapshot()).summary) : undefined
    if (snapshot && snapshot.draftID !== summary.draftID) {
      // The old receipt is no longer readable. Never replay a possibly sent request.
      edits.shift()
      return afterSend(observed && find(observed) ? undefined : edit.insert)
    }
    const inserted = snapshot && find(snapshot)
    retry = member()
    let result = snapshot && inserted ? snapshot : summary
    if (!inserted && (diff.remove || diff.insert)) result = await seat.update(summary.draftID, change)
    retry = undefined
    edits.shift()
    if (submitted?.last === edit) {
      submitted.last = undefined
      if (submitted.text !== result.text) review()
    }
    if (result.sentBy) sent = result
    if (sent) return afterSend()
    if (!edits.length && text === result.text) return display(result)
    if (!points.length) points = gaps(base.text.length)
    rebase(points, summary, result)
    const { start, remove, insert } = edit
    points[start].base = undefined
    const added = insert && (inserted ?? find(result))?.slice(-insert.length)
    points = [...points.slice(0, start + 1), ...(added || []), ...points.slice(start + remove + 1)]
    const mapped = points
    if (!edits.length) display(result, (offset) => mapped[offset].end)
    else summary = result
  }

  async function save() {
    busy = true
    try {
      while (!summary.sentBy) {
        const { draftID, version } = summary
        const edit = !submitted || submitted.last ? edits[0] : undefined
        const retrying = retry !== undefined
        try {
          if (sent && !retrying) {
            await afterSend()
          } else if (edit) {
            await write(edit)
          } else if (refresh) {
            refresh = false
            const latest = (await seat.snapshot()).summary
            if (!latest || sent || submitted?.last || (!submitted && edits.length)) continue
            if (latest.sentBy) {
              sent = latest
              continue
            }
            if (submitted !== undefined && (latest.text !== submitted.text || latest.draftID !== draftID)) review()
            if (!edits.length) display(latest)
          } else if (submitted !== undefined) {
            const result = await seat.send(draftID, version)
            if (result.sentBy) {
              sent = result
              continue
            }
            review()
            if (!edits.length) display(result)
          } else break
        } catch (cause) {
          const type = errorType(cause)
          if (type === "draft_sent") {
            await afterSend()
          } else if (edit && (type === "rpc.invalid_input" || type === "invalid_update")) {
            retry = undefined
            if (submitted?.last === edit) submitted = undefined
            if (correction()) continue
            rejected = true
            throw cause
          } else if (retrying || retry === undefined || type === "version_mismatch") throw cause
        }
      }
    } catch (cause) {
      submitted = undefined
      error(cause)
    } finally {
      busy = false
    }
  }

  const resync = () => {
    refresh = true
    flush()
  }
  async function close() {
    await saving
    if (edits.length && !rejected) await save()
  }
  return {
    change(next: string, cursor?: number, range?: TextDiff) {
      if (closing || summary.sentBy || (!range && text === next)) return
      // Only the boundary for a single native action (e.g. undo) may lack an explicit range.
      const edit = range ?? diff(text, next)
      if (!range && cursor !== undefined && !edit.insert && cursor < edit.start) edit.start = cursor
      text = next
      const last = edits.at(-1)
      if (!last || last === edits[0] || last === submitted?.last || !compose(last, edit)) edits.push(edit)
      if (rejected) correction()
      show()
      flush()
    },
    send() {
      if (submitted !== undefined || closing || summary.sentBy || sent || rejected) return
      submitted = { text, last: edits.at(-1) }
      resync()
    },
    receive(next: Summary) {
      if (next.draftID !== summary.draftID) return
      observed = next
      if (next.sentBy) sent = next
      resync()
    },
    resync,
    pending: () => edits.length > 0,
    resume(owner: typeof seat) {
      seat = owner
      closing = undefined
      resync()
    },
    stop() {
      closing ??= close()
      return closing
    },
  }
}
