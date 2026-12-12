import { diff, type Summary } from "../rpc.ts"
import type { Seat } from "./seat.ts"

export type DraftState = { summary: Summary; text: string; note?: string }

export function moveCursor(before: string, after: string, offset: number) {
  const { start, remove, insert } = diff(before, after)
  if (offset <= start) return offset
  return start + insert.length + Math.max(0, offset - start - remove)
}

function merge(before: string, remote: string, local: string) {
  if (local === before) return remote
  if (remote === before) return local
  const [a, b] = [diff(before, local), diff(before, remote)].sort((a, b) => a.start - b.start)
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
  let stopped = false
  const show = () => {
    if (!stopped) render({ summary, text, note })
  }
  show()

  async function afterSend() {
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

  async function flush() {
    if (busy || stopped || summary.sentBy) return
    busy = true
    try {
      while (!stopped && !summary.sentBy) {
        const target = submitted ?? text
        const { draftID, version } = summary
        try {
          if (sent) {
            await afterSend()
          } else if (target !== summary.text) {
            const result = await seat.update(draftID, { version, diff: diff(summary.text, target) })
            if (submitted !== undefined) submitted = merge(target, result.text, submitted)
            text = merge(target, result.text, text)
            summary = result
          } else if (submitted !== undefined) {
            sent = await seat.send(draftID)
            continue
          } else if (refresh) {
            // Versions are opaque. Read the latest snapshot even when events arrive out of order.
            refresh = false
            const latest = (await seat.snapshot()).summary
            if (!latest || submitted !== undefined || text !== summary.text || sent) continue
            summary = latest
            text = latest.text
          } else break
        } catch (cause) {
          if (!draftSent(cause)) throw cause
          await afterSend()
        }
        show()
      }
    } catch (cause) {
      submitted = undefined
      if (!stopped) error(cause)
    } finally {
      busy = false
    }
  }

  const resync = () => {
    refresh = true
    void flush()
  }
  return {
    change(next: string) {
      if (stopped || summary.sentBy || text === next) return
      text = next
      show()
      void flush()
    },
    send() {
      if (submitted !== undefined || stopped || summary.sentBy || sent) return
      submitted = text
      void flush()
    },
    receive(next: Summary) {
      if (next.draftID !== summary.draftID) return
      if (next.sentBy) sent = next
      resync()
    },
    resync,
    stop() {
      stopped = true
    },
  }
}
