import type { SessionMessageInfo } from "@opencode/client"
import type { Member } from "../rpc.ts"

export function reportByline({ memberID, name }: Member) {
  return `Report by #${memberID.slice(-8)} ${name}`
}

export type Report = { title: string; body: string }

const unsafe = /[\p{Bidi_Control}\p{Zl}\p{Zp}]/u

export function parseReport({ title, body }: { title?: unknown; body?: unknown }): Report | undefined {
  if (typeof title !== "string" || typeof body !== "string") return
  if (unsafe.test(title) || unsafe.test(body)) return
  const heading = title.trim()
  const text = body.trim().replace(/\r\n?/g, "\n")
  if (!heading || !text || /\p{Cc}/u.test(title) || /(?![\n\t])\p{Cc}/u.test(text)) return
  if ([...heading].length > 160 || [...text.split("\n", 1)[0]].length > 1_800) return
  return { title: heading, body: text }
}

// OpenCode saves the complete tool input in the bot transcript, even after room chat expires.
export function reports(message: SessionMessageInfo): Report[] {
  if (message.type !== "assistant") return []
  return message.content.flatMap((part) => {
    if (part.type !== "tool" || part.name !== "report_post" || part.state.status !== "completed") return []
    return parseReport(part.state.input) ?? []
  })
}
