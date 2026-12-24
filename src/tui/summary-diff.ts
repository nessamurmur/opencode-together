import type { DraftChange, Summary, SummaryOp, TextDiff } from "../rpc.ts"
import { applyRanges, residual, splitBatches } from "../summary-edits.ts"
import {
  inputRange,
  originalRanges,
  peerEdits,
  type Rollover,
  rebaseEdits,
  rollover,
  throughReply,
} from "../summary-input.ts"
import type { Seat } from "./seat.ts"

export { moveCursor } from "../summary-input.ts"

export type DraftState = {
  summary: Summary
  text: string
  note?: string
  move?: (offset: number, right?: boolean) => number
}

export type UnconfirmedDraft = {
  draftID: string
  version: string
  text: string
  earlier?: UnconfirmedDraft
  copyOnly?: true
}

function recoveryNote(copy?: UnconfirmedDraft) {
  const notes = []
  for (let entry = copy; entry; entry = entry.earlier)
    notes.push(`Could not confirm this earlier edit. Copy what you need: ${entry.text}`)
  return notes.join("\n") || undefined
}

type Write = {
  memberID?: string
  change: DraftChange
  target: string
  seen?: Summary
  uncertain?: boolean
  expired?: boolean
  retry?: { guard: Summary; original: TextDiff[] }
}

function errorType(error: unknown) {
  if (typeof error === "object" && error !== null && "type" in error) return error.type
}

function rejected(error: unknown) {
  const type = errorType(error)
  return type === "rpc.invalid_input" || type === "invalid_update"
}

function request(summary: Summary, edits: TextDiff[], memberID: string | undefined, seq: number): Write {
  const target = applyRanges(summary.text, edits)
  if (target === undefined) throw new Error("Invalid summary edit")
  const change: DraftChange = { version: summary.version, diff: edits.length === 1 ? edits[0] : edits }
  if (memberID && !summary.logged) {
    change.seq = seq
    change.expectedVersion = summary.version
  }
  return { memberID, change, target }
}

type DraftSeat = Pick<Seat, "memberID" | "update" | "send" | "open" | "snapshot" | "catchUp">

// A visit takes ownership of the copies it opens. Closing can add copies
// but cannot clear a later deposit, even if visits end out of order.
export function visitDraft(
  saved: Map<string, UnconfirmedDraft>,
  key: string,
  seat: DraftSeat,
  initial: Summary,
  render: (state: DraftState) => void,
  error: (error: unknown) => void,
) {
  const local = saved.get(key)
  saved.delete(key)
  const editor = createDraft(seat, initial, render, error, local)
  let closing: Promise<void> | undefined
  async function close() {
    await editor.stop()
    const copy = editor.unsaved()
    if (!copy) return
    const other = saved.get(key)
    if (other) {
      // Two unfinished visits cannot decide which revision to write.
      copy.copyOnly = true
      let tail = copy
      while (tail.earlier) tail = tail.earlier
      tail.earlier = other
    }
    saved.set(key, copy)
  }
  return { ...editor, stop: () => (closing ??= close()) }
}

