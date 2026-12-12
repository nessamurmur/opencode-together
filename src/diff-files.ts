import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"

const empty = "No changes to show"

type Range = { from: string; to: string }

function diffRows(files: readonly FileDiffInfo[]) {
  const totals = new Map<string, { additions: number; deletions: number; patches: FileDiffInfo[] }>()
  for (const change of files) {
    const { file, additions, deletions, patch } = change
    const total = totals.get(file) ?? { additions: 0, deletions: 0, patches: [] }
    total.additions += additions
    total.deletions += deletions
    if (patch !== undefined) total.patches.push(change)
    totals.set(file, total)
  }
  return Array.from(totals, ([file, { additions, deletions, patches }]) => ({
    file,
    patches,
    label: `+${additions} -${deletions}  ${file}`,
  }))
}

const added = { light: "#116329", dark: "#7ee787" }
const removed = { light: "#b42318", dark: "#ffa198" }

function hunks(patches: FileDiffInfo[]) {
  const blocks: { text: string; color?: typeof added }[] = []
  for (const { patch, additions, deletions } of patches) {
    const start = patch.search(/^@@/m)
    if (start < 0) {
      const binary = (!patch && !additions && !deletions) || /^(Binary files |GIT binary patch)/m.test(patch)
      blocks.push({ text: binary ? "binary file" : "No hunks available" })
      continue
    }
    for (const line of patch
      .slice(start)
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)) {
      const color = line[0] === "+" ? added : line[0] === "-" ? removed : undefined
      const last = blocks.at(-1)
      if (last && last.color === color) last.text += `\n${line}`
      else blocks.push({ text: line, color })
    }
  }
  return blocks
}

type Rows = ReturnType<typeof diffRows>
export type DiffView = {
  notice?: string
  rows: Rows
  selected?: string
  title?: string
  blocks?: ReturnType<typeof hunks>
  pick?: (file?: string) => void
  key?: (key: string) => boolean
}

export function watchDiff(
  client: OpenCodeClient,
  sessionID: string,
  draw: (view: DiffView) => void,
  cache?: Plugin.Context["data"],
) {
  const controller = new AbortController()
  const { signal } = controller
  let latest = 0
  const failed = "Could not load changes."
  let selected: string | undefined
  let open = false
  function show(data: Rows | string) {
    if (typeof data === "string") return draw({ notice: data, rows: [] })
    if (!data.some((row) => row.patches.length))
      return draw({ notice: data.map((row) => row.label).join("\n") || empty, rows: [] })
    const rows = data
    const row = rows.find((row) => row.file === selected) ?? rows[0]
    if (row.file !== selected) open = false
    selected = row.file
    function pick(file?: string) {
      selected = file ?? row.file
      open = file !== undefined
      show(rows)
    }
    function key(key: string) {
      if (open && key === "left") pick()
      else if (!open && key === "return") pick(row.file)
      else if (!open && (key === "up" || key === "down")) {
        selected = rows[rows.indexOf(row) + (key === "up" ? -1 : 1)]?.file ?? row.file
        show(rows)
      } else return false
      return true
    }
    draw(
      open
        ? { rows: [], title: `← Files  ${row.file}`, blocks: hunks(row.patches), pick, key }
        : { rows, selected, pick, key },
    )
  }
  async function refresh() {
    const request = ++latest
    let result: Rows | string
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
      result = diffRows(files.flat())
    } catch (error) {
      result =
        error instanceof Error && error.message === "Turn range spans a location change"
          ? "Can't compare changes across worktrees."
          : failed
    }
    if (!signal.aborted && request === latest) show(result)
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
