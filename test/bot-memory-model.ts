import type { Request } from "./bot-chat-server.ts"

export function timetable({ messages }: Request) {
  const last = messages.at(-1)
  if (last?.role === "tool") return last.content
  const fact = last?.content.match(/^Remember (.+)$/)?.[1]
  if (fact) return { name: "memory_write", args: { text: fact } }
  if (last?.content === "Read it back.") return { name: "memory_read", args: {} }
  if (last?.content === "Save a note.") return { name: "memory_write", args: { note: "trip", text: "Change at Elm." } }
  if (last?.content === "Search for elm.") return { name: "memory_search", args: { keyword: "elm" } }
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n")
  return system.match(/The last train leaves at (\d+:\d+)\./)?.[1] ?? "Unknown."
}
