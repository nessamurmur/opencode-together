import { expect } from "bun:test"
import { expire, type Presence, roster } from "../../../src/presence.ts"
import type { Joined, Member, Snapshot, Summary, SummaryAck } from "../../../src/rpc.ts"
import type { TextUpdate } from "../../../src/shared-text.ts"
import { forAgent } from "../../../src/summary.ts"
import * as Y from "../../../vendor/yjs/yjs.cjs"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"
import { freshRoom, type Seat, startRoom } from "./room.ts"

type Tag<T extends string> = { readonly tag: T; readonly value?: unknown }
type PhaseTag = "Open" | "Frozen" | "Delivered"
type ConnTag = "Connected" | "Disconnected" | "Expired"
type EventKindTag = "EvNone" | "EvRetryAck" | "EvReconnect" | "EvRejoin" | "EvRejoinDedup" | "EvStaleSend"

export type SummaryDraftEditId = { readonly draft: number; readonly author: number }

type PendingVariant =
  | { readonly tag: "NoPending"; readonly value: unknown[] }
  | { readonly tag: "PendingEdit"; readonly value: { edit: SummaryDraftEditId; seat: number; replyLost: boolean } }

type ClientModel = {
  readonly conn: Tag<ConnTag>
  readonly seat: number
  readonly knownDraft: number
  readonly knownLog: readonly SummaryDraftEditId[]
  readonly knownPhase: Tag<PhaseTag>
  readonly pending: PendingVariant
  readonly reviewed: boolean
  readonly authoredDraft: number
}

type ServerModel = {
  readonly draft: number
  readonly phase: Tag<PhaseTag>
  readonly log: readonly SummaryDraftEditId[]
  readonly frozenText: readonly SummaryDraftEditId[]
  readonly deliveredText: readonly SummaryDraftEditId[]
  readonly sentBy: number
  readonly liveSeats: Map<number, number>
  readonly editors: Set<number>
  readonly seenKeys: Set<{ draft: number; client: number; seat: number }>
}

export type SummaryDraftState = {
  readonly server: ServerModel
  readonly clients: Map<number, ClientModel>
  readonly oracle: {
    readonly acked: Set<SummaryDraftEditId>
    readonly delivered: Map<number, readonly SummaryDraftEditId[]>
    readonly frozenBy: Map<number, number>
    readonly reviewedAtFreeze: Map<number, readonly SummaryDraftEditId[]>
    readonly wasReviewedAtFreeze: Map<number, boolean>
    readonly rejoinMatched: boolean
    readonly lastEvent: Tag<EventKindTag>
  }
}

type StoredDraft = {
  draftID: string
  log: TextUpdate[]
  sent?: Omit<Summary, "editors"> & { sentBy: Member }
}

type PendingRequest = {
  edit: SummaryDraftEditId
  seatGen: number
  replyLost: boolean
  submitted?: {
    room: string
    memberID: string
    secret: string
    draftID: string
    version: string
    seq: number
    requestID: string
    diff: { start: number; remove: number; insert: string }
  }
}

type ClientRuntime = {
  id: number
  name: string
  conn: ConnTag
  seatGen: number
  seat: Seat
  knownDraftID: string
  knownVersion: string
  knownText: string
  knownLog: SummaryDraftEditId[]
  knownPhase: PhaseTag
  pending: PendingRequest | null
  reviewed: boolean
  reviewedVersion: string | null
  nextSeq: number
}

const presence: Presence = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1"))

function editToken(edit: SummaryDraftEditId): string {
  return `${edit.draft}:${edit.author};`
}

function parseTokens(text: string): SummaryDraftEditId[] {
  const out: SummaryDraftEditId[] = []
  let cursor = 0
  const re = /(\d+):(\d+);/g
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    if (match.index !== cursor) throw new Error(`Corrupted token stream in summary text: ${JSON.stringify(text)}`)
    out.push({ draft: Number(match[1]), author: Number(match[2]) })
    cursor = re.lastIndex
  }
  if (cursor !== text.length) throw new Error(`Trailing characters in summary text: ${JSON.stringify(text)}`)
  return out
}

