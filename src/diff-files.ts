import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"

const empty = "No changes to show"

export function diffRows(files: readonly FileDiffInfo[]) {
  return files.map(({ file, additions, deletions }) => `+${additions} -${deletions}  ${file}`)
}

export function watchDiff(
  client: OpenCodeClient,
  sessionID: string,
  show: (text: string) => void,
  cache?: Plugin.Context["data"],
) {
  const controller = new AbortController()
  const { signal } = controller
  let latest = 0
  const failed = "Could not load changes."
  const endpoint = async (order: "asc" | "desc") => {
    const { data } = await client.message.list({ sessionID, type: "user", limit: 1, order }, { signal })
    return data[0]?.id
  }
  async function refresh() {
    const request = ++latest
    let text: string
    try {
      // Without both endpoints OpenCode returns only the latest turn.
      const [from, to] = await Promise.all([endpoint("asc"), endpoint("desc")])
      if (signal.aborted || request !== latest) return
      const files = from && to ? await client.session.diff({ sessionID, from, to, context: 0 }, { signal }) : []
      text = diffRows(files).join("\n") || empty
    } catch (error) {
      text =
        error instanceof Error && error.message === "Turn range spans a location change"
          ? "Can't compare changes across worktrees."
          : failed
    }
    if (!signal.aborted && request === latest) show(text)
  }
  async function listen() {
    const events = client.event.subscribe({ types: ["session.step.ended", "session.execution.succeeded"], signal })
    for await (const event of events) {
      if (event.type !== "server.connected" && event.data.sessionID === sessionID) void refresh()
    }
  }
  const messages = cache?.session.message.list(sessionID)
  show(
    messages?.length && messages.every((m) => m.type !== "user" && m.type !== "assistant") ? empty : "Loading changes…",
  )
  void listen().catch(() => {
    if (!signal.aborted) show(failed)
  })
  void refresh()
  return () => controller.abort()
}
