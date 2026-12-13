import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { authenticate, type Credentials, cursor, type Presence, roster, type Seat } from "./presence.ts"
import type { DraftChange, Member, RoomKey, Summary, SummaryAck, SummaryCatchUp, SummaryEvent } from "./rpc.ts"
import { fingerprint, SharedText, type TextUpdate } from "./shared-text.ts"
import { forAgent } from "./summary.ts"

type Sent = Omit<Summary, "editors"> & { sentBy: Member }
type Reply = Pick<SummaryAck, "memberID" | "seq" | "requestID" | "editors" | "committedVersion"> & {
  hash: string
  logLength: number
}
const MAX_REPLIES = 64
type Stored = {
  draftID: string
  log: TextUpdate[]
  sent?: Sent
  recent?: Reply[]
  horizon?: number
  highest?: Record<string, number>
}
type Draft = { stored: Stored; doc: SharedText }
type Request = Credentials & DraftChange & Pick<Summary, "draftID">

// Plugin copies share a queue per room, even if the last seat leaves during a write.
const key = Symbol.for("opencode-together/summary@1")
type Rooms = {
  queue: Map<RoomKey, Promise<void>>
  live: WeakMap<Map<string, Seat>, Draft>
  editors?: Map<RoomKey, Set<string>>
  pendingSends?: WeakSet<Map<string, Seat>>
}
const shared = globalThis as typeof globalThis & { [key]?: Rooms }
shared[key] ??= { queue: new Map(), live: new WeakMap() }
shared[key].editors ??= new Map()
shared[key].pendingSends ??= new WeakSet()
const { queue, live, editors, pendingSends } = shared[key]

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

  function position(room: RoomKey) {
    const members = roster(presence, room, now())
    return { ...cursor(members.length ? presence.get(room) : undefined), members }
  }

  function catchUp(draft: Draft, { room, draftID, version }: Request): SummaryCatchUp {
    const summary = view(room, draft)
    const { ops } = draft.doc
    const at = position(room)
    if (summary.sentBy || draftID !== summary.draftID || !ops.length) return { ...at, summary }
    const start = version === summary.version ? ops.length : ops.findIndex((op) => op.previousVersion === version)
    if (start < 0) return { ...at, summary }
    return { ...at, draftID, version: summary.version, editors: summary.editors, ops: ops.slice(start) }
  }

  async function announce(room: RoomKey, draft: Draft, seats = presence.get(room), op?: SummaryEvent["op"]) {
    const summary = view(room, draft)
    if (seats && seats === presence.get(room) && roster(presence, room, now()).length)
      await emit({ room, ...cursor(seats, true), summary, ...(op && { op }) })
    return summary
  }

  // OpenCode deduplicates prompts by message ID, including after a restart between prompt and receipt.
  async function deliver(room: RoomKey, draft: Draft, sent: Sent, seats: Map<string, Seat> | undefined) {
    const text = forAgent({ kind: "summarized", from: sent.sentBy.name, edited: sent.text })
    if (text !== undefined) await ctx.session.prompt({ sessionID: room, id: `msg_${sent.draftID}`, text })

    const record = ctx.storage.set(receipt(room, sent), { sentBy: sent.sentBy, text: sent.text })
    // Only the original lifetime has a Send to announce. Receipt retries must not announce it again.
    if (!seats || !pendingSends.delete(seats)) return record
    editors.delete(room)
    await record.finally(() => announce(room, draft, seats))
  }

  async function load(room: RoomKey, recovering = false) {
    const seats = presence.get(room)
    const cached = seats && live.get(seats)
    if (cached) {
      // A plugin reload leaves the previous implementation's methods on the cached document.
      if (!(cached.doc instanceof SharedText)) {
        delete seats.cursor
        cached.doc = new SharedText(cached.stored.log)
      }
      return cached
    }
    const { entries } = await ctx.storage.scan({ prefix: current(room), limit: 1 })
    const stored = entries[0]?.value as Stored | undefined
    if (!stored) return
    const draft = { stored, doc: new SharedText(stored.log) }
    if (!recovering && stored.sent && !(await ctx.storage.get(receipt(room, stored.sent)))) {
      await deliver(room, draft, stored.sent, seats)
    }
    if (seats && !recovering) live.set(seats, draft)
    return draft
  }

  async function save(room: RoomKey, draft: Draft, opener?: string, previous = draft.doc.ops) {
    const seats = presence.get(room)
    if (seats) live.delete(seats)
    const { sent, draftID } = draft.stored
    const { ops } = draft.doc
    const op = ops === previous ? undefined : ops.at(-1)
    try {
      await ctx.storage.set(current(room), draft.stored)
    } catch (error) {
      // Keep the room queue until storage tells us which draft won.
      while (presence.get(room) === seats && roster(presence, room, now()).length) {
        const saved = await load(room, true).catch(() => null)
        if (saved === null) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          continue
        }
        if (saved?.stored.draftID !== draftID) break
        const committed = saved.doc.view.version === draft.doc.view.version && !!saved.stored.sent === !!sent
        saved.doc.ops = committed ? ops : previous
        if (committed) await publish(saved)
        else if (seats) live.set(seats, saved)
        break
      }
      throw error
    }
    return publish(draft)

    async function publish(saved: Draft) {
      if (opener && roster(presence, room, now()).some((m) => m.memberID === opener))
        editors.set(room, new Set([opener]))
      if (sent) {
        if (seats) pendingSends.add(seats)
        await deliver(room, saved, sent, seats)
      }
      if (seats) live.set(seats, saved)
      return op || opener ? announce(room, saved, seats, op) : view(room, saved)
    }
  }

  async function update({ stored, doc }: Draft, seat: Seat, request: Request) {
    const { room, draftID, memberID, seq, requestID, expectedVersion } = request
    if (seq === undefined ? requestID !== undefined : !Number.isSafeInteger(seq) || seq < 0)
      return "invalid_update" as const
    const hash = fingerprint(seat, request)
    const recent = stored.recent ?? []
    if (seq !== undefined && seq <= (stored.highest?.[memberID] ?? -1)) {
      const reply = recent.find((r) => r.memberID === memberID && r.seq === seq)
      if (!reply) return "request_expired" as const
      const { logLength, hash: savedHash, ...ack } = reply
      if (savedHash !== hash) return "request_id_conflict" as const
      const original = new SharedText(stored.log.slice(0, logLength))
      return { ...original.view, draftID, ...ack, replayed: true } satisfies SummaryAck
    }
    if (!hash) return "invalid_update" as const
    if (stored.sent) return "draft_sent" as const
    const previous = doc.ops
    const log = doc.append(stored.log, seat, request, hash, stored.horizon)
    if (log === "stale_base") return log
    if (!log) return "invalid_update" as const
    if (seq === undefined) {
      if (log === stored.log) return view(room, { stored, doc })
      return save(room, { stored: { ...stored, log }, doc }, undefined, previous)
    }
    const summary = view(room, { stored, doc })
    const stale = log === stored.log && expectedVersion !== undefined && expectedVersion !== summary.version
    const committedVersion = stale ? null : log.length
    const ack = { memberID, seq, committedVersion, ...(requestID !== undefined && { requestID }) }
    const reply = { hash, logLength: log.length, editors: summary.editors, ...ack }
    const highest = { ...stored.highest, [memberID]: seq }
    const seats = presence.get(room)
    for (const id of Object.keys(highest)) if (!seats?.has(id)) delete highest[id]
    const next = { ...stored, log, highest, recent: [...recent, reply].slice(-MAX_REPLIES) }
    if (recent.length === MAX_REPLIES) next.horizon = next.recent[0].logLength
    await save(room, { stored: next, doc }, undefined, previous)
    return { ...summary, ...ack, replayed: false } satisfies SummaryAck
  }

  function act(method: "open" | "update" | "send" | "catchUp", input: unknown) {
    const request = input as Request
    const { room, draftID } = request
    return serial(room, async () => {
      const seat = authenticate(presence, request, now())
      if (!seat) return "not_member" as const
      if (method === "update" && "update" in request) return "version_mismatch" as const
      const draft = await load(room)
      if (!authenticate(presence, request, now())) return "not_member" as const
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
      if (!draft) return "draft_sent" as const
      if (method === "catchUp") return catchUp(draft, request)
      if (draft.stored.draftID !== draftID) return "draft_sent" as const
      if (method === "update") return update(draft, seat, request)
      const { stored, doc } = draft
      if (stored.sent) return "draft_sent" as const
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
        const seats = presence.get(room)
        const draft = await load(room)
        if (seats && draft && !draft.stored.sent) await announce(room, draft, seats)
      }),
    snapshot: (room: RoomKey) =>
      serial(room, async () => {
        const draft = await load(room)
        return { ...position(room), ...(draft && { summary: view(room, draft) }) }
      }),
  }
}
