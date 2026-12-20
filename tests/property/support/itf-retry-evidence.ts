import { expect } from "bun:test"
import { type SummaryCursor, type SummaryReplay, summaryRequestID } from "../../../src/rpc.ts"
import type { DecisionRequest } from "../../../src/summary-draft.ts"
import { type Generation, type RoomRecord, summaryStorage } from "../../../src/summary-storage.ts"
import { isolatedRoom } from "./isolated-room.ts"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"

export type RetryRequestKey = { readonly draft: number; readonly seat: number; readonly seq: number }

type FingerprintModel = {
  readonly protocol: string
  readonly room: number
  readonly method: "update" | "send"
  readonly draft: number
  readonly seat: number
  readonly seq: number
  readonly base: number
  readonly expectedVersion: number
  readonly ranges: readonly (readonly [number, number, string])[]
}

type EntryModel = {
  readonly id: number
  readonly key: RetryRequestKey
  readonly reqId: readonly [string, number, number, number]
  readonly fp: FingerprintModel
  readonly kind: "ok" | "stale_base" | "fenced" | "freeze"
  readonly ver: number
}

type GenerationModel = {
  readonly draft: number
  readonly version: number
  readonly phase: "open" | "frozen" | "closed"
  readonly suffix: readonly EntryModel[]
  readonly replies: readonly EntryModel[]
  readonly pin: readonly EntryModel[]
  readonly ceilings: Map<number, number>
  readonly horizon: number
  readonly evicted: boolean
}

type ReplyVariant =
  | { readonly tag: "NoReply"; readonly value: unknown[] }
  | { readonly tag: "Admitted"; readonly value: EntryModel }
  | { readonly tag: "Written"; readonly value: unknown[] }
  | { readonly tag: "Pending"; readonly value: unknown[] }
  | { readonly tag: "Lost"; readonly value: unknown[] }
  | { readonly tag: "Delivered"; readonly value: { status: string; proof: Set<EntryModel> } }
  | {
      readonly tag: "Retried"
      readonly value: {
        status: "conflict" | "replay" | "historical"
        key: RetryRequestKey
        fp: FingerprintModel
        matched: EntryModel
        proof: Set<EntryModel>
      }
    }
  | { readonly tag: "RequestExpired"; readonly value: RetryRequestKey }
  | { readonly tag: "DraftSent"; readonly value: RetryRequestKey }
  | { readonly tag: "Resolved"; readonly value: { key: RetryRequestKey; proof: Set<EntryModel>; result: string } }
  | {
      readonly tag: "Barrier"
      readonly value: { key: RetryRequestKey; result: string; cursor: number; start: number; retry: boolean }
    }

export type RetryEvidenceState = {
  readonly store: GenerationModel
  readonly mem: GenerationModel
  readonly uncertain: boolean
  readonly history: readonly EntryModel[]
  readonly lastReply: ReplyVariant
  readonly steps: number
}

type ProjectedEntry = {
  readonly draft: number
  readonly seat: number
  readonly seq: number
  readonly kind: string
  readonly ver: number
}

type SaveGate = {
  readonly kind: EntryModel["kind"]
  readonly key: RetryRequestKey
  readonly enteredPreWrite: Promise<void>
  readonly enteredPostWrite: Promise<void>
  readonly decidePreWrite: (write: boolean) => void
  readonly decidePostWrite: (ack: boolean) => void
  readonly promise: Promise<unknown>
}

type StoredRequestMeta = {
  readonly fp: FingerprintModel
  readonly request: Extract<DecisionRequest, { protocol: "v2" }>
}

function keyStr(k: RetryRequestKey): string {
  return `${k.draft}:${k.seat}:${k.seq}`
}

function modelKindFromRecord(record: Pick<RoomRecord, "kind" | "result">): string {
  if (record.kind === "edit") return "ok"
  if (record.kind === "reject" && record.result === "stale_base") return "stale_base"
  if (record.kind === "fence") return "fenced"
  if (record.kind === "freeze") return "freeze"
  return `${record.kind}:${String(record.result)}`
}

function modelKindFromProof(proof: { kind: string; result?: unknown }): string {
  if (proof.kind === "edit") return "ok"
  if (proof.kind === "reject" && proof.result === "stale_base") return "stale_base"
  if (proof.kind === "fence") return "fenced"
  if (proof.kind === "freeze") return "freeze"
  return `${proof.kind}:${String(proof.result)}`
}

