import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { authenticate, type Credentials, type Presence, roster, type Seat } from "./presence.ts"
import type { DraftRequest, Member, RoomKey, Summary, SummaryEvent } from "./rpc.ts"
import { SharedText, type TextChange, type TextUpdate } from "./shared-text.ts"
import { forAgent } from "./summary.ts"

type Sent = Omit<Summary, "editors"> & { sentBy: Member }
type Stored = { draftID: string; log: TextUpdate[]; sent?: Sent }
type Draft = { stored: Stored; doc: SharedText }
type Request = Credentials & DraftRequest & TextChange

// Plugin copies share a queue per room, even if the last seat leaves during a write.
const key = Symbol.for("opencode-together/summary@1")
type Rooms = {
  queue: Map<RoomKey, Promise<void>>
  live: WeakMap<Map<string, Seat>, Draft>
  editors?: Map<RoomKey, Set<string>>
}
const shared = globalThis as typeof globalThis & { [key]?: Rooms }
shared[key] ??= { queue: new Map(), live: new WeakMap() }
shared[key].editors ??= new Map()
const { queue, live, editors } = shared[key]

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

export function summaryDrafts(
  ctx: Plugin.Context,
  presence: Presence,
  now: () => number,
  emit: (event: SummaryEvent) => Promise<void>,
) {
  function active(room: RoomKey) {
    const ids = editors.get(room)
    return ids ? roster(presence, room, now()).filter((member) => ids.has(member.memberID)) : []
  }

  function view(room: RoomKey, { stored, doc }: Draft): Summary {
    if (stored.sent) return { ...stored.sent, editors: [] }
    return { draftID: stored.draftID, ...doc.view, editors: active(room) }
  }

  async function announce(room: RoomKey, draft: Draft) {
    const summary = view(room, draft)
    await emit({ room, summary })
    return summary
  }

  // OpenCode deduplicates prompts by message ID, including after a restart between prompt and receipt.
  async function deliver(room: RoomKey, sent: Sent) {
    const text = forAgent({ kind: "summarized", from: sent.sentBy.name, edited: sent.text })
    if (text !== undefined) await ctx.session.prompt({ sessionID: room, id: `msg_${sent.draftID}`, text })
    await ctx.storage.set(receipt(room, sent), { sentBy: sent.sentBy, text: sent.text })
  }

  async function load(room: RoomKey) {
    const seats = presence.get(room)
    const cached = seats && live.get(seats)
    if (cached) {
      // A plugin reload leaves the previous implementation's methods on the cached document.
      if (!(cached.doc instanceof SharedText)) cached.doc = new SharedText(cached.stored.log)
      return cached
    }
    const { entries } = await ctx.storage.scan({ prefix: current(room), limit: 1 })
    const stored = entries[0]?.value as Stored | undefined
    if (!stored) return
    if (stored.sent && !(await ctx.storage.get(receipt(room, stored.sent)))) {
      await deliver(room, stored.sent)
      await emit({ room, summary: { ...stored.sent, editors: [] } })
    }
    const draft = { stored, doc: new SharedText(stored.log) }
    if (seats) live.set(seats, draft)
    return draft
  }

  async function save(room: RoomKey, draft: Draft, opener?: string) {
    const seats = presence.get(room)
    if (seats) live.delete(seats)
    await ctx.storage.set(current(room), draft.stored)
    if (opener) editors.set(room, new Set([opener]))
    if (draft.stored.sent) {
      editors.delete(room)
      await deliver(room, draft.stored.sent)
    }
    if (seats) live.set(seats, draft)
    return announce(room, draft)
  }

  function act(method: "open" | "update" | "send", input: unknown) {
    const request = input as Request
    const { room, draftID } = request
    return serial(room, async () => {
      const seat = authenticate(presence, request, now())
      if (!seat) return "not_member" as const
      if (method === "update" && "update" in request) return "version_mismatch" as const
      const draft = await load(room)
      if (method === "open") {
        const id = seat.member.memberID
        if (!draft || draft.stored.sent) {
          return save(room, { stored: { draftID: randomUUID(), log: [] }, doc: new SharedText() }, id)
        }
        const ids = editors.get(room) ?? new Set<string>()
        if (ids.has(id)) return view(room, draft)
        ids.add(id)
        editors.set(room, ids)
        return announce(room, draft)
      }
      if (!draft || draft.stored.draftID !== draftID || draft.stored.sent) return "draft_sent" as const
      const { stored, doc } = draft
      if (method === "update") {
        const log = doc.append(stored.log, seat, request)
        if (!log) return "invalid_update" as const
        if (log === stored.log) return view(room, draft)
        return save(room, { stored: { draftID, log }, doc })
      }
      if (request.expectedVersion !== undefined && request.expectedVersion !== doc.view.version)
        return view(room, draft)
      const sent = { draftID, ...doc.view, sentBy: seat.member }
      if (!sent.text.trim()) return "empty_draft" as const
      return save(room, { stored: { ...stored, sent }, doc })
    })
  }

  return {
    act,
    prune: (room: RoomKey) =>
      serial(room, async () => {
        const ids = editors.get(room)
        if (!ids) return
        const members = active(room)
        if (members.length === ids.size) return
        if (members.length) editors.set(room, new Set(members.map((member) => member.memberID)))
        else editors.delete(room)
        const draft = await load(room)
        if (draft && !draft.stored.sent) await announce(room, draft)
      }),
    snapshot: (room: RoomKey) =>
      serial(room, async () => {
        const draft = await load(room)
        return draft ? { summary: view(room, draft) } : {}
      }),
  }
}
