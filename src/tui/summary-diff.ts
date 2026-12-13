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

type Position = { item: { client: number; clock: number } | null; assoc: number }

declare module "../../vendor/yjs/yjs.cjs" {
  function getTypeChildren(
    text: ReturnType<Doc["getText"]>,
  ): { id: { client: number }; length: number; deleted: boolean }[]
  function createRelativePositionFromTypeIndex(text: ReturnType<Doc["getText"]>, index: number, assoc: number): Position
  function createAbsolutePositionFromRelativePosition(position: Position, doc: Doc): { index: number } | null
}

export type DraftState = { summary: Summary; text: string; note?: string; move?: (offset: number) => number }

function document(summary: Summary) {
  Y ??= loadYjs()
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Buffer.from(summary.update, "base64"))
  return doc
}

export function moveCursor(before: Summary, after: Summary, offset: number) {
  if (!offset) return 0
  if (!before.update || !after.update) {
    const { start, remove, insert } = diff(before.text, after.text)
    return offset <= start ? offset : start + insert.length + Math.max(0, offset - start - remove)
  }
  const doc = document(before)
  const cursor = Y.createRelativePositionFromTypeIndex(doc.getText("text"), offset, -1)
  Y.applyUpdate(doc, Buffer.from(after.update, "base64"))
  const result = Y.createAbsolutePositionFromRelativePosition(cursor, doc)
  doc.destroy()
  return result?.index ?? 0
}

// SharedText assigns one Yjs client ID per request, even if the reply never reaches this seat.
function insertion(member: string, version: string, { start, remove, insert }: TextDiff, result: Summary) {
  if (!insert || !result.update) return
  const request = [member, version, start, remove, insert, null]
  const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex")
  const client = 2 ** 52 + Number.parseInt(hash.slice(0, 13), 16)
  const doc = document(result)
  const runs: Run[] = []
  let offset = 0
  for (const { id, length, deleted } of Y.getTypeChildren(doc.getText("text"))) {
    if (id.client === client) runs.push({ source: result, start: offset, length, deleted })
    if (!deleted) offset += length
  }
  doc.destroy()
  return runs.length ? runs : undefined
}

// Keep each run on the snapshot where the writer saw it. A reply can contain unrelated edits.
type Run = {
  source: Summary
  start: number
  length: number
  deleted?: boolean
  gap?: { version: string; start: number }
}
const position = (run: Run, offset = run.length) => run.start + (run.deleted ? 0 : offset)