// Desktop and the terminal both use v1. Each batch is relative to the text
// after the previous batch, including the edit whose reply is outstanding.
export function createDraft(
  seat: DraftSeat,
  initial: Summary,
  render: (state: DraftState) => void,
  error: (error: unknown) => void,
  recovery?: UnconfirmedDraft,
) {
  let summary = initial
  let text = initial.text
  let note: string | undefined
  // Equal text can reflect different edits. Count the batches present at
  // Enter so a deletion and retype cannot leak into the following draft.
  let submitted: { text: string; remaining: number } | undefined
  let sent: Summary | undefined
  let pending: Write | undefined
  let queue: TextDiff[][] = []
  let seq = 0
  let committed = initial.version ? undefined : 0
  let minimum = initial.version ? 1 : 0
  const retired = new Set<string>()
  let refused = false
  let rejoined = false
  let refresh = false
  let busy = false
  let saving: Promise<void> | undefined
  let stopped = false
  const ops = new Map<string, SummaryOp>()
  const locked = () => stopped || summary.sentBy || summary.sendUncertain
  const show = (move?: DraftState["move"]) => {
    if (!stopped) render({ summary, text, note, move })
  }
  // A copy shown for manual recovery is still unsaved. Only consume the
  // newest edit when we can retry against its own unchanged draft.
  let copy = recovery
  if (recovery && !locked() && !initial.logged) {
    if (!recovery.copyOnly && recovery.draftID === initial.draftID && recovery.version === initial.version) {
      copy = recovery.earlier
      if (recovery.text !== initial.text) {
        text = recovery.text
        queue = splitBatches([inputRange(initial.text, text)])
      }
    }
    note = recoveryNote(copy)
  }
  show()

  function review() {
    submitted = undefined
    note = "The draft changed. Review it before sending."
  }

  // V1 snapshots omit the log length. Every observed new version advances
  // its lower bound until a sequenced reply supplies an exact count again.
  function advance(next: Summary) {
    if (next.draftID !== summary.draftID) {
      retired.clear()
      minimum = next.version ? 1 : 0
      committed = next.version ? undefined : 0
    } else if (next.version !== summary.version) {
      if (retired.size >= 64) retired.delete(retired.values().next().value as string)
      retired.add(summary.version)
      minimum++
      committed = undefined
    }
  }

  function merge(next: Summary, base = summary.text, anchored?: TextDiff[]) {
    const ranges = anchored ?? (base === summary.text ? peerEdits(summary, next, ops) : undefined)
    advance(next)
    const result = rebaseEdits(base, next.text, queue, ranges)
    if (submitted)
      submitted.remaining = result.local.slice(0, submitted.remaining).filter((batch) => batch.length).length
    queue = result.local.filter((batch) => batch.length)
    text = result.text
    summary = next
    show(result.move)
  }

  async function afterSend() {
    // A cached Send event can outlive both the draft and its retry evidence.
    // Verify that a refused retry really addressed the current draft.
    const receipt = sent && !pending?.uncertain ? sent : (await seat.snapshot()).summary
    if (locked()) return
    if (!receipt) throw new Error("Could not find the shared draft.")
    submitted = undefined
    if (pending?.uncertain && receipt.draftID !== summary.draftID)
      throw new Error("Could not confirm the previous draft. Copy your edits before leaving.")
    pending = undefined
    sent = undefined
    if (receipt.sendUncertain) return merge(receipt)
    let result = rollover(summary, receipt, queue, text, ops)
    if (result.kind === "receipt") {
      queue = []
      note = recoveryNote(copy)
      return merge(receipt)
    }
    const before = text
    const next = await seat.open()
    if (locked()) return
    if (text !== before) result = rollover(summary, receipt, queue, text, ops)
    moveToSuccessor(next, receipt, result)
  }

  function moveToSuccessor(next: Summary, receipt: Summary, result: Rollover) {
    if (result.kind === "recover")
      copy = { draftID: summary.draftID, version: summary.version, text: result.text, earlier: copy, copyOnly: true }
    const late = result.kind === "append" ? result.text : ""
    const insert = next.text && late ? `\n${late}` : late
    const who = receipt.sentBy ? `Sent by ${receipt.sentBy.name}. ` : ""
    note = late ? `${who}Your edit moved to a new draft.` : recoveryNote(copy)
    advance(next)
    summary = next
    ops.clear()
    queue = insert ? splitBatches([{ start: next.text.length, remove: 0, insert }], 32_768) : []
    text = next.text + insert
    refresh = true
    show(() => text.length)
  }

  function hold() {
    if (pending?.expired || (summary.logged && !seat.memberID)) return false
    pending ??= request(summary, queue[0], seat.memberID, seq++)
    if (pending.memberID === seat.memberID) return true
    note = "Seat changed. Copy your edits before reopening the room."
    show()
    return false
  }

  function confirms(work: Write, first?: SummaryOp) {
    return (
      first?.previousVersion === summary.version &&
      first.writer.memberID === work.memberID &&
      first.seq === work.change.seq &&
      applyRanges(summary.text, first.ranges) === work.target
    )
  }

  // Both the first reply and its replay can be lost. A contiguous catch-up
  // can still identify the committed edit, even when another writer typed it too.
  async function confirmed(work: Write, cause: unknown) {
    if (work.seen) return work.seen
    if (!seat.catchUp || !work.memberID || work.change.expectedVersion !== summary.version) throw cause
    const replay = await seat.catchUp(summary.draftID, summary.version)
    if (!("ops" in replay) || replay.draftID !== summary.draftID) throw cause
    const first = replay.ops[0]
    if (!confirms(work, first)) throw cause
    const saved = (await seat.snapshot()).summary
    if (!saved || saved.draftID !== summary.draftID || saved.version !== first.version || saved.text !== work.target)
      throw cause
    // A peer may have sent this version between catch-up and snapshot.
    // Acknowledge just the confirmed write before processing that receipt.
    if (saved.sentBy && !saved.sendUncertain) {
      sent = saved
      work.seen = { ...saved, sentBy: undefined }
    } else work.seen = saved
    return work.seen
  }

  async function write(work: Write) {
    const { draftID } = summary
    const send = () => seat.update(draftID, structuredClone(work.change), work.memberID)
    if (work.seen) return work.seen
    try {
      return await send()
    } catch (cause) {
      if (summary.logged || rejected(cause) || errorType(cause) === "draft_sent") throw cause
      if (work.seen) return work.seen
      const type = errorType(cause)
      if (type && type !== "rpc.internal" && type !== "rpc.unavailable" && type !== "offline") throw cause
      work.uncertain = true
      if (!work.memberID || seat.memberID !== work.memberID) return confirmed(work, cause)
      // The server replays a retained sequence even after Send. Never retry
      // under another seat or turn the rest of the queue into a new request.
      return send().catch((failure) => confirmed(work, failure))
    }
  }

  function reject(work: Write, cause: unknown) {
    pending = undefined
    const edits = Array.isArray(work.change.diff) ? work.change.diff : [work.change.diff]
    const [edit] = edits
    // A correction that already removed the rejected paste still applies to
    // the original selection. Compose it before the next save.
    const count = submitted?.remaining ?? queue.length
    const corrected =
      count > 1 &&
      edit.insert.length > 0 &&
      residual(work.target.length, queue.slice(1, count)).some(
        (range) => range.start <= edit.start && range.start + range.remove >= edit.start + edit.insert.length,
      )
    if (corrected || summary.logged || (!submitted && !queue[1] && [...edit.insert].length > 65_536)) {
      combine()
      if (corrected) return
      refused = true
      throw cause
    }
    if (submitted !== undefined) review()
    else note = "The edit was rejected. Review the restored text."
    queue.shift()
    merge(summary, work.target)
  }

  function acknowledge(work: Write, next: Summary) {
    if (next.draftID !== summary.draftID || typeof next.version !== "string")
      throw new Error("Unexpected summary draft")
    if (work.change.seq === undefined) return
    if (!("seq" in next) && work.seen && peerEdits(work.seen, next, ops)) return
    if (!("seq" in next) || next.seq !== work.change.seq || !("memberID" in next) || next.memberID !== work.memberID)
      throw new Error("Unexpected summary reply")
    if (!("committedVersion" in next) || next.committedVersion === undefined) throw new Error("Missing summary commit")
    return next.committedVersion
  }

  function validCommit(work: Write, next: Summary, count: unknown) {
    if (count === undefined) return true
    if (retired.has(next.version)) return false
    if (count === null) return next.version !== summary.version
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 0xffffffff) return false
    if (work.change.expectedVersion === work.change.version && next.text !== work.target) return false
    const prior = count - Number(next.version !== summary.version)
    return committed === undefined ? prior >= minimum : prior === committed
  }

  async function catchUp(next: Summary) {
    if (!seat.catchUp || summary.logged || peerEdits(summary, next, ops)) return
    const replay = await seat.catchUp(summary.draftID, summary.version)
    if ("ops" in replay && replay.draftID === summary.draftID) for (const op of replay.ops) ops.set(op.version, op)
  }

  // A peer can delete both neighbours of an insertion. The snapshot then
  // has only one gap, but the server still knows the original Yjs positions.
  function originalGaps(work: Write, next: Summary) {
    if (work.retry) {
      if (submitted) review()
      // The condition missed again. Only the expected version changes,
      // never the version that identifies the user's insertion point.
      pending = {
        memberID: seat.memberID,
        target: work.target,
        change: { ...work.change, seq: seq++, expectedVersion: next.version },
        retry: { ...work.retry, guard: next },
      }
      committed = undefined
      return true
    }
    const ranges = peerEdits(summary, next, ops)
    const edits = residual(summary.text.length, queue)
    if (!edits.length) return false
    // The server inserts at the far endpoint of a replacement. A peer
    // deletion can swallow that endpoint just as it can a plain insertion.
    if (
      ranges &&
      !edits.some(({ start, remove, insert }) => {
        const gap = start + remove
        return insert && ranges.some((r) => r.start < gap && gap < r.start + r.remove)
      })
    )
      return false
    // The same applies when replay history has expired. Let the server
    // merge on the original version, without guessing which words survived.
    if (submitted !== undefined) review()
    const size = edits.reduce((total, edit) => total + [...edit.insert].length, 0)
    if (size <= 65_536) queue = [edits]
    pending = request(summary, queue[0], seat.memberID, seq++)
    if (queue.length > 1) pending.retry = { guard: next, original: originalRanges(queue) }
    pending.change.expectedVersion = next.version
    committed = undefined
    return true
  }

  function mergeReply(work: Write, next: Summary, first?: TextDiff) {
    const batch = work.retry
    const ranges =
      first && batch?.original.length ? throughReply(summary, batch.guard, next, work.target, first, ops) : undefined
    merge(next, work.target, ranges)
    if (!batch?.original[1] || sent || !queue.length || submitted?.remaining === 0) return
    // The displayed queue follows the newest text, but the server can
    // place a disjoint paste at its exact pre-deletion gap.
    pending = request(summary, queue[0], seat.memberID, seq++)
    pending.change.version = work.change.version
    pending.change.diff = batch.original[1]
    pending.retry = { guard: next, original: batch.original.slice(1) }
  }

  async function accept(work: Write, next: Summary) {
    const count = acknowledge(work, next)
    if (!validCommit(work, next, count)) throw new Error("Unexpected summary commit")
    if (count === null) await catchUp(next)
    if (locked()) return
    if (count === null && originalGaps(work, next)) return
    pending = undefined
    rejoined = false
    if (summary.logged || work.uncertain) note = undefined
    if (submitted !== undefined && (count === null || next.text !== work.target)) review()
    if (count === null) merge(next)
    else {
      if (submitted) submitted.remaining--
      mergeReply(work, next, queue.shift()?.[0])
    }
    if (typeof count === "number") {
      committed = count
      minimum = count
    }
  }

  function combine(limit = Infinity) {
    const count = submitted?.remaining ?? queue.length
    const edits = residual(summary.text.length, queue.slice(0, count))
    if (edits.reduce((size, edit) => size + edit.insert.length, 0) > limit) return
    queue.splice(0, count, ...(edits.length ? [edits] : []))
    if (submitted) submitted.remaining = edits.length ? 1 : 0
    refused = false
  }

  // stale_base proves refusal. Unlike an expired reply it is safe to
  // replace this request, provided we can follow the actual peer ranges.
  async function rebaseRefusal(cause: unknown) {
    const latest = (await seat.snapshot()).summary
    if (!latest || latest.draftID !== summary.draftID || latest.sentBy || latest.sendUncertain) throw cause
    if (latest.version === summary.version || latest.logged) throw cause
    await catchUp(latest)
    if (!peerEdits(summary, latest, ops)) throw cause
    pending = undefined
    if (submitted) review()
    merge(latest)
    return true
  }

  async function saveEdit() {
    if (!hold() || !pending) return false
    const work = pending
    try {
      const next = await write(work)
      if (!locked()) await accept(work, next)
    } catch (cause) {
      if (locked()) return false
      if (errorType(cause) === "stale_base" && !summary.logged) return rebaseRefusal(cause)
      if (errorType(cause) === "not_member" && !work.uncertain && !rejoined && !summary.logged) {
        rejoined = true
        // The server refused this attempt before writing. A snapshot can
        // reacquire an expired terminal seat, without replaying a lost save.
        await seat.snapshot()
        if (seat.memberID === work.memberID) throw cause
        pending = undefined
        refresh = true
        return true
      }
      if (!rejected(cause)) throw cause
      reject(work, cause)
    }
    return true
  }

  async function read() {
    refresh = false
    const latest = (await seat.snapshot()).summary
    if (locked() || !latest || sent) return
    if (latest.sentBy || latest.draftID !== summary.draftID) {
      sent = latest
      return
    }
    if (queue.length && !latest.sendUncertain && submitted?.remaining !== 0) return
    if (submitted !== undefined && (latest.logged || latest.text !== submitted.text)) review()
    merge(latest)
  }

  async function send() {
    const result = await seat.send(summary.draftID, summary.version).catch((cause) => {
      if (errorType(cause) !== "empty_draft" || !queue.length) throw cause
      // Enter on an empty draft was refused. Save typing after Enter without
      // sending it or waiting for another keystroke.
      submitted = undefined
      error(cause)
    })
    if (!result) return
    if (locked()) return
    if (result.sentBy) sent = result
    else {
      review()
      merge(result)
    }
  }

  async function step() {
    if (sent && !pending) await afterSend()
    else if (queue.length && submitted?.remaining !== 0) {
      if (!pending && queue.length > 1) combine(65_536)
      if (queue.length && submitted?.remaining !== 0) return saveEdit()
    } else if (refresh) await read()
    else if (submitted !== undefined) await send()
    else return false
    return true
  }

  async function save() {
    busy = true
    try {
      while (!locked() && (sent || queue.length || refresh || submitted !== undefined)) {
        try {
          if (!(await step())) break
        } catch (cause) {
          if (errorType(cause) !== "draft_sent") throw cause
          await afterSend()
        }
      }
    } catch (cause) {
      submitted = undefined
      if (pending) {
        pending.uncertain = true
        pending.expired = !summary.logged && errorType(cause) === "request_expired"
        note = summary.logged ? "Save unconfirmed. Ctrl+R to retry." : "Save unconfirmed. Reopen Summary to retry."
        if (pending.expired) note = "Save unconfirmed. Retry expired. Copy your edits before leaving."
        show()
      }
      if (!stopped) error(cause)
    } finally {
      busy = false
    }
  }

  function flush(retry = false) {
    if (!refused && (!pending || retry || !summary.logged) && !busy && !locked()) saving = save()
  }
  const resync = () => {
    refresh = true
    flush()
  }
  return {
    change(next: string, caret?: number, selection?: Pick<TextDiff, "start" | "remove">) {
      if (locked() || (text === next && !selection?.remove)) return
      const edit = inputRange(text, next, caret, selection)
      if (!edit.insert && !edit.remove) return
      queue.push([edit])
      text = next
      if (refused) combine()
      show()
      flush()
    },
    retryOrRefresh() {
      refresh = true
      flush(true)
    },
    send() {
      if (pending?.expired) return show()
      if (summary.logged || refused || submitted !== undefined || locked() || sent) return
      submitted = { text, remaining: queue.length }
      resync()
    },
    receive(next: Summary, op?: SummaryOp) {
      if (next.draftID !== summary.draftID) return
      if (next.sentBy) sent = next
      if (op && op.version === next.version) {
        if (ops.size >= 64) ops.clear()
        ops.set(op.version, op)
        if (
          pending &&
          pending.change.seq !== undefined &&
          op.writer.memberID === pending.memberID &&
          op.seq === pending.change.seq &&
          op.previousVersion === pending.change.expectedVersion &&
          (op.previousVersion !== summary.version || next.text === pending.target)
        )
          pending.seen = next
      }
      resync()
    },
    apply(next: Summary) {
      if (stopped || next.draftID !== summary.draftID) return
      if (next.sendUncertain) {
        submitted = undefined
        sent = undefined
        pending = undefined
        note = undefined
        return merge(next)
      }
      if (next.sentBy) sent = next
      // An open can finish after a newer snapshot. A version we have never
      // seen can still be older. Read changes through the serialized save loop.
      else if (!locked() && !busy && !queue.length && next.version === summary.version) merge(next)
      resync()
    },
    resync,
    unsaved(): UnconfirmedDraft | undefined {
      if (summary.logged || !pending?.uncertain) return copy
      return { draftID: summary.draftID, version: summary.version, text, earlier: copy }
    },
    async stop() {
      await saving
      stopped = true
    },
  }
}