function sortEdits(edits: readonly SummaryDraftEditId[]): SummaryDraftEditId[] {
  return [...edits].sort((a, b) => a.draft - b.draft || a.author - b.author)
}

function extractCommitLog(updates: readonly TextUpdate[]): SummaryDraftEditId[] {
  const doc = new Y.Doc()
  const counts = new Map<string, number>()
  const log: SummaryDraftEditId[] = []
  try {
    for (const entry of updates) {
      Y.applyUpdate(doc, Buffer.from(entry.update, "base64"))
      const tokens = parseTokens(doc.getText("text").toString())
      const nextCounts = new Map<string, number>()
      for (const t of tokens) {
        const key = editToken(t)
        nextCounts.set(key, (nextCounts.get(key) ?? 0) + 1)
      }
      for (const [key, count] of nextCounts) {
        const delta = count - (counts.get(key) ?? 0)
        for (let i = 0; i < delta; i++) {
          const [draft, author] = key.slice(0, -1).split(":").map(Number)
          log.push({ draft, author })
        }
      }
      counts.clear()
      for (const [k, v] of nextCounts) counts.set(k, v)
    }
  } finally {
    doc.destroy()
  }
  return log
}

function isErrorReply(value: unknown): value is { type: string; message: string } {
  return typeof value === "object" && value !== null && "type" in value && !("draftID" in value)
}

function sameEdit(a: SummaryDraftEditId, b: SummaryDraftEditId): boolean {
  return a.draft === b.draft && a.author === b.author
}

