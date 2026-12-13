import type { PresenceEvent, Summary, SummaryCatchUp, SummaryEvent } from "./rpc.ts"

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

type Confirmed = Pick<Summary, "draftID" | "version" | "text">
type Delivery<T> = T & { epoch: symbol }
type RoomEvent = SummaryEvent | PresenceEvent

export function summaryReplay(
  confirmed: Confirmed,
  reply: Delivery<SummaryCatchUp>,
  buffered: readonly Delivery<RoomEvent>[],
) {
  const { draftID, version: initial, text: before } = "summary" in reply ? reply.summary : confirmed
  const base = { draftID, version: initial, text: before }
  const head = "summary" in reply ? reply.summary : reply
  const ops = "ops" in reply ? [...reply.ops] : []
  const { lifetime, epoch } = reply
  let { members, order } = reply
  let { editors, version } = head
  let sentBy = "sentBy" in head ? head.sentBy : undefined
  for (const event of buffered) {
    if (event.epoch !== epoch || event.lifetime !== lifetime || event.order <= order) continue
    if (event.order !== ++order) return
    if ("members" in event) {
      members = event.members
      editors = editors.filter((e) => members.some((m) => m.memberID === e.memberID))
      continue
    }
    const { summary, op } = event
    if (summary.draftID !== draftID || (op?.previousVersion ?? summary.version) !== version) return
    if (op) ops.push(op)
    version = summary.version
    editors = summary.editors
    sentBy = summary.sentBy
  }
  let { text } = base
  for (const op of ops)
    for (const { start, remove, insert } of op.ranges.toReversed())
      text = text.slice(0, start) + insert + text.slice(start + remove)
  return { base, ops, text, version, draftID, editors, sentBy, members, lifetime, order, epoch }
}

type Replay = NonNullable<ReturnType<typeof summaryReplay>>

export async function followSummary(
  room: string,
  confirmed: Confirmed,
  subscribe: (signal: AbortSignal) => AsyncIterable<{ type: string; data?: unknown }>,
  catchUp: (signal: AbortSignal, base: Confirmed) => Promise<SummaryCatchUp>,
  receive: (state: Replay) => void,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    const epoch = Symbol()
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal])
    const buffer: Delivery<RoomEvent>[] = []
    let state: Replay | undefined
    let failure: unknown
    function publish(next?: Replay) {
      if (!next) return stop.abort()
      if (state?.order === next.order) return
      state = next
      confirmed = next
      receive(next)
    }
    const stream = subscribe(active)[Symbol.asyncIterator]()
    try {
      while (!active.aborted) {
        let item: Awaited<ReturnType<typeof stream.next>>
        try {
          item = await stream.next()
        } catch {
          break
        }
        if (item.done || active.aborted) break
        const { type, data } = item.value
        if (type === "server.connected") {
          void catchUp(active, confirmed)
            .then(async (reply) => {
              // Let the pending read report same-turn closure through async generators.
              await new Promise((resolve) => setTimeout(resolve, 0))
              if (active.aborted) return
              if (buffer.some((event) => event.lifetime !== reply.lifetime)) return stop.abort()
              publish(summaryReplay(confirmed, { ...reply, epoch }, buffer.splice(0)))
            })
            .catch((error) => {
              if (!active.aborted) failure = error
              stop.abort()
            })
        }
        if (type !== "rpc.together.summary" && type !== "rpc.together.presence") continue
        const event = { ...(data as RoomEvent), epoch }
        if (event.room !== room) continue
        if (!state) buffer.push(event)
        else if (state.lifetime !== event.lifetime) break
        else publish(summaryReplay(state, { ...state, ops: [] }, [event]))
      }
    } finally {
      stop.abort()
      await stream.return?.()
    }
    if (failure) throw failure
  }
}
