import type { JsonValue, OpenCodeClient, SessionMessageInfo } from "@opencode/client"
import type { Data } from "@opencode/client/solid"

const labels = { completed: "Completed", in_progress: "In progress", pending: "Pending", cancelled: "Cancelled" }
type Todo = { content: string; status: keyof typeof labels }
export type PlanState = { todos: Todo[]; notice?: never } | { notice: string; todos?: never }
export const loading = { notice: "Loading plan…" }
export const statusLabel = (todo: Todo) => labels[todo.status]

function isTodo(item: JsonValue): item is Todo {
  return (
    !!item &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    typeof item.content === "string" &&
    typeof item.status === "string" &&
    Object.hasOwn(labels, item.status)
  )
}

// Messages arrive newest first. Within a message, the last write wins, including an empty list.
export function latestTodos(messages: SessionMessageInfo[]) {
  for (const message of messages) {
    if (message.type !== "assistant") continue
    for (const part of message.content.toReversed()) {
      if (part.type !== "tool" || part.name !== "todowrite" || part.state.status !== "completed") continue
      const todos = part.state.input.todos
      if (Array.isArray(todos) && todos.every(isTodo)) return todos
    }
  }
}

type Source = { client: Pick<OpenCodeClient, "message">; data: Pick<Data, "on"> }

async function readPlan(client: Source["client"], sessionID: string, signal: AbortSignal) {
  let cursor: string | undefined
  const limit = 50
  do {
    const page = await client.message.list(
      { sessionID, limit, type: "assistant", ...(cursor ? { cursor } : { order: "desc" }) },
      { signal },
    )
    const todos = latestTodos(page.data)
    if (todos) return todos
    cursor = page.data.length === limit ? (page.cursor.next ?? undefined) : undefined
  } while (cursor && !signal.aborted)
  return []
}

export function watchPlan({ client, data }: Source, sessionID: string, draw: (plan: PlanState) => void) {
  let request: AbortController
  const refresh = async () => {
    request?.abort()
    request = new AbortController()
    const { signal } = request
    try {
      const todos = await readPlan(client, sessionID, signal)
      if (!signal.aborted) draw(todos.length ? { todos } : { notice: "No plan to show" })
    } catch {
      if (!signal.aborted) draw({ notice: "Could not load the plan. Reopen Plan to try again." })
    }
  }
  const offWrite = data.on("session.tool.success", ({ data }) => {
    if (data.sessionID === sessionID && Array.isArray(data.metadata?.todos)) void refresh()
  })
  const offRevert = data.on("session.revert.committed", ({ data }) => {
    if (data.sessionID === sessionID) void refresh()
  })
  const offConnect = data.on("server.connected", refresh)
  void refresh()
  return () => {
    request.abort()
    offWrite()
    offRevert()
    offConnect()
  }
}
