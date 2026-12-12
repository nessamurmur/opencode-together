import type { ChatMessage, RoomKey } from "./rpc.ts"

const MAX_TEXT = 2_000
const MAX_MESSAGES = 500
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export function parseText(raw: string): string | undefined {
  const text = raw.replace(/(?![\n\t])\p{Cc}/gu, "").trim()
  return text && [...text].length <= MAX_TEXT ? text : undefined
}

export const tooOld = (message: ChatMessage, now: number) => message.at <= now - MAX_AGE_MS

export const chatPrefix = (room: RoomKey) => `chat/${encodeURIComponent(room)}/`

export const chatKey = (room: RoomKey, { at, id }: ChatMessage) =>
  `${chatPrefix(room)}${String(at).padStart(13, "0")}-${id}`

export function retain(messages: readonly ChatMessage[], now: number): { keep: ChatMessage[]; drop: ChatMessage[] } {
  const sorted = [...messages].sort((a, b) => a.at - b.at)
  const fresh = sorted.findLastIndex((message) => tooOld(message, now)) + 1
  const cut = Math.max(fresh, sorted.length - MAX_MESSAGES)
  return { keep: sorted.slice(cut), drop: sorted.slice(0, cut) }
}

export type ReportCard = ChatMessage & { readonly reportTitle: string }

export function reportTitle(message: ChatMessage) {
  if ("reportTitle" in message && typeof message.reportTitle === "string") return message.reportTitle
}
