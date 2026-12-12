import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { authenticate, type Credentials, type Presence, type Seat } from "./presence.ts"
import type { Member, RoomKey, Summary, SummaryEvent } from "./rpc.ts"
import { SharedText, type TextChange, type TextUpdate } from "./shared-text.ts"
import { forAgent } from "./summary.ts"

type Sent = Summary & { sentBy: Member }
type Stored = { draftID: string; log: TextUpdate[]; sent?: Sent }
type Draft = { stored: Stored; doc: SharedText }
type Request = Credentials & { draftID: string } & TextChange

// Plugin copies share a queue per room, even if the last seat leaves during a write.
const key = Symbol.for("opencode-together/summary@1")
type Rooms = { queue: Map<RoomKey, Promise<void>>; live: WeakMap<Map<string, Seat>, Draft> }
const shared = globalThis as typeof globalThis & { [key]?: Rooms }
shared[key] ??= { queue: new Map(), live: new WeakMap() }
const { queue, live } = shared[key]

async function serial<T>(room: RoomKey, run: () => Promise<T>) {
  const previous = queue.get(room)
  const { promise, resolve } = Promise.withResolvers<void>()
  queue.set(room, promise)
  try {
    await previous
    return await run()
  } finally {
    resolve()
    if (queue.get(room) === promise) queue.delete(room)
  }
}

const current = (room: RoomKey) => `summary/${encodeURIComponent(room)}/`
const receipt = (room: RoomKey, sent: Sent) => `sent/${encodeURIComponent(room)}/${sent.draftID}`
const view = ({ stored, doc }: Draft): Summary => stored.sent ?? { draftID: stored.draftID, ...doc.view }

export function summaryDrafts(
  ctx: Plugin.Context,
  presence: Presence,
  now: () => number,
  emit: (event: SummaryEvent) => Promise<void>,
) {
  // OpenCode deduplicates prompts by message ID, including after a restart between prompt and receipt.
  async function deliver(room: RoomKey, sent: Sent) {
    const text = forAgent({ kind: "summarized", from: sent.sentBy.name, edited: sent.text })
    if (text !== undefined) await ctx.session.prompt({ sessionID: room, id: `msg_${sent.draftID}`, text })
    await ctx.storage.set(receipt(room, sent), { sentBy: sent.sentBy, text: sent.text })
  }

  async function load(room: RoomKey) {
    const seats = presence.get(room)
    const cached = seats && live.get(seats)
    if (cached) return cached
    const { entries } = await ctx.storage.scan({ prefix: current(room), limit: 1 })
    const stored = entries[0]?.value as Stored | undefined
    if (!stored) return
    if (stored.sent && !(await ctx.storage.get(receipt(room, stored.sent)))) {
      await deliver(room, stored.sent)
      await emit({ room, summary: stored.sent })
    }
    const draft = { stored, doc: new SharedText(stored.log) }
    if (seats) live.set(seats, draft)
    return draft
  }

  async function save(room: RoomKey, draft: Draft) {
    const seats = presence.get(room)
    if (seats) live.delete(seats)
    await ctx.storage.set(current(room), draft.stored)
    if (draft.stored.sent) await deliver(room, draft.stored.sent)
    if (seats) live.set(seats, draft)
    const summary = view(draft)
    await emit({ room, summary })
    return summary
  }

  function act(method: "open" | "update" | "send", input: unknown) {
    const request = input as Request
    const { room, draftID } = request
    return serial(room, async () => {
      const seat = authenticate(presence, request, now())
      if (!seat) return "not_member" as const
      const draft = await load(room)
      if (method === "open") {
        if (draft && !draft.stored.sent) return view(draft)
        return save(room, { stored: { draftID: randomUUID(), log: [] }, doc: new SharedText() })
      }
      if (!draft || draft.stored.draftID !== draftID || draft.stored.sent) return "draft_sent" as const
      const { stored, doc } = draft
      if (method === "update") {
        const log = doc.append(stored.log, seat, request)
        if (!log) return "invalid_update" as const
        if (log === stored.log) return view(draft)
        return save(room, { stored: { draftID, log }, doc })
      }
      const sent = { ...view(draft), sentBy: seat.member }
      if (!sent.text.trim()) return "empty_draft" as const
      return save(room, { stored: { ...stored, sent }, doc })
    })
  }

  return {
    act,
    snapshot: (room: RoomKey) =>
      serial(room, async () => {
        const draft = await load(room)
        return draft ? { summary: view(draft) } : {}
      }),
  }
}