// The empty first run owns the gap before the first character.
function split(runs: Run[], offset: number) {
  for (let i = 1; i < runs.length; i++) {
    if (!offset) return i
    const run = runs[i]
    if (offset < run.length) {
      runs.splice(i + 1, 0, { ...run, start: position(run, offset), length: run.length - offset })
      run.length = offset
      run.gap = undefined
      return i + 1
    }
    offset -= run.length
  }
  return runs.length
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
  let local = text
  let runs: Run[] = []
  const edits: TextDiff[] = []
  let note: string | undefined
  let submitted: { text: string; last?: TextDiff } | undefined
  let sent: Summary | undefined
  let refresh = false
  let busy = false
  let saving: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let rejected = false
  let retry: string | undefined
  const show = (move?: DraftState["move"]) => render({ summary, text, note, move })
  show()

  function reset(next: Summary) {
    summary = next
    runs = [{ source: next, start: 0, length: 0 }]
    if (next.text) runs.push({ source: next, start: 0, length: next.text.length })
    local = next.text
    retry = undefined
    rejected = false
  }
  reset(initial)

  function display(next: Summary) {
    const previous = runs
    reset(next)
    text = next.text
    show((offset) => {
      for (const run of previous) {
        if (offset <= run.length) return moveCursor(run.source, next, position(run, offset))
        offset -= run.length
      }
      return 0
    })
  }

  function correct() {
    edits.length = 0
    rejected = false
    const target = submitted?.text ?? text
    if (local !== target) edits.push(diff(local, target))
    if (submitted) submitted.last = edits.at(-1)
    if (target !== text) edits.push(diff(target, text))
  }

  async function afterSend() {
    const receipt = sent ?? (await seat.snapshot()).summary
    if (!receipt) throw new Error("Could not find the shared draft.")
    submitted = undefined
    if (text === local) {
      note = undefined
      edits.length = 0
      display(receipt)
      return
    }
    const next = await seat.open()
    const edit = diff(local, text)
    const late = edit.remove ? text : edit.insert
    text = next.text && late ? `${next.text}\n${late}` : next.text || late
    const who = receipt.sentBy ? `Sent by ${receipt.sentBy.name}. ` : ""
    note = `${who}Your edit moved to a new draft.`
    reset(next)
    correct()
    sent = undefined
    refresh = true
    show()
  }

  function flush() {
    if (!busy && !closing && !summary.sentBy && !rejected) saving = save()
  }

  function review() {
    submitted = undefined
    note = "The draft changed. Review it before sending."
  }

  async function write(edit: TextDiff) {
    const first = split(runs, edit.start)
    const end = edit.remove ? split(runs, edit.start + edit.remove) : first
    // A replacement spanning versions must save its insertion at the end gap before deleting anything.
    const insertFirst = edit.insert && edit.remove && (end > first + 1 || runs[end - 1].gap)
    const at = insertFirst ? end : first
    const left = runs[at - 1]
    const right = runs[at]
    const consumed = edit.remove && !insertFirst ? right.length : 0
    const { version, start } = consumed
      ? { version: right.source.version, start: right.start }
      : (left.gap ?? { version: left.source.version, start: position(left) })
    const remove = consumed && !right.deleted ? consumed : 0
    const insert = edit.insert
    const range = { start, remove, insert }
    let result: Summary | undefined
    let inserted: Run[] | undefined
    if (retry !== undefined && insert) {
      const snapshot = sent ?? (await seat.snapshot()).summary
      if (snapshot?.draftID === summary.draftID) {
        inserted = insertion(retry, version, range, snapshot) ?? insertion(member(), version, range, snapshot)
        if (inserted) result = snapshot
      }
    }
    if (!result) {
      const writer = member()
      retry = writer
      result = remove || insert ? await seat.update(summary.draftID, { version, diff: range }) : summary
      if (insert && (result.text !== text || edits.length > 1))
        inserted = insertion(writer, version, range, result) ?? insertion(member(), version, range, result)
    }
    retry = undefined
    const offset = insertFirst ? edit.start + edit.remove : edit.start
    local = local.slice(0, offset) + insert + local.slice(offset + consumed)
    if (result.sentBy) {
      sent = result
      return afterSend()
    }
    summary = result
    if (insert) inserted ??= [{ source: result, start, length: insert.length }]
    left.gap = {
      version: result.version,
      start: inserted?.[0].start ?? moveCursor(left.source, result, position(left)),
    }
    runs.splice(at, consumed ? 1 : 0, ...(inserted ?? []))
    edit.insert = ""
    edit.remove -= consumed
    if (!edit.remove) {
      edits.shift()
      if (submitted?.last === edit) {
        submitted.last = undefined
        if (submitted.text !== result.text) review()
      }
    }
    if (!edits.length) display(result)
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
            if (edits.length > 1) {
              if (submitted?.last === edit) submitted = undefined
              correct()
              continue
            }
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
    change(next: string, cursor?: number) {
      if (closing || summary.sentBy || text === next) return
      const edit = diff(text, next)
      if (cursor !== undefined && cursor < edit.start + edit.insert.length && cursor >= edit.insert.length) {
        const start = cursor - edit.insert.length
        if (text.slice(start + edit.remove) === next.slice(cursor)) {
          edit.start = start
          edit.insert = next.slice(start, cursor)
        }
      }
      text = next
      if (rejected) correct()
      else edits.push(edit)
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
