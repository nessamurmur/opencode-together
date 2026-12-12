import { diff, type Summary } from "../rpc.ts"
import type { Seat } from "./seat.ts"

export type DraftState = { summary: Summary; text: string; note?: string }

export function moveCursor(before: string, after: string, offset: number) {
  const { start, remove, insert } = diff(before, after)
  if (offset < start) return offset
  if (offset < start + remove) {
    for (let size = Math.min(32, before.length); size > 0; size--) {
      const first = Math.max(0, offset - size)
      const last = Math.min(offset, before.length - size)
      for (let from = first; from <= last; from++) {
        const anchor = before.slice(from, from + size)
        const at = after.indexOf(anchor)
        if (at >= 0 && at === after.lastIndexOf(anchor)) return at + offset - from
      }
    }
  }
  if (offset === start) return offset
  return start + insert.length + Math.max(0, offset - start - remove)
}

export function merge(before: string, remote: string, local: string) {
  if (local === before) return remote
  if (remote === before) return local
  const edit = diff(before, local)
  const at = moveCursor(before, remote, edit.start)
  if (remote.startsWith(before.slice(edit.start, edit.start + edit.remove), at)) {
    return remote.slice(0, at) + edit.insert + remote.slice(at + edit.remove)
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

function draftSent(error: unknown) {
  return typeof error === "object" && error !== null && "type" in error && error.type === "draft_sent"
}

export function createDraft(
  seat: Pick<Seat, "update" | "send" | "open" | "snapshot">,
  initial: Summary,
  render: (state: DraftState) => void,
  error: (error: unknown) => void,
) {
  let summary = initial
  let text = initial.text
  let note: string | undefined
  let submitted: string | undefined
  let sent: Summary | undefined
  let refresh = false
  let busy = false
  let saving: Promise<void> | undefined
  let unconfirmedText: string | undefined
  let closing: Promise<void> | undefined
  let stopped = false
  const show = () => {
    if (!stopped) render({ summary, text, note })
  }
  show()

  async function afterSend() {
    unconfirmedText = undefined
    const receipt = sent ?? (await seat.snapshot()).summary
    if (stopped) return
    if (!receipt) throw new Error("Could not find the shared draft.")
    if (text === summary.text) {
      submitted = undefined
      summary = receipt
      text = summary.text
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

  function flush() {
    if (!busy && !closing && !summary.sentBy) saving = save()
  }

  function review() {
    submitted = undefined
    note = "The draft changed. Review it before sending."
  }

  async function save(lastAttempt = false) {
    busy = true
    try {
      while (!stopped && !summary.sentBy) {
        const target = unconfirmedText ?? submitted ?? text
        const { draftID, version } = summary
        try {
          if (sent) {
            await afterSend()
          } else if (target !== summary.text) {
            unconfirmedText = target
            const result = await seat.update(draftID, { version, diff: diff(summary.text, target) })
            unconfirmedText = undefined
            if (submitted !== undefined && target !== result.text) review()
            text = merge(target, result.text, text)
            summary = result
          } else if (refresh) {
            // Versions are opaque. Read the latest snapshot even when events arrive out of order.
            refresh = false
            const latest = (await seat.snapshot()).summary
            if (!latest || sent || (submitted ?? text) !== summary.text) continue
            if (latest.sentBy) {
              sent = latest
              continue
            }
            if (submitted !== undefined && (latest.text !== submitted || latest.draftID !== draftID)) review()
            text = merge(summary.text, latest.text, text)
            summary = latest
          } else if (submitted !== undefined) {
            const result = await seat.send(draftID, version)
            if (result.sentBy) {
              sent = result
              continue
            }
            review()
            text = merge(summary.text, result.text, text)
            summary = result
          } else break
        } catch (cause) {
          if (!draftSent(cause)) throw cause
          await afterSend()
        }
        show()
      }
    } catch (cause) {
      submitted = undefined
      if (!closing || lastAttempt || unconfirmedText === undefined) error(cause)
    } finally {
      busy = false
    }
  }

  async function close() {
    await saving
    if (unconfirmedText !== undefined) {
      const latest = (await seat.snapshot().catch(() => undefined))?.summary
      if (latest?.draftID === summary.draftID && !latest.sentBy && latest.text === unconfirmedText) {
        summary = latest
        unconfirmedText = undefined
      }
      await save(true)
    }
    stopped = true
  }

  const resync = () => {
    refresh = true
    flush()
  }
  return {
    change(next: string) {
      if (stopped || summary.sentBy || text === next) return
      text = next
      show()
      flush()
    },
    send() {
      if (submitted !== undefined || stopped || summary.sentBy || sent) return
      submitted = text
      resync()
    },
    receive(next: Summary) {
      if (next.draftID !== summary.draftID) return
      if (next.sentBy) sent = next
      resync()
    },
    resync,
    stop() {
      closing ??= close()
      return closing
    },
  }
}
