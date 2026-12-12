import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"

const empty = "No changes to show"

type Range = { from: string; to: string }

export function diffRows(files: readonly FileDiffInfo[]) {
  const totals = new Map<string, { additions: number; deletions: number }>()
  for (const { file, additions, deletions } of files) {
    const total = totals.get(file)
    if (total) {
      total.additions += additions
      total.deletions += deletions
    } else totals.set(file, { additions, deletions })
  }
  return Array.from(totals, ([file, { additions, deletions }]) => `+${additions} -${deletions}  ${file}`)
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
  async function refresh() {
    const request = ++latest
    let text: string
    try {
      const ranges: Range[] = []
      let range: Range | undefined
      let cursor: string | undefined
      do {
        const page = await client.message.list({ sessionID, ...(cursor ? { cursor } : { order: "asc" }) }, { signal })
        if (signal.aborted || request !== latest) return
        for (const message of page.data) {
          if (message.type === "location-switched") range = undefined
          if (message.type !== "user") continue
          if (range) range.to = message.id
          else {
            range = { from: message.id, to: message.id }
            ranges.push(range)
          }
        }
        cursor = page.cursor.next ?? undefined
      } while (cursor)
      const files = await Promise.all(
        ranges.map(({ from, to }) => client.session.diff({ sessionID, from, to, context: 0 }, { signal })),
      )
      text = diffRows(files.flat()).join("\n") || empty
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
