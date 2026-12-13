import { createHash, randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { authenticate, type Credentials, MAX_NAME, type Presence, roster, type Seat } from "./presence.ts"
import type { DraftChange, DraftRequest, Member, RoomKey, Summary, SummaryAck, SummaryEvent } from "./rpc.ts"
import { draftVersion, fingerprint, SharedText, type TextUpdate } from "./shared-text.ts"
import { forAgent } from "./summary.ts"

type Sent = Omit<Summary, "editors"> & { sentBy: Member }
type Reply = Pick<SummaryAck, "memberID" | "seq" | "requestID" | "editors" | "committedVersion"> & {
  position: number
  snapshot: string
  checksum: string
}
const MAX_REPLIES = 64
export type State = {
  draftID: string
  snapshot: string
  version: number
  sentBy?: Member
  recent: Reply[]
  highest: Record<string, number>
}
type Draft = { stored: State; doc: SharedText; log: TextUpdate[]; horizon: number }
type Request = Credentials & DraftRequest & DraftChange
type Attempt = { seq: number; hash: string; checksum: string; update: string }

function horizon({ version, recent }: State) {
  return Math.max(0, version - 64, recent[0]?.position ?? 0)
}

function checksum(draftID: string, reply: Omit<Reply, "checksum">) {
  const { memberID, seq, position, committedVersion, snapshot, editors, requestID } = reply
  const data = [draftID, memberID, seq, position, committedVersion, snapshot, editors, requestID]
  return createHash("sha256").update(JSON.stringify(data)).digest("hex")
}

function requireField(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid draft")
}

function record(value: unknown, keys?: string): Record<string, unknown> {
  requireField(value && typeof value === "object" && !Array.isArray(value))
  const allowed = keys?.split(" ")
  if (allowed) requireField(Object.keys(value).every((key) => allowed.includes(key)))
  return value as Record<string, unknown>
}

function nonnegative(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed()
}

function id(value: unknown): value is string {
  return (
    typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  )
}

function label(value: unknown): value is string | undefined {
  return value === undefined || (text(value) && value.length > 0 && [...value].length <= 128)
}

function member(value: unknown): Member {
  const { memberID, name, initial, icon, colour } = record(value, "memberID name initial icon colour")
  const { dark, light } = record(colour, "dark light")
  requireField(id(memberID) && text(name) && name && [...name].length <= MAX_NAME)
  requireField(text(initial) && initial && text(icon) && icon)
  requireField(text(dark) && text(light) && /^#[0-9a-f]{6}$/.test(dark) && /^#[0-9a-f]{6}$/.test(light))
  return { memberID, name, initial, icon, colour: { dark, light } }
}

export function decode(value: unknown) {
  const raw = typeof value === "object" && value !== null && !Array.isArray(value) ? record(value) : {}
  const { draftID, snapshot, version } = raw
  try {
    const { sentBy, highest, recent } = record(raw, "draftID snapshot version sentBy highest recent")
    requireField(id(draftID) && text(snapshot) && nonnegative(version) && (version > 0 || snapshot === ""))
    const counters: State["highest"] = {}
    for (const [seat, seq] of Object.entries(record(highest))) {
      requireField(id(seat) && nonnegative(seq))
      counters[seat] = seq
    }
    requireField(Array.isArray(recent) && recent.length <= MAX_REPLIES)
    const last = new Map<string, number>()
    let previous = 0
    const replies = recent.map((entry): Reply => {
      const r = record(entry, "memberID seq position committedVersion snapshot editors requestID checksum")
      const { memberID, seq, position, committedVersion, requestID } = r
      requireField(id(memberID) && nonnegative(seq) && seq > (last.get(memberID) ?? -1))
      requireField(nonnegative(position) && position >= previous && position <= version)
      requireField(committedVersion === null || committedVersion === position)
      requireField(
        text(r.snapshot) && (position !== 0 || r.snapshot === "") && (position !== version || r.snapshot === snapshot),
      )
      requireField(label(requestID))
      requireField(Array.isArray(r.editors))
      const reply = {
        memberID,
        seq,
        position,
        committedVersion,
        snapshot: r.snapshot,
        editors: r.editors.map(member),
        ...(requestID !== undefined && { requestID }),
      }
      const digest = checksum(draftID, reply)
      requireField(r.checksum === digest)
      last.set(memberID, seq)
      previous = position
      return { ...reply, checksum: digest }
    })
    for (const [seat, seq] of last) requireField(counters[seat] === seq)
    requireField(replies.length === MAX_REPLIES || Object.keys(counters).length === last.size)
    const stored: State = {
      draftID,
      snapshot,
      version,
      highest: counters,
      recent: replies,
      ...(sentBy !== undefined && { sentBy: member(sentBy) }),
    }
    return { stored, horizon: horizon(stored) }
  } catch {
    const recovered = text(snapshot) ? snapshot : ""
    const stored: State = {
      draftID: id(draftID) ? draftID : randomUUID(),
      snapshot: recovered,
      version: Math.max(nonnegative(version) ? version : 0, recovered ? 1 : 0),
      highest: {},
      recent: [],
    }
    return { stored, horizon: stored.version }
  }
}

function restore({ stored, horizon }: ReturnType<typeof decode>): Draft {
  const { snapshot, version } = stored
  return { stored, horizon, log: [], doc: new SharedText([], { snapshot, version }) }
}

// Plugin copies share a queue per room, even if the last seat leaves during a write.
const key = Symbol.for("opencode-together/summary@1")
type Rooms = {
  queue: Map<RoomKey, Promise<void>>
  live: WeakMap<Map<string, Seat>, Draft>
  attempts?: WeakMap<Seat, { draftID: string; requests: Attempt[] }>
  editors?: Map<RoomKey, Set<string>>
}
const shared = globalThis as typeof globalThis & { [key]?: Rooms }
shared[key] ??= { queue: new Map(), live: new WeakMap() }
shared[key].editors ??= new Map()
shared[key].attempts ??= new WeakMap()
const { queue, live, editors, attempts } = shared[key]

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
    if (stored.sentBy) return { draftID: stored.draftID, ...doc.view, sentBy: stored.sentBy, editors: [] }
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
    if (!entries.length) return
    const draft = restore(decode(entries[0].value))
    const { draftID, sentBy } = draft.stored
    if (sentBy) {
      const sent = { draftID, ...draft.doc.view, sentBy }
      if (!(await ctx.storage.get(receipt(room, sent)))) {
        await deliver(room, sent)
        await emit({ room, summary: { ...sent, editors: [] } })
      }
    }
    if (seats) live.set(seats, draft)
    return draft
  }

  async function persist(room: RoomKey, draft: Draft, opener?: string) {
    const seats = presence.get(room)
    if (seats) live.delete(seats)
    await ctx.storage.set(current(room), draft.stored)
    if (opener) editors.set(room, new Set([opener]))
    if (draft.stored.sentBy) {
      editors.delete(room)
      await deliver(room, { draftID: draft.stored.draftID, ...draft.doc.view, sentBy: draft.stored.sentBy })
    }
    if (seats) live.set(seats, draft)
  }

  async function save(room: RoomKey, draft: Draft, opener?: string) {
    await persist(room, draft, opener)
    return announce(room, draft)
  }

  async function update(draft: Draft, seat: Seat, request: Request) {
    const { stored, doc, log } = draft
    const { room, draftID, memberID, seq, requestID, expectedVersion } = request
    if (seq === undefined ? requestID !== undefined : !nonnegative(seq) || !label(requestID))
      return "invalid_update" as const
    const hash = fingerprint(seat, request)
    const { recent } = stored
    // A seat can survive a storage reload. Even a no-op at the current version has spent its seq.
    const memory = attempts.get(seat)
    const known = memory?.draftID === draftID ? memory.requests : []
    if (seq !== undefined && (seq <= (stored.highest[memberID] ?? -1) || seq <= (known.at(-1)?.seq ?? -1))) {
      const reply = recent.find((r) => r.memberID === memberID && r.seq === seq)
      const saved = known.find((r) => r.seq === seq)
      if (!reply || !saved || saved.checksum !== reply.checksum) return "request_expired" as const
      if (saved.hash !== hash) return "request_id_conflict" as const
      const { position, checksum: _, snapshot, ...ack } = reply
      return {
        text: snapshot,
        version: draftVersion(position, snapshot),
        update: saved.update,
        draftID,
        ...ack,
        replayed: true,
      } satisfies SummaryAck
    }
    if (!hash) return "invalid_update" as const
    if (stored.sentBy) return "draft_sent" as const
    if (stored.version === Number.MAX_SAFE_INTEGER) return "invalid_update" as const
    const history = doc.append(log, seat, request, hash, draft.horizon)
    if (history === "stale_base") {
      if (seq === undefined && expectedVersion !== undefined && expectedVersion !== doc.view.version)
        return view(room, draft)
      return history
    }
    if (!history) return "invalid_update" as const
    const summary = view(room, draft)
    const changed = history !== log
    const version = stored.version + Number(changed)
    const next = { ...stored, version, snapshot: summary.text }
    if (seq === undefined) {
      if (!changed) return summary
      return save(room, { stored: next, doc, log: history, horizon: horizon(next) })
    }
    const stale = !changed && expectedVersion !== undefined && expectedVersion !== summary.version
    const committedVersion = stale ? null : version
    const ack = { memberID, seq, committedVersion, ...(requestID !== undefined && { requestID }) }
    const reply = { ...ack, position: version, snapshot: summary.text, editors: summary.editors }
    const digest = checksum(draftID, reply)
    next.highest = { ...stored.highest, [memberID]: seq }
    next.recent = [...recent, { ...reply, checksum: digest }].slice(-MAX_REPLIES)
    const remember = (update: string) => {
      const requests = [...known, { seq: ack.seq, hash, checksum: digest, update }].slice(-MAX_REPLIES)
      attempts.set(seat, { draftID, requests })
    }
    try {
      await persist(room, { stored: next, doc, log: history, horizon: horizon(next) })
    } catch (error) {
      const saved = await load(room)
      if (saved?.stored.recent.at(-1)?.checksum === digest) remember(saved.doc.view.update)
      throw error
    }
    remember(summary.update)
    if (changed) await emit({ room, summary })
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
        if (!draft || draft.stored.sentBy) {
          const stored = { draftID: randomUUID(), snapshot: "", version: 0, recent: [], highest: {} }
          return save(room, restore({ stored, horizon: 0 }), id)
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
      if (stored.sentBy) return "draft_sent" as const
      if (request.expectedVersion !== undefined && request.expectedVersion !== doc.view.version)
        return view(room, draft)
      if (!stored.snapshot.trim()) return "empty_draft" as const
      return save(room, { ...draft, stored: { ...stored, sentBy: seat.member } })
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
        if (draft && !draft.stored.sentBy) await announce(room, draft)
      }),
    snapshot: (room: RoomKey) =>
      serial(room, async () => {
        const draft = await load(room)
        return draft ? { summary: view(room, draft) } : {}
      }),
  }
}