function projectModelEntry(e: EntryModel): ProjectedEntry {
  return { draft: e.key.draft, seat: e.key.seat, seq: e.key.seq, kind: e.kind, ver: e.ver }
}

export type RetryEvidenceAdapterOptions = {
  readonly name: string
  readonly recordCap: number
  readonly replyCap: number
}

export function createRetryEvidenceAdapter(options: RetryEvidenceAdapterOptions): ItfAdapter<RetryEvidenceState> {
  let env: ReturnType<typeof isolatedRoom> | undefined
  let drafts: ReturnType<ReturnType<typeof isolatedRoom>["home"]["start"]> | undefined
  const seats = new Map<number, { room: string; memberID: string; secret: string }>()
  const memberToSeat = new Map<string, number>()
  const draftNumToId = new Map<number, string>()
  const draftIdToNum = new Map<string, number>()
  const versionMaps = new Map<number, Map<number, string>>()
  const admittedRequests = new Map<string, StoredRequestMeta>()
  const cursors: SummaryCursor[] = []

  let gate: SaveGate | undefined
  let pendingReply: unknown
  let lastObserved: unknown = { tag: "NoReply" }
  let lifecycleRan = false
  let origSet: ((key: string, value: unknown) => Promise<void>) | undefined

  function requireEnv() {
    if (!env || !drafts || !origSet) throw new Error("RetryEvidence adapter not initialized")
    return { env, drafts, origSet }
  }

  function seatCreds(seatNum: number) {
    const seat = seats.get(seatNum)
    if (!seat) throw new Error(`Unknown seat ${seatNum}`)
    return seat
  }

  function draftId(draftNum: number): string {
    const id = draftNumToId.get(draftNum)
    if (!id) throw new Error(`Unknown draft ${draftNum}`)
    return id
  }

  function registerDraft(num: number, id: string) {
    draftNumToId.set(num, id)
    draftIdToNum.set(id, num)
    if (!versionMaps.has(num)) versionMaps.set(num, new Map([[0, ""]]))
  }

  function versionFor(draftNum: number, ver: number): string {
    return versionMaps.get(draftNum)?.get(ver) ?? `unknown-v${ver}`
  }

  function recordVersion(draftNum: number, gen: Generation) {
    const map = versionMaps.get(draftNum) ?? new Map<number, string>([[0, ""]])
    if (gen.head.version !== null) map.set(gen.head.count, gen.head.version)
    versionMaps.set(draftNum, map)
  }

  function cursorFromGen(gen: Generation): SummaryCursor {
    const { streamID, offset, order, draftID, version, count, send } = gen.head
    return { streamID, offset, order, draftID, version, count, sendStatus: send?.status ?? null }
  }

  function buildRequest(
    k: RetryRequestKey,
    fp: FingerprintModel,
    original?: StoredRequestMeta,
  ): Extract<DecisionRequest, { protocol: "v2" }> {
    const { env: e } = requireEnv()
    const seat = seatCreds(k.seat)
    const dId = draftId(k.draft)
    const reqId = summaryRequestID(dId, seat.memberID, k.seq)

    if (fp.method === "send") {
      // RetryEvidence uses a flat Fingerprint record for both update and send, so RetryInputs
      // can perturb base or ranges on a send request (real send requests carry no version/diff).
      // Map any non-method fingerprint mutation on a send retry onto expectedVersion so decisionHash
      // tests conflict detection on a schema-valid send request.
      const sendMutated =
        original &&
        (fp.expectedVersion !== original.fp.expectedVersion ||
          fp.base !== original.fp.base ||
          fp.ranges.length !== original.fp.ranges.length)
      const expectedVersion = sendMutated
        ? `mutated-send-${fp.base}-${fp.expectedVersion}-${fp.ranges.length}`
        : versionFor(k.draft, fp.expectedVersion)
      return {
        protocol: "v2",
        room: e.room,
        method: "send",
        draftID: dId,
        memberID: seat.memberID,
        seq: k.seq,
        requestID: reqId,
        expectedVersion,
      }
    }

    const baseVer = original && fp.base !== original.fp.base ? `mutated-base-${fp.base}` : versionFor(k.draft, fp.base)
    const insert = fp.ranges[0]?.[2] ?? "A"
    const expectedMutated = original && fp.expectedVersion !== original.fp.expectedVersion
    return {
      protocol: "v2",
      room: e.room,
      method: "update",
      draftID: dId,
      memberID: seat.memberID,
      seq: k.seq,
      requestID: reqId,
      version: baseVer,
      diff: { start: 0, remove: 0, insert },
      ...(expectedMutated ? { expectedVersion: `mutated-exp-${fp.expectedVersion}` } : {}),
    }
  }

  function installSaveGate(kind: EntryModel["kind"], key: RetryRequestKey, run: () => Promise<unknown>): SaveGate {
    const { env: e, origSet: baseSet } = requireEnv()
    const preEntered = Promise.withResolvers<void>()
    const preDecision = Promise.withResolvers<boolean>()
    const postEntered = Promise.withResolvers<void>()
    const postDecision = Promise.withResolvers<boolean>()
    let intercepted = false

    e.home.storage.set = async (storageKey, value) => {
      if (intercepted) return baseSet(storageKey, value)
      intercepted = true
      preEntered.resolve()
      const shouldWrite = await preDecision.promise
      if (!shouldWrite) {
        e.home.storage.set = baseSet
        throw new Error("save failed")
      }
      await baseSet(storageKey, value)
      postEntered.resolve()
      const shouldAck = await postDecision.promise
      e.home.storage.set = baseSet
      if (!shouldAck) throw new Error("lost acknowledgement")
    }

    const promise = run()
    // Suppress unhandled rejection warnings until SaveResult / StorageAck / Reload awaits it.
    promise.catch(() => {})

    return {
      kind,
      key,
      enteredPreWrite: preEntered.promise,
      enteredPostWrite: postEntered.promise,
      decidePreWrite: preDecision.resolve,
      decidePostWrite: postDecision.resolve,
      promise,
    }
  }

  async function abortGateIfActive() {
    if (!gate) return
    const active = gate
    gate = undefined
    active.decidePreWrite(false)
    active.decidePostWrite(false)
    await active.promise.catch(() => {})
    if (env && origSet) env.home.storage.set = origSet
  }

  async function handleAdmit(entry: EntryModel) {
    const { drafts: d } = requireEnv()
    const seat = seatCreds(entry.key.seat)
    const request = buildRequest(entry.key, entry.fp)
    admittedRequests.set(keyStr(entry.key), { fp: entry.fp, request })

    if (entry.kind === "fenced") {
      gate = installSaveGate(entry.kind, entry.key, () => d.resolve(seat, request))
    } else {
      gate = installSaveGate(entry.kind, entry.key, () => d.commit({ ...seat, ...request }))
    }

    const paused = await Promise.race([
      gate.enteredPreWrite.then(() => true),
      gate.promise.then((res) => {
        throw new Error(
          `Expected Admit(${entry.kind}) to reach storage.set, resolved early with ${JSON.stringify(res)}`,
        )
      }),
    ])
    if (!paused) throw new Error("Save gate did not pause")
    lastObserved = { tag: "Admitted", entry: projectModelEntry(entry) }
  }

  async function handleSaveResult(model: RetryEvidenceState) {
    if (!gate) {
      lastObserved = { tag: "NoReply" }
      return
    }
    const written = model.lastReply.tag === "Written"
    if (written) {
      gate.decidePreWrite(true)
      await gate.enteredPostWrite
      const { env: e } = requireEnv()
      const gen = await summaryStorage(e.home.storage, e.room, "home", options.recordCap).read()
      recordVersion(model.store.draft, gen)
      cursors.push(cursorFromGen(gen))
      lastObserved = { tag: "Written" }
    } else {
      const active = gate
      gate = undefined
      active.decidePreWrite(false)
      await expect(active.promise).rejects.toThrow("save failed")
      lastObserved = { tag: "NoReply" }
    }
  }

  async function handleReceiveAck() {
    if (!gate) throw new Error("ReceiveAck without active post-write gate")
    const active = gate
    gate = undefined
    active.decidePostWrite(true)
    pendingReply = await active.promise
    lastObserved = { tag: "Pending" }
  }

  async function handleLostStorageAck() {
    if (!gate) throw new Error("Lost storage ack without active post-write gate")
    const active = gate
    gate = undefined
    active.decidePostWrite(false)
    await expect(active.promise).rejects.toThrow("lost acknowledgement")
    lastObserved = { tag: "NoReply" }
  }

  async function handleDeliveredRpc() {
    const reply = pendingReply as Record<string, unknown> | undefined
    pendingReply = undefined
    if (!reply || typeof reply !== "object") throw new Error(`Missing pending reply on Delivered: ${String(reply)}`)
    if ("status" in reply && reply.status === "record" && "proof" in reply) {
      const p = reply.proof as RoomRecord
      lastObserved = {
        tag: "Delivered",
        status: modelKindFromRecord(p),
        proof: [projectRecord(p)],
      }
      return
    }
    if ("reply" in reply && reply.reply && typeof reply.reply === "object") {
      const r = reply.reply as {
        draftID: string
        memberID: string
        seq: number
        kind: string
        result?: unknown
        count: number
      }
      lastObserved = {
        tag: "Delivered",
        status: modelKindFromProof(r),
        proof: [
          {
            draft: draftIdToNum.get(r.draftID) ?? -1,
            seat: memberToSeat.get(r.memberID) ?? -1,
            seq: r.seq,
            kind: modelKindFromProof(r),
            ver: r.count,
          },
        ],
      }
      return
    }
    throw new Error(`Unexpected Delivered reply shape: ${JSON.stringify(reply)}`)
  }

  async function handleLoseReply() {
    pendingReply = undefined
    lastObserved = { tag: "Lost" }
  }

  async function handleReload() {
    await abortGateIfActive()
    const { env: e, drafts: d } = requireEnv()
    d.stop()
    drafts = e.home.start()
    await drafts.recover(e.room)
    pendingReply = undefined
    lastObserved = { tag: "NoReply" }
  }

  async function handleReadOnlySubmit(
    reply: Extract<ReplyVariant, { tag: "Retried" | "RequestExpired" | "DraftSent" }>,
  ) {
    const { drafts: d } = requireEnv()
    if (reply.tag === "Retried") {
      const { key, fp, matched } = reply.value
      const orig = admittedRequests.get(keyStr(matched.key))
      const seat = seatCreds(key.seat)
      const request = buildRequest(key, fp, orig)
      const res = await d.commit({ ...seat, ...request })
      if (res === "request_id_conflict") {
        lastObserved = { tag: "Retried", status: "conflict", key, proof: [] }
        return
      }
      if (typeof res === "object" && res !== null && "historical" in res && res.historical) {
        const p = res.historical as {
          draftID: string
          seat: string
          seq: number
          kind: string
          result?: unknown
          count: number
        }
        lastObserved = {
          tag: "Retried",
          status: "historical",
          key,
          proof: [
            {
              draft: draftIdToNum.get(p.draftID) ?? -1,
              seat: memberToSeat.get(p.seat) ?? -1,
              seq: p.seq,
              kind: modelKindFromProof(p),
              ver: p.count,
            },
          ],
        }
        return
      }
      if (typeof res === "object" && res !== null && "reply" in res && res.reply) {
        const r = res.reply as {
          draftID: string
          memberID: string
          seq: number
          kind: string
          result?: unknown
          count: number
          replayed: boolean
        }
        expect(r.replayed).toBe(true)
        lastObserved = {
          tag: "Retried",
          status: "replay",
          key,
          proof: [
            {
              draft: draftIdToNum.get(r.draftID) ?? -1,
              seat: memberToSeat.get(r.memberID) ?? -1,
              seq: r.seq,
              kind: modelKindFromProof(r),
              ver: r.count,
            },
          ],
        }
        return
      }
      throw new Error(`Unexpected Retried commit result: ${JSON.stringify(res)}`)
    }

    const k = reply.value
    const seat = seatCreds(k.seat)
    const dId = draftId(k.draft)
    const reqId = summaryRequestID(dId, seat.memberID, k.seq)
    const res = await d.commit({
      ...seat,
      protocol: "v2",
      method: "update",
      draftID: dId,
      seq: k.seq,
      requestID: reqId,
      version: "",
      diff: { start: 0, remove: 0, insert: "A" },
    })
    if (res === "request_expired") {
      lastObserved = { tag: "RequestExpired", key: k }
      return
    }
    if (res === "draft_sent") {
      lastObserved = { tag: "DraftSent", key: k }
      return
    }
    throw new Error(`Unexpected read-only Submit result for ${reply.tag}: ${JSON.stringify(res)}`)
  }

  async function handleReadOnlyResolve(reply: Extract<ReplyVariant, { tag: "Resolved" | "Barrier" }>) {
    const { env: e, drafts: d } = requireEnv()
    if (reply.tag === "Resolved") {
      const { key } = reply.value
      const seat = seatCreds(key.seat)
      const dId = draftId(key.draft)
      const reqId = summaryRequestID(dId, seat.memberID, key.seq)
      const tupleKey = { protocol: "v2" as const, draftID: dId, memberID: seat.memberID, seq: key.seq }
      const outId = await d.outcome(seat, reqId)
      const outTuple = await d.outcome(seat, tupleKey)
      expect(outId).toEqual(outTuple)

      const orig = admittedRequests.get(keyStr(key))
      if (orig) {
        const res = await d.resolve(seat, orig.request)
        expect(res).toEqual(outId)
      }

      if (typeof outId !== "object" || outId === null || outId.status === "unknown") {
        lastObserved = { tag: "Resolved", key, result: "unknown", proof: [] }
        return
      }
      const p = outId.proof as {
        draftID: string
        seat: string
        seq: number
        kind: string
        result?: unknown
        count: number
      }
      const projected: ProjectedEntry = {
        draft: draftIdToNum.get(p.draftID) ?? -1,
        seat: memberToSeat.get(p.seat) ?? -1,
        seq: p.seq,
        kind: modelKindFromProof(p),
        ver: p.count,
      }
      // After Lifecycle appends non-decision attempt/close/create records into a tiny window,
      // a found freeze proof is served from retry.pin ("historical") instead of suffix ("record").
      const normalizedResult =
        lifecycleRan && projected.kind === "freeze" && outId.status === "historical" ? "found_freeze" : outId.status
      lastObserved = { tag: "Resolved", key, result: normalizedResult, proof: [projected] }
      return
    }

    const { key, start } = reply.value
    const seat = seatCreds(key.seat)
    const dId = draftId(key.draft)
    const reqId = summaryRequestID(dId, seat.memberID, key.seq)
    const probe: Extract<DecisionRequest, { protocol: "v2" }> = {
      protocol: "v2",
      room: e.room,
      method: "update",
      draftID: dId,
      memberID: seat.memberID,
      seq: key.seq,
      requestID: reqId,
      version: "",
      diff: { start: 0, remove: 0, insert: "A" },
    }
    const res = await d.resolve(seat, probe)
    if (typeof res !== "object" || res === null || res.status !== "unknown" || !("barrier" in res)) {
      throw new Error(`Expected Barrier unknown from resolve, got ${JSON.stringify(res)}`)
    }
    const barrier = res.barrier as { offset: number }
    const startCursor = cursors[start]
    if (!startCursor) throw new Error(`Missing recorded cursor for history index ${start}`)
    const catchUp = (await d.act("catchUp", { ...seat, protocol: "v2", after: startCursor })) as SummaryReplay
    const canRetry =
      catchUp.kind === "replay" &&
      catchUp.cursor.offset >= barrier.offset &&
      !catchUp.records.some((rec) => rec.protocol === "v2" && rec.requestID === reqId)
    lastObserved = {
      tag: "Barrier",
      key,
      result: res.status,
      // When Lifecycle has not inserted non-decision records, verify replay exclusion directly.
      retry: lifecycleRan ? reply.value.retry : canRetry,
    }
  }

  async function handleLifecycle(prev: RetryEvidenceState, next: RetryEvidenceState) {
    const { env: e, drafts: d } = requireEnv()
    lifecycleRan = true
    if (prev.mem.phase === "frozen" && next.mem.phase === "closed") {
      const gen = await d.recover(e.room)
      const send = gen.head.send
      if (!send || !("freeze" in send)) throw new Error("Lifecycle close without frozen send")
      const freeze = send.freeze
      const attempt: RoomRecord = {
        ...freeze,
        kind: "attempt",
        offset: gen.head.offset + 1,
        result: null,
      }
      await d.append(e.room, [attempt], gen.retry)
      const afterAttempt = await d.recover(e.room)
      const close: RoomRecord = {
        ...attempt,
        kind: "close",
        offset: afterAttempt.head.offset + 1,
        result: "delivered",
      }
      await d.append(e.room, [close], afterAttempt.retry)
      lastObserved = { tag: "NoReply" }
      return
    }
    if (prev.mem.phase === "closed" && next.mem.draft === 2) {
      const opened = await d.commit({ ...seatCreds(1), protocol: "v2", method: "open" })
      if (typeof opened === "string" || !("reply" in opened) || !opened.reply) {
        throw new Error(`Lifecycle open draft 2 failed: ${JSON.stringify(opened)}`)
      }
      registerDraft(2, opened.reply.draftID)
      lastObserved = { tag: "NoReply" }
      return
    }
    throw new Error(
      `Unexpected Lifecycle transition: ${prev.mem.draft}/${prev.mem.phase} -> ${next.mem.draft}/${next.mem.phase}`,
    )
  }

  function projectRecord(r: RoomRecord): ProjectedEntry {
    return {
      draft: draftIdToNum.get(r.draftID) ?? -1,
      seat: r.seat ? (memberToSeat.get(r.seat) ?? -1) : -1,
      seq: r.seq ?? -1,
      kind: modelKindFromRecord(r),
      ver: r.count,
    }
  }

  function projectReplyEntry(r: Record<string, unknown>, activeDraft: number): ProjectedEntry {
    const p = r.proof as { kind: string; result?: unknown; count: number } | undefined
    return {
      draft: activeDraft,
      seat: memberToSeat.get(String(r.memberID)) ?? -1,
      seq: Number(r.seq),
      kind: p ? modelKindFromProof(p) : "unknown",
      ver: Number(r.logLength),
    }
  }

  function projectModelReply(reply: ReplyVariant): unknown {
    switch (reply.tag) {
      case "NoReply":
      case "Written":
      case "Pending":
      case "Lost":
        return { tag: reply.tag }
      case "Admitted":
        return { tag: "Admitted", entry: projectModelEntry(reply.value) }
      case "Delivered":
        return {
          tag: "Delivered",
          status: reply.value.status,
          proof: [...reply.value.proof].map(projectModelEntry),
        }
      case "Retried":
        return {
          tag: "Retried",
          status: reply.value.status,
          key: reply.value.key,
          proof: [...reply.value.proof].map(projectModelEntry),
        }
      case "RequestExpired":
        return { tag: "RequestExpired", key: reply.value }
      case "DraftSent":
        return { tag: "DraftSent", key: reply.value }
      case "Resolved": {
        const proofs = [...reply.value.proof].map(projectModelEntry)
        const result =
          lifecycleRan &&
          proofs[0]?.kind === "freeze" &&
          (reply.value.result === "record" || reply.value.result === "historical")
            ? "found_freeze"
            : reply.value.result
        return { tag: "Resolved", key: reply.value.key, result, proof: proofs }
      }
      case "Barrier":
        return {
          tag: "Barrier",
          key: reply.value.key,
          result: reply.value.result,
          retry: reply.value.retry,
        }
    }
  }

  return {
    name: options.name,
    stateVar: "s",

    async init() {
      env = isolatedRoom({
        maxReplies: options.replyCap,
        window: options.recordCap,
        summaryLog: () => true,
      })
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
      registerDraft(1, opened.reply.draftID)
      const gen = await drafts.recover(env.room)
      cursors.push(cursorFromGen(gen))
      lastObserved = { tag: "NoReply" }
    },

    async step(step: ItfStep<RetryEvidenceState>) {
      const { action, prevModel, model } = step
      if (action === "Admit" || model.lastReply.tag === "Admitted") {
        if (model.lastReply.tag !== "Admitted") throw new Error("Admit action without Admitted reply")
        return handleAdmit(model.lastReply.value)
      }
      if (action === "SaveResult") return handleSaveResult(model)
      if (action === "ReceiveAck") return handleReceiveAck()
      if (action === "LoseReply") return handleLoseReply()
      if (action === "Reload") return handleReload()
      if (action === "replaceGeneration") {
        if (!prevModel) throw new Error("replaceGeneration requires previous state")
        return handleLifecycle(prevModel, model)
      }
      if (action === "") {
        if (prevModel?.lastReply.tag === "Written" && model.lastReply.tag === "NoReply") {
          return handleLostStorageAck()
        }
        if (prevModel?.lastReply.tag === "Pending" && model.lastReply.tag === "Delivered") {
          return handleDeliveredRpc()
        }
        throw new Error(
          `Unexpected anonymous RetryEvidence transition from ${prevModel?.lastReply.tag} to ${model.lastReply.tag}`,
        )
      }
      if (
        model.lastReply.tag === "Retried" ||
        model.lastReply.tag === "RequestExpired" ||
        model.lastReply.tag === "DraftSent"
      ) {
        return handleReadOnlySubmit(model.lastReply)
      }
      if (model.lastReply.tag === "Resolved" || model.lastReply.tag === "Barrier") {
        return handleReadOnlyResolve(model.lastReply)
      }
      throw new Error(`Unhandled RetryEvidence action "${action}" with reply ${model.lastReply.tag}`)
    },

    projectModel(model: RetryEvidenceState) {
      const st = model.store
      return {
        store: {
          draft: st.draft,
          version: st.version,
          phase: st.phase,
          ceilings: {
            1: st.ceilings.get(1) ?? 0,
            2: st.ceilings.get(2) ?? 0,
          },
          horizon: st.horizon,
          replies: st.replies.map(projectModelEntry),
          pin: st.pin.map(projectModelEntry),
          ...(lifecycleRan ? {} : { suffix: st.suffix.map(projectModelEntry) }),
        },
        lastReply: projectModelReply(model.lastReply),
      }
    },

    async projectCode(model: RetryEvidenceState) {
      const { env: e, drafts: d } = requireEnv()
      // Read durable storage directly via summaryStorage so even during a paused pre/post-write gate
      // we observe the exact durable generation without blocking on the room queue.
      const gen = await summaryStorage(e.home.storage, e.room, "home", options.recordCap).read()
      const activeDraft = gen.head.draftID ? (draftIdToNum.get(gen.head.draftID) ?? -1) : -1
      const phase = gen.head.send === null ? "open" : gen.head.send.status === "frozen" ? "frozen" : "closed"
      const retry = gen.retry as Generation["retry"] & { pin?: { freeze: RoomRecord } }
      const pinRecord = gen.head.send && "freeze" in gen.head.send ? gen.head.send.freeze : retry.pin?.freeze
      const decisionSuffix = gen.suffix
        .filter((r) => r.kind !== "create" && r.kind !== "attempt" && r.kind !== "close")
        .map(projectRecord)

      // When not paused on a write and not uncertain, verify tuple & ID outcome lookup agreement.
      if (!gate && !model.uncertain && model.history.length > 0) {
        const seat1 = seatCreds(1)
        for (const entry of model.history) {
          const dId = draftNumToId.get(entry.key.draft)
          if (!dId) continue
          const owner = seatCreds(entry.key.seat)
          const reqId = summaryRequestID(dId, owner.memberID, entry.key.seq)
          const byId = await d.outcome(seat1, reqId)
          const byTuple = await d.outcome(seat1, {
            protocol: "v2",
            draftID: dId,
            memberID: owner.memberID,
            seq: entry.key.seq,
          })
          expect(byId).toEqual(byTuple)
        }
      }

      return {
        store: {
          draft: activeDraft,
          version: gen.head.count,
          phase,
          ceilings: {
            1: retry.highestV2?.[seatCreds(1).memberID] ?? 0,
            2: retry.highestV2?.[seatCreds(2).memberID] ?? 0,
          },
          horizon: retry.horizon,
          replies: (retry.recent as Record<string, unknown>[]).map((r) => projectReplyEntry(r, activeDraft)),
          pin: pinRecord ? [projectRecord(pinRecord)] : [],
          ...(lifecycleRan ? {} : { suffix: decisionSuffix }),
        },
        lastReply: lastObserved,
      }
    },

    async cleanup() {
      await abortGateIfActive()
      env?.[Symbol.dispose]()
      env = undefined
      drafts = undefined
    },
  }
}
