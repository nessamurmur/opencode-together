import type { SessionMessageInfo } from "@opencode/client"

export type Report = { title: string; body: string }

export function parseReport({ title, body }: { title?: unknown; body?: unknown }): Report | undefined {
  if (typeof title !== "string" || typeof body !== "string") return
  const heading = title.trim()
  const text = body.trim().replace(/\r\n?/g, "\n")
  if (!heading || !text || /\p{Cc}/u.test(heading) || /(?![\n\t])\p{Cc}/u.test(text)) return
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
