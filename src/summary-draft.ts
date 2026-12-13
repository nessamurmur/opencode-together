import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { authenticate, type Credentials, type Presence, roster, type Seat } from "./presence.ts"
import type { DraftChange, DraftRequest, Member, RoomKey, Summary, SummaryAck, SummaryEvent } from "./rpc.ts"
import { fingerprint, SharedText, type TextUpdate } from "./shared-text.ts"
import { forAgent } from "./summary.ts"

type Sent = Omit<Summary, "editors"> & { sentBy: Member }
type Reply = Pick<SummaryAck, "memberID" | "seq" | "requestID" | "editors" | "committedVersion"> & {
  hash: string
  logLength: number
}
const MAX_REPLIES = 64
const MAX_HISTORY = 64
type Stored = {
  draftID: string
  log: TextUpdate[]
  sent?: Sent
  recent?: Reply[]
  horizon?: number
  snapshotAt?: number
  highest?: Record<string, number>
}
export type State = Stored & Required<Pick<Stored, "recent" | "highest" | "horizon">>
type Draft = { stored: State; doc: SharedText }
type Request = Credentials & DraftRequest & DraftChange

const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0

function newest(replies: Reply[]) {
  const unique = new Map<string, Reply>()
  for (const reply of replies.toSorted((a, b) => a.logLength - b.logLength)) {
    const key = `${reply.memberID}:${reply.seq}`
    unique.delete(key)
    unique.set(key, reply)
  }
  // Sequence numbers order one seat's replies. Preserve delivery order across seats at the same version.
  const ordered = [...unique.values()]
  for (const slots of Map.groupBy(ordered.keys(), (i) => ordered[i].memberID).values()) {
    const group = slots.map((i) => ordered[i]).sort((a, b) => a.logLength - b.logLength || a.seq - b.seq)
    for (const [i, slot] of slots.entries()) ordered[slot] = group[i]
  }
  return ordered.slice(-MAX_REPLIES)
}

function retryWindow(stored: Stored, boundary: number) {
  const counters = new Map(Object.entries(stored.highest ?? {}).filter(([, seq]) => nonnegative(seq)))
  const replies: Reply[] = []
  for (const reply of Array.isArray(stored.recent) ? stored.recent : []) {
    if (typeof reply?.memberID !== "string" || !nonnegative(reply.seq)) continue
    const { memberID, seq, logLength, committedVersion } = reply
    counters.set(memberID, Math.max(counters.get(memberID) ?? -1, seq))
    if (!nonnegative(logLength) || logLength < boundary || logLength > stored.log.length) continue
    if (committedVersion !== null && committedVersion !== logLength) continue
    if (typeof reply.hash !== "string" || !Array.isArray(reply.editors)) continue
    replies.push(reply)
  }
  return { highest: Object.fromEntries(counters), recent: newest(replies) }
}

