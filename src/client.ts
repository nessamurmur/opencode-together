import type { Summary, SummaryCatchUp, SummaryEvent } from "./rpc.ts"

export type RetryOptions = {
  readonly attempts?: number
  readonly delayMs?: number
  readonly sleep?: (ms: number) => Promise<void>
}

export async function retryUnavailable<T>(
  call: () => Promise<T>,
  { attempts = 20, delayMs = 250, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }: RetryOptions = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      if (attempt >= attempts || !isUnavailable(error)) throw error
      await sleep(delayMs)
    }
  }
}

const isUnavailable = (error: unknown) =>
  typeof error === "object" && error !== null && "type" in error && error.type === "rpc.unavailable"

/** Replay ops on base in order. On a gap, keep the confirmed state and request catch-up again. */
export function summaryReplay(
  confirmed: Pick<Summary, "draftID" | "version" | "text">,
  reply: SummaryCatchUp,
  buffered: readonly SummaryEvent[],
) {
  const base = "summary" in reply ? reply.summary : confirmed
  const head = "summary" in reply ? reply.summary : reply
  const ops = "ops" in reply ? [...reply.ops] : []
  let { version, editors } = head
  let sentBy = "summary" in reply ? reply.summary.sentBy : undefined
  const covered = new Set(ops.map((op) => op.previousVersion))
  // A snapshot reply can cover a prefix older than the retained log.
  const overlap = buffered.findLastIndex((e) => e.summary.draftID === head.draftID && e.op?.version === version)
  for (const { summary, op } of buffered.slice(overlap + 1)) {
    if (summary.draftID !== head.draftID) return
    if (sentBy || covered.has(summary.version)) continue
    if (op) {
      if (op.version === version) continue
      if (op.previousVersion !== version) return
      covered.add(version)
      ops.push(op)
      version = op.version
    } else if (summary.version !== version) return
    editors = summary.editors
    sentBy = summary.sentBy
  }
  return { base, ops, editors, sentBy }
}
