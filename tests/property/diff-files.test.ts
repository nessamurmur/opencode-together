import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { type DiffView, watchDiff } from "../../src/diff-files.ts"

type Segment = { turns: number; files: FileDiffInfo[] }

const count = gs.integers({ minValue: 0, maxValue: 1000 })
const change = gs
  .tuples(gs.sampledFrom(["a", "b", "dir/a"]), gs.sampledFrom(["added", "deleted", "modified"] as const), count, count)
  .map(([file, status, additions, deletions]) => ({
    file,
    status,
    additions: status === "deleted" ? 0 : additions,
    deletions: status === "added" ? 0 : deletions,
    patch: "",
  }))
const segment = gs
  .tuples(gs.integers({ minValue: 1, maxValue: 5 }), gs.arrays(change, { maxSize: 6 }))
  .map(([turns, files]) => ({ turns, files }))

async function rows(segments: Segment[]) {
  const messages: { type: string; id?: string }[] = []
  const ranges = new Map<string, FileDiffInfo[]>()
  for (const { turns, files } of segments) {
    if (messages.length) messages.push({ type: "location-switched" })
    const first = messages.length
    for (let i = 0; i < turns; i++) messages.push({ type: "user", id: String(messages.length) })
    ranges.set(`${first}-${messages.length - 1}`, files)
  }
  const requests: string[] = []
  const client = {
    event: { subscribe: () => [] },
    message: { list: async () => ({ data: messages, cursor: {} }) },
    session: {
      diff: async ({ from, to }: { from: string; to: string }) => {
        const key = `${from}-${to}`
        requests.push(key)
        return structuredClone(ranges.get(key))
      },
    },
  }
  const ready = Promise.withResolvers<DiffView>()
  const stop = watchDiff(client as unknown as OpenCodeClient, "session", (view) => {
    if (view.notice !== "Loading changes…") ready.resolve(view)
  })
  try {
    const view = await ready.promise
    expect(requests.sort()).toEqual([...ranges.keys()].sort())
    expect(view.notice).toBe(view.rows.length ? undefined : "No changes to show")
    return view.rows
  } finally {
    stop()
  }
}

function reference(segments: Segment[]) {
  const changes = segments.flatMap((segment) => segment.files)
  return [...new Set(changes.map((change) => change.file))].map((file) => {
    const patches = changes.filter((change) => change.file === file)
    const additions = patches.reduce((sum, change) => sum + change.additions, 0)
    const deletions = patches.reduce((sum, change) => sum + change.deletions, 0)
    return { file, patches, label: `+${additions} -${deletions}  ${file}` }
  })
}

test("Diff counts each row once per uninterrupted range and keeps its status", () =>
  hegel.testAsync(async (tc) => {
    const segments = tc.draw(gs.arrays(segment, { maxSize: 6 }), "segments")
    const actual = await rows(segments)
    expect(actual).toEqual(reference(segments))
    for (const row of actual) expect(row.label).toMatch(/^\+\d+ -\d+ /)
  }))

test("reordering worktree segments preserves totals per path", () =>
  hegel.testAsync(async (tc) => {
    const segments = tc.draw(gs.arrays(segment, { minSize: 2, maxSize: 6 }), "segments")
    const shuffled = tc.draw(gs.permutations(segments), "order")
    const labels = (rows: DiffView["rows"]) => rows.map((row) => row.label).sort()
    expect(labels(await rows(shuffled))).toEqual(labels(await rows(segments)))
  }))

test("Diff sums duplicate rows and carries additions across a worktree switch", () =>
  hegel.testAsync(async (tc) => {
    const added = tc.draw(count, "added")
    const modified = tc.draw(count, "modified")
    const deleted = tc.draw(count, "deleted")
    const file = { file: "a", patch: "", additions: 0, deletions: 0 }
    const actual = await rows([
      { turns: 2, files: [{ ...file, status: "added", additions: added }] },
      {
        turns: 1,
        files: [
          { ...file, status: "modified", additions: modified },
          { ...file, status: "deleted", deletions: deleted },
        ],
      },
    ])
    expect(actual.map((row) => row.label)).toEqual([`+${added + modified} -${deleted}  a`])
  }))