function normalize(persisted: Stored): State {
  const { snapshotAt = 0, ...stored } = persisted
  const { log } = stored
  const end = log.length
  const boundary = nonnegative(snapshotAt) && snapshotAt <= end ? snapshotAt : 0
  const { recent, highest } = retryWindow(stored, boundary)

  // Yjs needs the entire log. Bound the suffix available to sequenced edits by its first usable base.
  const start = Math.max(boundary, end - MAX_HISTORY)
  const positions = new Set(recent.map((reply) => reply.logLength))
  if (!SharedText.validHistory(log, boundary, start, positions)) {
    const last = log[end - 1]
    const { version } = new SharedText(log).view
    const fixed =
      version === last.version ? log : log.with(-1, { ...last, request: last.request ?? last.version, version })
    return { ...stored, log: fixed, snapshotAt: end, recent: [], highest, horizon: end }
  }
  const horizon = Math.max(start, recent[0]?.logLength ?? 0)
  return { ...stored, ...(boundary && { snapshotAt: boundary }), recent, highest, horizon }
}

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
    if (cached?.doc instanceof SharedText) return cached
    const { entries } = await ctx.storage.scan({ prefix: current(room), limit: 1 })
    const persisted = entries[0]?.value as Stored | undefined
    if (!persisted) return
    const stored = normalize(persisted)
    if (stored.sent && !(await ctx.storage.get(receipt(room, stored.sent)))) {
      await deliver(room, stored.sent)
      await emit({ room, summary: { ...stored.sent, editors: [] } })
    }
    const draft = { stored, doc: new SharedText(stored.log) }
    if (seats) live.set(seats, draft)
    return draft
  }

  async function persist(room: RoomKey, draft: Draft, opener?: string) {
    const seats = presence.get(room)
    if (seats) live.delete(seats)
    await ctx.storage.set(current(room), draft.stored)
    if (opener) editors.set(room, new Set([opener]))
    if (draft.stored.sent) {
      editors.delete(room)
      await deliver(room, draft.stored.sent)
    }
    if (seats) live.set(seats, draft)
  }

  async function save(room: RoomKey, draft: Draft, opener?: string) {
    await persist(room, draft, opener)
    return announce(room, draft)
  }

  async function update({ stored, doc }: Draft, seat: Seat, request: Request) {
    const { room, draftID, memberID, seq, requestID, expectedVersion } = request
    if (seq === undefined ? requestID !== undefined : !nonnegative(seq)) return "invalid_update" as const
    const hash = fingerprint(seat, request)
    const { recent } = stored
    if (seq !== undefined && seq <= (stored.highest[memberID] ?? -1)) {
      const reply = recent.find((r) => r.memberID === memberID && r.seq === seq)
      if (!reply) return "request_expired" as const
      const { logLength, hash: savedHash, ...ack } = reply
      if (savedHash !== hash) return "request_id_conflict" as const
      const original = new SharedText(stored.log.slice(0, logLength))
      return { ...original.view, draftID, ...ack, replayed: true } satisfies SummaryAck
    }
    if (!hash) return "invalid_update" as const
    if (stored.sent) return "draft_sent" as const
    const log = doc.append(stored.log, seat, request, hash, stored.horizon)
    if (log === "stale_base") return log
    if (!log) return "invalid_update" as const
    const horizon = Math.max(stored.horizon, log.length - MAX_HISTORY)
    if (seq === undefined) {
      if (log === stored.log) return view(room, { stored, doc })
      return save(room, { stored: { ...stored, log, horizon }, doc })
    }
    const summary = view(room, { stored, doc })
    const stale = log === stored.log && expectedVersion !== undefined && expectedVersion !== summary.version
    const committedVersion = stale ? null : log.length
    const ack = { memberID, seq, committedVersion, ...(requestID !== undefined && { requestID }) }
    const reply = { hash, logLength: log.length, editors: summary.editors, ...ack }
    const highest = { ...stored.highest, [memberID]: seq }
    const seats = presence.get(room)
    for (const id of Object.keys(highest)) if (!seats?.has(id)) delete highest[id]
    const next = { ...stored, log, horizon, highest, recent: [...recent, reply].slice(-MAX_REPLIES) }
    if (recent.length === MAX_REPLIES) next.horizon = Math.max(horizon, next.recent[0].logLength)
    await persist(room, { stored: next, doc })
    if (log !== stored.log) await emit({ room, summary })
    return { ...summary, ...ack, replayed: false } satisfies SummaryAck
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
          const stored = { draftID: randomUUID(), log: [], highest: {}, recent: [], horizon: 0 }
          return save(room, { stored, doc: new SharedText() }, id)
        }
        const ids = editors.get(room) ?? new Set<string>()
        if (ids.has(id)) return view(room, draft)
        ids.add(id)
        editors.set(room, ids)
        return announce(room, draft)
      }
      if (!draft || draft.stored.draftID !== draftID) return "draft_sent" as const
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
