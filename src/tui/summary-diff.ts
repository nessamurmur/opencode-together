import { diff, type Summary } from "../rpc.ts"
import type { Seat } from "./seat.ts"

export type DraftState = { summary: Summary; text: string; note?: string }

export function moveCursor(before: string, after: string, offset: number) {
  const { start, remove, insert } = diff(before, after)
  if (offset <= start) return offset
  if (offset < start + remove) {
    // A snapshot can change both sides of the caret. Locate the unchanged text between those edits.
    for (let size = Math.min(32, remove); size > 0; size--) {
      for (const from of [offset - size, offset]) {
        if (from < start || from + size > start + remove) continue
        const anchor = before.slice(from, from + size)
        const at = insert.indexOf(anchor)
        if (at >= 0 && at === insert.lastIndexOf(anchor)) return start + at + offset - from
      }
    }
  }
  return start + insert.length + Math.max(0, offset - start - remove)
}

function merge(before: string, remote: string, local: string) {
  if (local === before) return remote
  if (remote === before) return local
  const edit = diff(before, local)
  if (!edit.remove) {
    const at = moveCursor(before, remote, edit.start)
    return remote.slice(0, at) + edit.insert + remote.slice(at)
  }
  const [a, b] = [edit, diff(before, remote)].sort((a, b) => a.start - b.start)
  const end = a.start + a.remove
  return (
    before.slice(0, a.start) +
    a.insert +
    before.slice(end, b.start) +
    b.insert +
    before.slice(Math.max(end, b.start + b.remove))
  )
}

function errorType(error: unknown) {
  if (typeof error === "object" && error !== null && "type" in error) return error.type
}

export function createDraft(
  seat: Pick<Seat, "memberID" | "update" | "send" | "open" | "snapshot">,
  initial: Summary,
  render: (state: DraftState) => void,
  error: (error: unknown) => void,
) {
  let summary = initial
  let text = initial.text
  let note: string | undefined
  let submitted: string | undefined
  let sent: Summary | undefined
  let pending: { target: string; memberID: string } | undefined
  let refresh = false
  let busy = false
  let saving: Promise<void> | undefined
  let stopped = false
  const locked = () => stopped || summary.sentBy || summary.sendUncertain
  const show = () => {
    if (!stopped) render({ summary, text, note })
  }
  show()

  async function afterSend() {
    const receipt = sent ?? (await seat.snapshot()).summary
    if (stopped) return
    if (!receipt) throw new Error("Could not find the shared draft.")
    if (receipt.sendUncertain || text === summary.text) {
      submitted = undefined
      text = merge(summary.text, receipt.text, text)
      summary = receipt
      note = undefined
      return
    }
    const next = await seat.open()
    submitted = undefined
    const edit = diff(summary.text, text)
    const late = edit.remove ? text : edit.insert
    text = next.text && late ? `${next.text}\n${late}` : next.text || late
    const who = receipt.sentBy ? `Sent by ${receipt.sentBy.name}. ` : ""
    note = `${who}Your edit moved to a new draft.`
    summary = next
    sent = undefined
    refresh = true
  }

  function flush(retry = false) {
    if ((!pending || retry) && !busy && !locked()) saving = save()
  }

  function review() {
    submitted = undefined
    note = "The draft changed. Review it before sending."
  }

  type SaveStep = "show" | "skip" | "break" | "return"

  // A logged draft keeps the exact target so a lost reply can be retried verbatim.
  function holdPending(target: string): boolean {
    if (!summary.logged) return true
    if (!seat.memberID || (pending && pending.memberID !== seat.memberID)) {
      note = "Seat changed. Copy your edits before reopening the room."
      show()
      return false
    }
    pending ??= { target, memberID: seat.memberID }
    return true
  }

  function savedEdit(result: Summary, target: string): SaveStep {
    if (locked()) return "break"
    if (pending) {
      pending = undefined
      note = undefined
    }
    if (submitted !== undefined && target !== result.text) review()
    text = merge(target, result.text, text)
    summary = result
    return "show"
  }

  function refreshed(latest: Summary | null | undefined, draftID: string): SaveStep {
    if (locked()) return "break"
    if (!latest || sent) return "skip"
    if (!latest.sendUncertain && (submitted ?? text) !== summary.text) return "skip"
    if (latest.sentBy) {
      sent = latest
      return "skip"
    }
    if (submitted !== undefined && (latest.text !== submitted || latest.draftID !== draftID)) review()
    text = merge(summary.text, latest.text, text)
    summary = latest
    return "show"
  }

  function submittedSend(result: Summary): SaveStep {
    if (locked()) return "break"
    if (result.sentBy) {
      sent = result
      return "skip"
    }
    review()
    text = merge(summary.text, result.text, text)
    summary = result
    return "show"
  }

  function failedSave(cause: unknown, target: string): SaveStep | "rethrow" | "afterSend" {
    if (locked()) return "break"
    const type = errorType(cause)
    const invalid = type === "rpc.invalid_input" || type === "invalid_update"
    if (pending && (invalid || type === "draft_sent")) {
      pending = undefined
      note = undefined
      show()
      if (invalid && text !== target) return "skip"
    }
    if (type !== "draft_sent") return "rethrow"
    return "afterSend"
  }

  async function save() {
    busy = true
    try {
      while (!locked()) {
        const target = pending?.target ?? submitted ?? text
        const { draftID, version } = summary
        try {
          if (sent) {
            await afterSend()
          } else if (target !== summary.text) {
            if (!holdPending(target)) return
            const result = await seat.update(draftID, { version, diff: diff(summary.text, target) }, pending?.memberID)
            const step = savedEdit(result, target)
            if (step === "break") break
          } else if (refresh) {
            // Versions are opaque. Read the latest snapshot even when events arrive out of order.
            refresh = false
            const latest = (await seat.snapshot()).summary
            const step = refreshed(latest, draftID)
            if (step === "break") break
            if (step === "skip") continue
          } else if (submitted !== undefined) {
            const result = await seat.send(draftID, version)
            const step = submittedSend(result)
            if (step === "break") break
            if (step === "skip") continue
          } else break
        } catch (cause) {
          const step = failedSave(cause, target)
          if (step === "break") break
          if (step === "skip") continue
          if (step === "rethrow") throw cause
          await afterSend()
        }
        show()
      }
    } catch (cause) {
      submitted = undefined
      if (pending) {
        note = "Save unconfirmed. Ctrl+R to retry."
        show()
      }
      if (!stopped) error(cause)
    } finally {
      busy = false
    }
  }

  const resync = () => {
    refresh = true
    flush()
  }
  return {
    change(next: string) {
      if (locked() || text === next) return
      text = next
      show()
      flush()
    },
    retryOrRefresh() {
      refresh = true
      flush(true)
    },
    send() {
      if (summary.logged || submitted !== undefined || locked() || sent) return
      submitted = text
      resync()
    },
    receive(next: Summary) {
      if (next.draftID !== summary.draftID) return
      if (next.sentBy) sent = next
      resync()
    },
    apply(next: Summary) {
      if (stopped || next.draftID !== summary.draftID) return
      if (next.sendUncertain) {
        submitted = undefined
        sent = undefined
        pending = undefined
        note = undefined
        text = merge(summary.text, next.text, text)
        summary = next
        show()
        return
      }
      if (next.sentBy) {
        sent = next
        return resync()
      }
      if (!locked() && !busy && !pending && text === summary.text) {
        summary = next
        text = next.text
        show()
      }
      resync()
    },
    resync,
    async stop() {
      await saving
      stopped = true
    },
  }
}