export function createSummaryDraftAdapter(): ItfAdapter<SummaryDraftState> {
  let server: Awaited<ReturnType<typeof startRoom>> | undefined
  let room = ""
  const prompts: { sessionID: string; id: string; text: string }[] = []
  const clients = new Map<number, ClientRuntime>()
  const memberToClient = new Map<string, number>()
  const draftIdToNum = new Map<string, number>()
  const deliveredDrafts = new Set<string>()
  const deliveredLogs = new Map<number, SummaryDraftEditId[]>()
  let lastEvent: EventKindTag = "EvNone"

  const storageKey = () => `summary/${encodeURIComponent(room)}/`
  const receiptKey = (draftID: string) => `sent/${encodeURIComponent(room)}/${draftID}`

  function storedDraft(): StoredDraft | undefined {
    return server?.storage.data.get(storageKey()) as StoredDraft | undefined
  }

  function registerDraft(draftID: string): number {
    const existing = draftIdToNum.get(draftID)
    if (existing !== undefined) return existing
    const num = draftIdToNum.size + 1
    draftIdToNum.set(draftID, num)
    return num
  }

  function currentServerPhase(stored: StoredDraft | undefined): PhaseTag {
    if (!stored?.sent) return "Open"
    return deliveredDrafts.has(stored.draftID) ? "Delivered" : "Frozen"
  }

  function currentServerLog(stored: StoredDraft | undefined): SummaryDraftEditId[] {
    return stored ? extractCommitLog(stored.log) : []
  }

  function syncClientFromServer(cl: ClientRuntime, summary: Summary, stored: StoredDraft | undefined) {
    const phase = currentServerPhase(stored)
    const log = currentServerLog(stored)
    cl.knownDraftID = summary.draftID
    cl.knownVersion = summary.version
    cl.knownText = summary.text
    cl.knownLog = log
    cl.knownPhase = phase
    cl.reviewed = false
    cl.reviewedVersion = null
  }

  function reconcilePending(cl: ClientRuntime, summary: Summary, stored: StoredDraft | undefined) {
    const pending = cl.pending
    if (!pending) return { deduped: false }
    const serverDraftNum = registerDraft(summary.draftID)
    const phase = currentServerPhase(stored)
    const tokens = parseTokens(summary.text)
    if (pending.edit.draft === serverDraftNum && phase === "Open") {
      if (tokens.some((t) => sameEdit(t, pending.edit))) {
        cl.pending = null
        return { deduped: true }
      }
      cl.pending = { edit: pending.edit, seatGen: cl.seatGen, replyLost: false }
      return { deduped: false }
    }
    const inDelivered =
      pending.edit.draft === serverDraftNum
        ? tokens.some((t) => sameEdit(t, pending.edit))
        : (deliveredLogs.get(pending.edit.draft)?.some((t) => sameEdit(t, pending.edit)) ?? false)
    cl.pending = null
    return { deduped: inDelivered }
  }

  async function requireServer() {
    if (!server) throw new Error("SummaryDraft adapter not initialized")
    return server
  }

  async function joinClient(id: number): Promise<Joined> {
    const srv = await requireServer()
    const joined = await srv.join(room, `C${id}`)
    memberToClient.set(joined.memberID, id)
    return joined
  }

  function clientRuntime(id: number): ClientRuntime {
    const cl = clients.get(id)
    if (!cl) throw new Error(`Unknown client ${id}`)
    return cl
  }

  async function handleTypeEdit(c: number) {
    const cl = clientRuntime(c)
    const draftNum = registerDraft(cl.knownDraftID)
    cl.pending = { edit: { draft: draftNum, author: c }, seatGen: cl.seatGen, replyLost: false }
    cl.reviewed = false
    cl.reviewedVersion = null
    lastEvent = "EvNone"
  }

  async function handleSubmitEdit(c: number, lost: boolean) {
    const srv = await requireServer()
    const cl = clientRuntime(c)
    const pending = cl.pending
    if (!pending) throw new Error(`Client ${c} has no pending edit to submit`)
    const token = editToken(pending.edit)
    const request =
      pending.submitted && pending.submitted.memberID === cl.seat.memberID
        ? pending.submitted
        : {
            ...cl.seat,
            draftID: cl.knownDraftID,
            version: cl.knownVersion,
            seq: ++cl.nextSeq,
            requestID: `req-${cl.seat.memberID}-${cl.nextSeq}`,
            diff: { start: cl.knownText.length, remove: 0, insert: token },
          }
    pending.submitted = request
    const reply = await srv.call("update", request)
    if (lost) {
      if (isErrorReply(reply)) throw new Error(`Expected lost-reply edit to succeed, got ${reply.type}`)
      pending.replyLost = true
      lastEvent = "EvNone"
      return
    }
    if (isErrorReply(reply)) {
      if (reply.type !== "draft_sent") throw new Error(`Unexpected update error: ${reply.type} (${reply.message})`)
      const snap = (await srv.call("snapshot", cl.seat)) as Snapshot
      if (!snap.summary) throw new Error("Missing summary after draft_sent")
      syncClientFromServer(cl, snap.summary, storedDraft())
      cl.pending = null
      lastEvent = "EvNone"
      return
    }
    const ack = reply as SummaryAck
    const stored = storedDraft()
    if (ack.replayed) {
      const snap = (await srv.call("snapshot", cl.seat)) as Snapshot
      if (!snap.summary) throw new Error("Missing summary after replayed ack")
      const wasOpen =
        currentServerPhase(stored) === "Open" && registerDraft(snap.summary.draftID) === pending.edit.draft
      syncClientFromServer(cl, snap.summary, stored)
      cl.pending = null
      lastEvent = wasOpen ? "EvRetryAck" : "EvNone"
      return
    }
    syncClientFromServer(cl, ack, stored)
    cl.pending = null
    lastEvent = "EvNone"
  }

  async function handleSync(c: number) {
    const srv = await requireServer()
    const cl = clientRuntime(c)
    await srv.call("catchUp", { ...cl.seat, draftID: cl.knownDraftID, version: cl.knownVersion })
    const snap = (await srv.call("snapshot", cl.seat)) as Snapshot
    if (!snap.summary) throw new Error("Missing summary on Sync")
    const stored = storedDraft()
    reconcilePending(cl, snap.summary, stored)
    syncClientFromServer(cl, snap.summary, stored)
    lastEvent = "EvNone"
  }

  async function handleDisconnect(c: number) {
    const cl = clientRuntime(c)
    cl.conn = "Disconnected"
    cl.reviewed = false
    cl.reviewedVersion = null
    lastEvent = "EvNone"
  }

  async function handleReconnect(c: number) {
    const srv = await requireServer()
    const cl = clientRuntime(c)
    const beat = await srv.beat(cl.seat)
    if (isErrorReply(beat)) throw new Error(`Reconnect heartbeat failed: ${beat.type}`)
    const snap = (await srv.call("snapshot", cl.seat)) as Snapshot
    if (!snap.summary) throw new Error("Missing summary on Reconnect")
    const stored = storedDraft()
    reconcilePending(cl, snap.summary, stored)
    syncClientFromServer(cl, snap.summary, stored)
    cl.conn = "Connected"
    lastEvent = "EvReconnect"
  }

  async function handleExpireSeat(c: number) {
    const srv = await requireServer()
    const other = c === 1 ? 2 : 1
    const otherCl = clientRuntime(other)
    const live = roster(presence, room, srv.clock.now).map((m) => m.memberID)
    if (live.includes(otherCl.seat.memberID)) {
      srv.clock.now += 10_000
      const beat = await srv.beat(otherCl.seat)
      if (isErrorReply(beat)) throw new Error(`Peer keepalive beat failed: ${beat.type}`)
      srv.clock.now += 5_000
    } else {
      srv.clock.now += 15_000
    }
    expire(presence, srv.clock.now)
    lastEvent = "EvNone"
  }

  async function handleRejectExpiredSeat(c: number) {
    const srv = await requireServer()
    const cl = clientRuntime(c)
    const beat = await srv.beat(cl.seat)
    if (!isErrorReply(beat) || beat.type !== "not_member") {
      throw new Error(`Expected not_member for expired seat ${c}, got ${JSON.stringify(beat)}`)
    }
    cl.conn = "Expired"
    cl.reviewed = false
    cl.reviewedVersion = null
    lastEvent = "EvNone"
  }

  async function handleRejoin(c: number) {
    const srv = await requireServer()
    const cl = clientRuntime(c)
    const joined = await joinClient(c)
    cl.seat = { room, memberID: joined.memberID, secret: joined.secret }
    cl.seatGen += 1
    cl.conn = "Connected"
    cl.nextSeq = 0
    let summary = joined.summary
    const stored = storedDraft()
    if (!summary?.sentBy) {
      const opened = await srv.call("open", cl.seat)
      if (isErrorReply(opened)) throw new Error(`Rejoin open failed: ${opened.type}`)
      summary = opened as Summary
    }
    if (!summary) throw new Error("Missing summary on Rejoin")
    const { deduped } = reconcilePending(cl, summary, stored)
    syncClientFromServer(cl, summary, stored)
    lastEvent = deduped ? "EvRejoinDedup" : "EvRejoin"
  }

  async function handleReview(c: number) {
    const cl = clientRuntime(c)
    cl.reviewed = true
    cl.reviewedVersion = cl.knownVersion
    lastEvent = "EvNone"
  }

  async function handleSend(c: number, lost: boolean) {
    const srv = await requireServer()
    const cl = clientRuntime(c)
    const payload: Record<string, unknown> = { ...cl.seat, draftID: cl.knownDraftID }
    if (cl.reviewedVersion !== null) {
      payload.expectedVersion = cl.reviewedVersion
    }
    const reply = await srv.call("send", payload)
    if (isErrorReply(reply)) {
      if (reply.type !== "draft_sent") throw new Error(`Unexpected send error: ${reply.type} (${reply.message})`)
      const snap = (await srv.call("snapshot", cl.seat)) as Snapshot
      if (!snap.summary) throw new Error("Missing summary after draft_sent on Send")
      syncClientFromServer(cl, snap.summary, storedDraft())
      lastEvent = "EvNone"
      return
    }
    const summary = reply as Summary
    if (!summary.sentBy) {
      syncClientFromServer(cl, summary, storedDraft())
      lastEvent = "EvStaleSend"
      return
    }
    if (!lost) syncClientFromServer(cl, summary, storedDraft())
    lastEvent = "EvNone"
  }

  async function handleDeliver() {
    const srv = await requireServer()
    const stored = storedDraft()
    if (!stored?.sent) throw new Error("Deliver called without a frozen/sent draft in storage")
    const draftNum = registerDraft(stored.draftID)
    const prompt = prompts.find((p) => p.id === `msg_${stored.draftID}`)
    if (!prompt) throw new Error(`Missing prompt for draft ${stored.draftID}`)
    const expectedPromptText = forAgent({
      kind: "summarized",
      from: stored.sent.sentBy.name,
      edited: stored.sent.text,
    })
    if (expectedPromptText === undefined) throw new Error("Expected non-empty formatted prompt text")
    expect(prompt).toEqual({ sessionID: room, id: `msg_${stored.draftID}`, text: expectedPromptText })
    const receipt = srv.storage.data.get(receiptKey(stored.draftID))
    expect(receipt).toEqual({ sentBy: stored.sent.sentBy, text: stored.sent.text })
    deliveredDrafts.add(stored.draftID)
    deliveredLogs.set(draftNum, extractCommitLog(stored.log))
    lastEvent = "EvNone"
  }

  async function handleOpenNextDraft(c: number) {
    const srv = await requireServer()
    const cl = clientRuntime(c)
    const opened = await srv.call("open", cl.seat)
    if (isErrorReply(opened)) throw new Error(`OpenNextDraft failed: ${opened.type}`)
    const summary = opened as Summary
    registerDraft(summary.draftID)
    const stored = storedDraft()
    reconcilePending(cl, summary, stored)
    syncClientFromServer(cl, summary, stored)
    lastEvent = "EvNone"
  }

  return {
    name: "SummaryDraft",
    stateVar: "s",

    async init() {
      room = freshRoom()
      server = await startRoom(0, async (req) => {
        prompts.push({ sessionID: room, id: (req as { id?: string }).id ?? "", text: req.text })
      })
      const joined1 = await joinClient(1)
      const joined2 = await joinClient(2)
      const seat1: Seat = { room, memberID: joined1.memberID, secret: joined1.secret }
      const seat2: Seat = { room, memberID: joined2.memberID, secret: joined2.secret }
      const open1 = (await server.call("open", seat1)) as Summary
      const open2 = (await server.call("open", seat2)) as Summary
      registerDraft(open1.draftID)
      for (const [id, seat, summary] of [
        [1, seat1, open1],
        [2, seat2, open2],
      ] as const) {
        clients.set(id, {
          id,
          name: `C${id}`,
          conn: "Connected",
          seatGen: 1,
          seat,
          knownDraftID: summary.draftID,
          knownVersion: summary.version,
          knownText: summary.text,
          knownLog: [],
          knownPhase: "Open",
          pending: null,
          reviewed: false,
          reviewedVersion: null,
          nextSeq: 0,
        })
      }
    },

    async step(step: ItfStep<SummaryDraftState>) {
      const c = step.picks.c as number | undefined
      const lost = Boolean(step.picks.lost)
      const requireClient = () => {
        if (c === undefined) throw new Error(`Action ${step.action} missing client pick`)
        return c
      }
      switch (step.action) {
        case "TypeEdit":
          return handleTypeEdit(requireClient())
        case "SubmitEdit":
          return handleSubmitEdit(requireClient(), lost)
        case "Sync":
          return handleSync(requireClient())
        case "Disconnect":
          return handleDisconnect(requireClient())
        case "Reconnect":
          return handleReconnect(requireClient())
        case "ExpireSeat":
          return handleExpireSeat(requireClient())
        case "RejectExpiredSeat":
          return handleRejectExpiredSeat(requireClient())
        case "Rejoin":
          return handleRejoin(requireClient())
        case "Review":
          return handleReview(requireClient())
        case "Send":
          return handleSend(requireClient(), lost)
        case "Deliver":
          return handleDeliver()
        case "OpenNextDraft":
          return handleOpenNextDraft(requireClient())
        default:
          throw new Error(`Unhandled SummaryDraft action: ${step.action}`)
      }
    },

    projectModel(model: SummaryDraftState) {
      const srv = model.server
      const clientViews: Record<number, unknown> = {}
      for (const id of [1, 2]) {
        const cl = model.clients.get(id)
        if (!cl) throw new Error(`Missing model client ${id}`)
        clientViews[id] = {
          conn: cl.conn.tag,
          seat: cl.seat,
          knownDraft: cl.knownDraft,
          knownLog: cl.knownLog,
          knownPhase: cl.knownPhase.tag,
          pending:
            cl.pending.tag === "NoPending"
              ? null
              : {
                  edit: cl.pending.value.edit,
                  seat: cl.pending.value.seat,
                  replyLost: cl.pending.value.replyLost,
                },
          reviewed: cl.reviewed,
        }
      }
      return {
        server: {
          draft: srv.draft,
          phase: srv.phase.tag,
          log: srv.log,
          textEdits: sortEdits(srv.log),
          frozenText: srv.frozenText,
          deliveredText: srv.deliveredText,
          sentBy: srv.sentBy,
          liveSeats: {
            1: (srv.liveSeats.get(1) ?? 0) > 0,
            2: (srv.liveSeats.get(2) ?? 0) > 0,
          },
          editors: [...srv.editors].sort((a, b) => a - b),
        },
        clients: clientViews,
        lastEvent: model.oracle.lastEvent.tag,
      }
    },

    async projectCode() {
      const srv = await requireServer()
      const snap = await srv.snapshot(room)
      const stored = storedDraft()
      const summary = snap.summary
      if (!summary || !stored) throw new Error("Missing summary or stored draft in code state")
      const draftNum = registerDraft(summary.draftID)
      const phase = currentServerPhase(stored)
      const log = currentServerLog(stored)
      const textEdits = sortEdits(parseTokens(summary.text))
      const frozenText = stored.sent ? extractCommitLog(stored.log) : []
      if (stored.sent) expect(stored.sent.text).toBe(summary.text)
      const deliveredText = phase === "Delivered" ? (deliveredLogs.get(draftNum) ?? []) : []
      const sentBy = summary.sentBy ? (memberToClient.get(summary.sentBy.memberID) ?? -1) : 0
      const liveMemberIds = new Set(snap.members.map((m) => m.memberID))
      const editors = summary.editors.map((m) => memberToClient.get(m.memberID) ?? -1).sort((a, b) => a - b)

      const clientViews: Record<number, unknown> = {}
      for (const id of [1, 2]) {
        const cl = clientRuntime(id)
        clientViews[id] = {
          conn: cl.conn,
          seat: cl.seatGen,
          knownDraft: registerDraft(cl.knownDraftID),
          knownLog: cl.knownLog,
          knownPhase: cl.knownPhase,
          pending: cl.pending
            ? {
                edit: cl.pending.edit,
                seat: cl.pending.seatGen,
                replyLost: cl.pending.replyLost,
              }
            : null,
          reviewed: cl.reviewed,
        }
      }

      return {
        server: {
          draft: draftNum,
          phase,
          log,
          textEdits,
          frozenText,
          deliveredText,
          sentBy,
          liveSeats: {
            1: liveMemberIds.has(clientRuntime(1).seat.memberID),
            2: liveMemberIds.has(clientRuntime(2).seat.memberID),
          },
          editors,
        },
        clients: clientViews,
        lastEvent,
      }
    },

    async cleanup() {
      if (!server) return
      for (const { member, secret } of presence.get(room)?.values() ?? []) {
        await server.leave({ room, memberID: member.memberID, secret })
      }
      await server.stop()
      server = undefined
    },
  }
}
