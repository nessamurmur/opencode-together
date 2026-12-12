import type { Request } from "./bot-chat-server.ts"

export const prompt = "Check the timetable."

export function timetable({ messages }: Request) {
  const last = messages.at(-1)
  if (last?.role === "tool") return last.content
  if (last?.content === prompt) return "Checked."
  if (last?.role === "user" && last.content.startsWith("{")) return JSON.parse(last.content)
  return "Ready."
}
