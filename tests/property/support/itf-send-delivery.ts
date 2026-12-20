import { expect } from "bun:test"
import { randomUUID } from "node:crypto"
import { join, leave, type Presence, roster } from "../../../src/presence.ts"
import { summaryRequestID } from "../../../src/rpc.ts"
import { SharedText } from "../../../src/shared-text.ts"
import { summaryDrafts } from "../../../src/summary-draft.ts"
import { type Generation, type RoomRecord, summaryStorage } from "../../../src/summary-storage.ts"
import { isolatedRoom } from "./isolated-room.ts"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"

type FreezeRecordModel = {
  readonly id: number
  readonly sender: number
  readonly version: number
  readonly text: number
  readonly msgId: number
  readonly proof: readonly [number, number, number]
}

type CloseRecordModel = {
  readonly kind: "none" | "delivered" | "delivery_unknown"
  readonly freezeId: number
  readonly reconciledBy: number
  readonly retainedText: number
}

type WorkerStateModel = {
  readonly id: number
  readonly state: "idle" | "claimed" | "prompting" | "accepted" | "retry_close"
  readonly freezeId: number
  readonly observedClaim: boolean
}

type RoomStateModel = {
  readonly draft: number
  readonly predecessor: number
  readonly version: number
  readonly text: number
  readonly phase: "open" | "frozen" | "delivered" | "delivery_unknown"
  readonly freeze: FreezeRecordModel
  readonly claim: "none" | "claimed" | "legacy"
  readonly close: CloseRecordModel
}

export type SendDeliveryState = {
  readonly store: RoomStateModel
  readonly mem: RoomStateModel
  readonly uncertain: boolean
  readonly worker: WorkerStateModel
  readonly members: Set<number>
  readonly oracle: {
    readonly msg: Map<number, string>
    readonly calls: Map<number, number>
    readonly accepted: Map<number, number>
    readonly everAcc: Set<number>
    readonly ver: Map<number, number>
    readonly rev: Map<number, number>
    readonly frozenRev: Map<number, number>
    readonly freeze: Map<number, FreezeRecordModel>
    readonly owner: WorkerStateModel
    readonly authorized: Set<number>
    readonly close: Map<number, CloseRecordModel>
    readonly closeWrites: Map<number, number>
    readonly recBy: Map<number, number>
    readonly recMem: Map<number, Set<number>>
    readonly recEligible: Map<number, boolean>
    readonly sentBy: Map<number, number>
    readonly created: Set<number>
    readonly pred: Map<number, number>
    readonly legacy: Set<number>
    readonly confirmed: Set<number>
    readonly roomOp: string
  }
}

export function createSendDeliveryAdapter(): ItfAdapter<SendDeliveryState> {
  let env: ReturnType<typeof isolatedRoom> | undefined
  let drafts: ReturnType<ReturnType<typeof isolatedRoom>["home"]["start"]> | undefined
  const seats = new Map<number, { room: string; memberID: string; secret: string }>()
  const memberToSeat = new Map<string, number>()
  const draftNumToId = new Map<number, string>()
  const draftIdToNum = new Map<string, number>()
  const draftPredecessor = new Map<string, number>()
  const seqByKey = new Map<string, number>()
  const reviewedVersion = new Map<number, string>()
  let origSet: ((key: string, value: unknown) => Promise<void>) | undefined

  function requireEnv() {
    if (!env || !drafts || !origSet) throw new Error("SendDelivery adapter not initialized")
    return { env, drafts, origSet }
  }

  function seatCreds(seatNum: number) {
    const s = seats.get(seatNum)
    if (!s) throw new Error(`Unknown seat ${seatNum}`)
    return s
  }

  function seatMember(seatNum: number) {
    const { env: e } = requireEnv()
    const creds = seatCreds(seatNum)
    const found = e.presence.get(e.room)?.get(creds.memberID)?.member
    if (!found) throw new Error(`Seat ${seatNum} is not in presence`)
    return found
  }

  function nextSeq(draftID: string, memberID: string): number {
    const k = `${draftID}:${memberID}`
    const n = (seqByKey.get(k) ?? 0) + 1
    seqByKey.set(k, n)
    return n
  }

  function registerDraft(num: number, id: string, pred: number) {
    draftNumToId.set(num, id)
    draftIdToNum.set(id, num)
    draftPredecessor.set(id, pred)
  }

  async function readDurable(): Promise<Generation> {
    const { env: e } = requireEnv()
    return summaryStorage(e.home.storage, e.room, "home").read()
  }

  async function withStorageFault(mode: "ok" | "lost" | "failed", fn: () => Promise<unknown>) {
    if (mode === "ok") return fn()
    const { env: e, origSet: baseSet } = requireEnv()
    e.home.storage.set = async (key, value) => {
      e.home.storage.set = baseSet
      if (mode === "lost") {
        await baseSet(key, value)
        throw new Error("lost acknowledgement")
      }
      throw new Error("save failed")
    }
    try {
      await expect(fn()).rejects.toThrow(mode === "lost" ? "lost acknowledgement" : "save failed")
    } finally {
      e.home.storage.set = baseSet
    }
  }

  async function handleEdit(seatNum: number) {
    const { drafts: d } = requireEnv()
    const seat = seatCreds(seatNum)
    const gen = await readDurable()
    const draftID = gen.head.draftID
    if (!draftID || gen.head.version === null) throw new Error("Edit called with no open draft")
    const text = new SharedText(gen.head.log).view.text
    const seq = nextSeq(draftID, seat.memberID)
    const res = await d.commit({
      ...seat,
      protocol: "v2",
      method: "update",
      draftID,
      version: gen.head.version,
      seq,
      requestID: summaryRequestID(draftID, seat.memberID, seq),
      diff: { start: text.length, remove: 0, insert: "A" },
    })
    if (typeof res === "string" || !("reply" in res) || !res.reply) {
      throw new Error(`Edit failed: ${JSON.stringify(res)}`)
    }
    expect(res.reply.text.length).toBe(text.length + 1)
  }

  async function handleReview(seatNum: number) {
    const gen = await readDurable()
    if (gen.head.version === null) throw new Error("Review called without draft version")
    reviewedVersion.set(seatNum, gen.head.version)
  }

  async function handleImportLegacy() {
    const { env: e, drafts: d } = requireEnv()
    d.stop()
    e.home.storage.data.clear()

    // Create a real legacy v1 draft with one edit ("A") and an unreceipted Send using an isolated
    // presence map (so the room's current members are untouched), then activate migration through
    // real summaryDrafts.activate -> summaryStorage.migrate -> importDraft.
    const legacyPresence: Presence = new Map()
    const legacySeat = join(legacyPresence, e.room, "Ada", e.clock.now)
    memberToSeat.set(legacySeat.member.memberID, 1)
    const legacyCreds = { room: e.room, memberID: legacySeat.member.memberID, secret: legacySeat.secret }
    const legacyDrafts = summaryDrafts(
      {
        location: { directory: "home" },
        storage: e.home.storage,
        session: e.home.session,
      } as unknown as Parameters<typeof summaryDrafts>[0],
      legacyPresence,
      () => e.clock.now,
      async () => {},
      () => false,
    )
    try {
      const opened = await legacyDrafts.act("open", legacyCreds)
      if (typeof opened === "string" || !opened || !("draftID" in opened)) {
        throw new Error(`Legacy open failed: ${JSON.stringify(opened)}`)
      }
      const { draftID } = opened
      const edited = await legacyDrafts.act("update", {
        ...legacyCreds,
        draftID,
        version: "",
        diff: { start: 0, remove: 0, insert: "A" },
      })
      if (typeof edited === "string" || !edited || !("version" in edited)) {
        throw new Error(`Legacy update failed: ${JSON.stringify(edited)}`)
      }
      await legacyDrafts.act("send", { ...legacyCreds, draftID, expectedVersion: edited.version })
      // Remove the receipt so migration imports the legacy Send as unconfirmed ("attempted").
      await e.home.storage.remove(`sent/${encodeURIComponent(e.room)}/${draftID}`)
    } finally {
      legacyDrafts.stop()
    }

    drafts = e.home.start()
    await drafts.activate(e.room)
    const migrated = await readDurable()
    if (!migrated.head.draftID) throw new Error("Migrated legacy draft missing draftID")
    registerDraft(1, migrated.head.draftID, 0)
    reviewedVersion.clear()
  }

  async function handleFreeze(seatNum: number, lost: boolean) {
    const { drafts: d } = requireEnv()
    const seat = seatCreds(seatNum)
    const gen = await readDurable()
    const draftID = gen.head.draftID
    if (!draftID) throw new Error("Freeze called without draft")
    const expectedVersion = reviewedVersion.get(seatNum) ?? gen.head.version ?? ""
    const seq = nextSeq(draftID, seat.memberID)
    await withStorageFault(lost ? "lost" : "ok", async () => {
      const res = await d.commit({
        ...seat,
        protocol: "v2",
        method: "send",
        draftID,
        seq,
        requestID: summaryRequestID(draftID, seat.memberID, seq),
        expectedVersion,
      })
      if (typeof res === "string" || !("reply" in res) || !res.reply) {
        throw new Error(`Freeze failed: ${JSON.stringify(res)}`)
      }
    })
    reviewedVersion.clear()
  }

  async function handleClaimAttempt(lost: boolean) {
    const { env: e, drafts: d } = requireEnv()
    const gen = await readDurable()
    const send = gen.head.send
    if (!send || !("freeze" in send)) throw new Error("ClaimAttempt without frozen Send")
    const attempt: RoomRecord = {
      ...send.freeze,
      kind: "attempt",
      offset: gen.head.offset + 1,
      result: null,
    }
    await withStorageFault(lost ? "lost" : "ok", () => d.append(e.room, [attempt], gen.retry))
  }

  async function handlePersistDeliveredClose(result: "saved" | "lost" | "failed") {
    const { env: e, drafts: d } = requireEnv()
    const gen = await readDurable()
    const send = gen.head.send
    if (!send || !("freeze" in send)) throw new Error("PersistDeliveredClose without claimed Send")
    const close: RoomRecord = {
      ...send.freeze,
      kind: "close",
      offset: gen.head.offset + 1,
      result: "delivered",
    }
    const mode = result === "saved" ? "ok" : result
    await withStorageFault(mode, () => d.append(e.room, [close], gen.retry))
  }

  async function handleRetryReceipt() {
    const { env: e, drafts: d } = requireEnv()
    const gen = await readDurable()
    const send = gen.head.send
    if (!send || !("freeze" in send)) throw new Error("RetryReceipt without frozen Send")
    if (send.status === "delivered") return
    const close: RoomRecord = {
      ...send.freeze,
      kind: "close",
      offset: gen.head.offset + 1,
      result: "delivered",
    }
    await d.append(e.room, [close], gen.retry)
  }

  async function handlePublishSentBy() {
    const gen = await readDurable()
    expect(gen.head.send?.status).toBe("delivered")
  }

  async function handleReconcile(seatNum: number, lost: boolean) {
    const { env: e, drafts: d } = requireEnv()
    const seat = seatCreds(seatNum)
    const gen = await readDurable()
    const send = gen.head.send
    if (!send) throw new Error("Reconcile without active Send")
    if ("legacy" in send) {
      await withStorageFault(lost ? "lost" : "ok", async () => {
        const res = await d.commit({ ...seat, protocol: "v2", method: "open" })
        if (typeof res === "string") throw new Error(`Legacy reconcile open failed: ${res}`)
      })
      return
    }
    const close: RoomRecord = {
      ...send.freeze,
      kind: "close",
      offset: gen.head.offset + 1,
      writer: seatMember(seatNum),
      seat: seat.memberID,
      result: "delivery_unknown",
    }
    await withStorageFault(lost ? "lost" : "ok", () => d.append(e.room, [close], gen.retry))
  }

  async function handleReplaceDraft(model: SendDeliveryState) {
    const { env: e, drafts: d } = requireEnv()
    const gen = await readDurable()
    const prevDraftID = gen.head.draftID
    if (!prevDraftID || !gen.head.send) throw new Error("ReplaceDraft without closed draft")

    const liveSeatNums = [...model.members].sort((a, b) => a - b)
    const isLegacy = "legacy" in gen.head.send

    // prepareOpen creates draft 2 directly via v2 open for non-legacy closed drafts when a member is present.
    // For legacy delivery_unknown drafts, prepareOpen intentionally keeps the imported draft read-only on open
    // (src/summary-draft.ts:919), while summary-storage.ts fold accepts an explicit create record via append.
    if (!isLegacy && liveSeatNums.length > 0) {
      const opener = seatCreds(liveSeatNums[0])
      const opened = await d.commit({ ...opener, protocol: "v2", method: "open" })
      if (typeof opened === "string" || !("reply" in opened) || !opened.reply) {
        throw new Error(`ReplaceDraft open failed: ${JSON.stringify(opened)}`)
      }
      registerDraft(2, opened.reply.draftID, 1)
      reviewedVersion.clear()
      return
    }

    const newDraftID = randomUUID()
    const liveMember = liveSeatNums.length > 0 ? seatMember(liveSeatNums[0]) : null
    const create: RoomRecord = {
      room: e.room,
      streamID: gen.head.streamID,
      offset: gen.head.offset + 1,
      order: gen.head.order,
      lifetime: gen.suffix.at(-1)?.lifetime ?? "stream",
      method: "open",
      kind: "create",
      draftID: newDraftID,
      previousDraftID: prevDraftID,
      writer: liveMember,
      seat: liveMember?.memberID ?? null,
      protocol: "v2",
      seq: null,
      requestID: null,
      fingerprint: null,
      base: null,
      condition: null,
      previousVersion: gen.head.version,
      version: "",
      count: 0,
      ranges: [],
      delta: null,
      sendID: null,
      result: null,
    }
    const retry: Generation["retry"] & { pin?: unknown } = { highest: {}, recent: [], horizon: 0 }
    if ("freeze" in gen.head.send) retry.pin = { freeze: gen.head.send.freeze, status: gen.head.send.status }
    await d.append(e.room, [create], retry)
    registerDraft(2, newDraftID, 1)
    reviewedVersion.clear()
  }

  async function handleCrashOrReload() {
    const { env: e, drafts: d } = requireEnv()
    d.stop()
    drafts = e.home.start()
    await drafts.recover(e.room)
  }

  async function handleJoin(seatNum: number) {
    const { env: e } = requireEnv()
    const joined = e.join(seatNum === 1 ? "Ada" : "Bo")
    seats.set(seatNum, joined)
    memberToSeat.set(joined.memberID, seatNum)
  }

  async function handleRoomStep(prev: SendDeliveryState, next: SendDeliveryState) {
    const { env: e, drafts: d } = requireEnv()
    const leftSeats = [...prev.members].filter((m) => !next.members.has(m))
    if (leftSeats.length === 1) {
      const leftSeat = leftSeats[0]
      leave(e.presence, seatCreds(leftSeat))
      await d.prune(e.room)
      if (next.store.phase === "open") reviewedVersion.delete(leftSeat)
      return
    }
    if (next.oracle.roomOp === "sweep") {
      await d.sweep(e.room)
      return
    }
    await d.snapshotLog(e.room)
  }

  return {
    name: "SendDelivery",
    stateVar: "s",

    async init() {
      env = isolatedRoom({ summaryLog: () => true })
      const baseSet = env.home.storage.set
      origSet = (key, value) => baseSet(key, JSON.parse(JSON.stringify(value)))
      env.home.storage.set = origSet
      drafts = env.home.drafts

      const s1 = env.join("Ada")
      const s2 = env.join("Bo")
      seats.set(1, s1)
      seats.set(2, s2)
      memberToSeat.set(s1.memberID, 1)
      memberToSeat.set(s2.memberID, 2)

      await drafts.initialize(env.room, "stream")
      const opened = await drafts.commit({ ...s1, protocol: "v2", method: "open" })
      if (typeof opened === "string" || !("reply" in opened) || !opened.reply) {
        throw new Error(`Failed to open initial draft: ${JSON.stringify(opened)}`)
      }
      registerDraft(1, opened.reply.draftID, 0)
    },

    async step(step: ItfStep<SendDeliveryState>) {
      const { action, picks, prevModel, model } = step
      switch (action) {
        case "Edit":
          return handleEdit(picks.seat as number)
        case "Review":
          return handleReview(picks.seat as number)
        case "ImportLegacy":
          return handleImportLegacy()
        case "Freeze":
          return handleFreeze(picks.seat as number, Boolean(picks.lost))
        case "ClaimAttempt":
          return handleClaimAttempt(Boolean(picks.lost))
        case "StartPrompt":
        case "PromptOutcome":
        case "CancelOrRevert":
          // Unmapped: no v2 Send prompt worker or external session cancel/revert in src/.
          return
        case "PersistDeliveredClose":
          return handlePersistDeliveredClose(picks.result as "saved" | "lost" | "failed")
        case "RetryReceipt":
          return handleRetryReceipt()
        case "PublishSentBy":
          return handlePublishSentBy()
        case "Reconcile":
          return handleReconcile(picks.seat as number, Boolean(picks.lost))
        case "ReplaceDraft":
          return handleReplaceDraft(model)
        case "CrashOrReload":
          return handleCrashOrReload()
        case "Join":
          return handleJoin(picks.seat as number)
        case "": {
          if (!prevModel) throw new Error("Room step requires previous state")
          return handleRoomStep(prevModel, model)
        }
        default:
          throw new Error(`Unhandled SendDelivery action: ${action}`)
      }
    },

    projectModel(model: SendDeliveryState) {
      const st = model.store
      return {
        store: {
          draft: st.draft,
          predecessor: st.predecessor,
          version: st.version,
          text: st.text,
          phase: st.phase,
          claim: st.claim,
          freeze: {
            id: st.freeze.id,
            sender: st.freeze.sender,
            version: st.freeze.version,
            text: st.freeze.text,
            msgId: st.freeze.msgId,
          },
          close: st.close,
        },
        members: [...model.members].sort((a, b) => a - b),
      }
    },

    async projectCode() {
      const { env: e } = requireEnv()
      const gen = await readDurable()
      const draftID = gen.head.draftID
      if (!draftID) throw new Error("Missing active draftID in durable generation")
      const draftNum = draftIdToNum.get(draftID) ?? -1
      const pred = draftPredecessor.get(draftID) ?? -1
      const textLen = new SharedText(gen.head.log).view.text.length
      const send = gen.head.send

      let phase: RoomStateModel["phase"] = "open"
      let claim: RoomStateModel["claim"] = "none"
      let freeze = { id: 0, sender: 0, version: 0, text: 0, msgId: 0 }
      let close: CloseRecordModel = { kind: "none", freezeId: 0, reconciledBy: 0, retainedText: 0 }

      if (send) {
        if (send.status === "frozen" || send.status === "attempted") phase = "frozen"
        else phase = send.status

        if ("legacy" in send) {
          claim = "legacy"
          freeze = {
            id: draftNum,
            sender: memberToSeat.get(send.legacy.sentBy.memberID) ?? -1,
            version: gen.head.count,
            text: send.text.length,
            msgId: draftNum,
          }
        } else {
          claim = send.status === "frozen" ? "none" : "claimed"
          freeze = {
            id: draftNum,
            sender: send.freeze.seat ? (memberToSeat.get(send.freeze.seat) ?? -1) : -1,
            version: send.freeze.count,
            text: send.text.length,
            msgId: send.freeze.sendID === `msg_${draftID}` ? draftNum : -1,
          }
        }

        if (send.status === "delivered") {
          close = { kind: "delivered", freezeId: draftNum, reconciledBy: 0, retainedText: send.text.length }
        } else if (send.status === "delivery_unknown") {
          const closeRec = gen.suffix.findLast((r) => r.kind === "close" && r.draftID === draftID)
          const reconciledBy = closeRec?.seat ? (memberToSeat.get(closeRec.seat) ?? -1) : -1
          close = { kind: "delivery_unknown", freezeId: draftNum, reconciledBy, retainedText: send.text.length }
        }
      }

      const members = roster(e.presence, e.room, e.clock.now)
        .map((m) => memberToSeat.get(m.memberID) ?? -1)
        .sort((a, b) => a - b)

      return {
        store: {
          draft: draftNum,
          predecessor: pred,
          version: gen.head.count,
          text: textLen,
          phase,
          claim,
          freeze,
          close,
        },
        members,
      }
    },

    async cleanup() {
      env?.[Symbol.dispose]()
      env = undefined
      drafts = undefined
    },
  }
}
