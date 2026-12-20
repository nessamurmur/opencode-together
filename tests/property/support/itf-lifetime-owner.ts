import { beat, EXPIRY_MS, type Presence, roster } from "../../../src/presence.ts"
import type {
  Cursor,
  PresenceEvent,
  SummaryAck,
  SummaryCatchUp,
  SummaryEvent,
  SummaryOp,
} from "../../../src/rpc.ts"
import type { ItfAdapter, ItfStep } from "./itf-driver.ts"
import { freshPlugin, freshRoom, startRoom } from "./room.ts"

export type LifetimeOwnerState = {
  readonly up: Set<string>
  readonly live: number
  readonly phys: number
  readonly map: number
  readonly maps: number
  readonly pos: { readonly map: number; readonly owner: string; readonly life: number; readonly order: number }
  readonly owner: string
  readonly editors: number
  readonly seated: number
  readonly lives: number
  readonly elife: number
  readonly job: string
  readonly clean: string
  readonly held: boolean
  readonly saved: number
  readonly admit: number
  readonly version: number
  readonly cache: string
  readonly cmap: number
  readonly docOps: readonly number[]
  readonly docImpl: number
  readonly impl: number
  readonly out: {
    readonly kind: string
    readonly life: number
    readonly order: number
    readonly occ: boolean
    readonly ops: readonly number[]
    readonly via: string
  }
  readonly oLife: number
  readonly oOrder: number
  readonly oHist: readonly number[]
  readonly seen: number
  readonly old: Set<number>
  readonly owed: string
  readonly told: boolean
  readonly published: boolean
  readonly stopOk: boolean
  readonly steps: number
}

type SummaryRegistry = {
  queue: Map<string, Promise<void>>
  positions: Map<string, { seats: Map<string, unknown>; directory: string; cursor: Cursor }>
  owners: Map<string, string>
  editors: Map<string, Set<string>>
  live: WeakMap<Map<string, unknown>, { doc: { ops: SummaryOp[] } }>
}

type Gate = {
  entered: PromiseWithResolvers<void>
  release: PromiseWithResolvers<void>
}

const presence = () => Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")) as Presence
const registry = () => Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as SummaryRegistry

function makeGate(): Gate {
  return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

class LifetimeBinder {
  private readonly ids = new Map<string, number>()
  private readonly used = new Map<number, string>()

  bind(uuid: string | undefined, expected: number): number {
    if (!uuid) return 0
    const known = this.ids.get(uuid)
    if (known !== undefined) return known
    if (expected > 0 && !this.used.has(expected)) {
      this.ids.set(uuid, expected)
      this.used.set(expected, uuid)
      return expected
    }
    return -1
  }
}

type ObservedOut = {
  kind: string
  life: number
  order: number
  occ: boolean
  ops: number[]
  via: string
}

const NO_OUT: ObservedOut = { kind: "none", life: 0, order: 0, occ: false, ops: [], via: "none" }

type TrackedSeat = {
  seat: { room: string; memberID: string; secret: string }
  editor: boolean
}

export function createLifetimeOwnerAdapter(): ItfAdapter<LifetimeOwnerState> {
  let home: Awaited<ReturnType<typeof startRoom>> | undefined
  let other: Awaited<ReturnType<typeof startRoom>> | undefined
  let room = ""
  let homeDir = ""
  let otherDir = ""
  let draftID = ""
  let seq = 0
  let memberSeq = 0
  const versions: string[] = [""]
  const seats: TrackedSeat[] = []
  const sweeps = new Map<"home" | "other", () => void>()
  const binder = new LifetimeBinder()
  let lastOut: ObservedOut = NO_OUT

  // Gates for real async boundaries in src/server.ts and src/summary-draft.ts.
  let jobLocateWait: Gate | undefined
  let activeJobLocateGate: Gate | undefined
  let jobDone: Promise<unknown> | undefined
  let cleanScanWait: Gate | undefined
  let activeCleanScanGate: Gate | undefined
  let saveSetWait: Gate | undefined
  let activeSaveGate: Gate | undefined
  let saveDone: Promise<unknown> | undefined

  function requireServers() {
    if (!home || !other) throw new Error("LifetimeOwner adapter not initialized")
    return { home, other }
  }

  function dirToCopy(dir: string | undefined): string {
    if (!dir) return "none"
    if (dir === homeDir) return "home"
    if (dir === otherDir) return "other"
    return dir
  }

  function recordVersion(ver: string): number {
    const existing = versions.indexOf(ver)
    if (existing >= 0) return existing
    versions.push(ver)
    return versions.length - 1
  }

  function versionIndex(ver: string): number {
    const idx = versions.indexOf(ver)
    return idx >= 0 ? idx : -1
  }

  async function withSweepCapture(copy: "home" | "other", fn: () => Promise<void>) {
    sweeps.delete(copy)
    const orig = globalThis.setInterval
    globalThis.setInterval = ((cb: () => void, ms?: number) => {
      if (!sweeps.has(copy)) sweeps.set(copy, cb)
      return orig(cb, ms)
    }) as typeof setInterval
    try {
      await fn()
    } finally {
      globalThis.setInterval = orig
    }
  }

  function liveTrackedSeats(now: number): TrackedSeat[] {
    const map = presence().get(room)
    if (!map) return []
    return seats.filter((s) => {
      const entry = map.get(s.seat.memberID)
      return entry !== undefined && now - entry.lastSeen < EXPIRY_MS
    })
  }

  function liveCount(now: number): number {
    return roster(presence(), room, now).length
  }

  function physCount(): number {
    return presence().get(room)?.size ?? 0
  }

  function takeEvents() {
    const { home: h, other: o } = requireServers()
    const found: { kind: "presence" | "summary"; data: PresenceEvent | SummaryEvent; via: "home" | "other" }[] = []
    for (const [via, srv] of [
      ["home", h],
      ["other", o],
    ] as const) {
      for (const ev of srv.events.splice(0)) {
        if (ev.name !== "presence" && ev.name !== "summary") continue
        const data = ev.data as PresenceEvent | SummaryEvent
        if (data.room !== room) continue
        found.push({ kind: ev.name, data, via })
      }
    }
    return found
  }

  function installHomeHooks(h: Awaited<ReturnType<typeof startRoom>>) {
    const origScan = h.storage.scan
    const origSet = h.storage.set
    h.storage.scan = async (options) => {
      if (options.prefix.startsWith("summary-v2/") && cleanScanWait) {
        const gate = cleanScanWait
        cleanScanWait = undefined
        gate.entered.resolve()
        await gate.release.promise
      }
      return origScan(options)
    }
    h.storage.set = async (key, value) => {
      await origSet(key, value)
      if (key.startsWith("summary/") && saveSetWait) {
        const gate = saveSetWait
        saveSetWait = undefined
        gate.entered.resolve()
        await gate.release.promise
      }
    }
  }

  return {
    name: "LifetimeOwner",
    stateVar: "s",

    async init() {
      room = freshRoom()
      homeDir = `home-${room}`
      otherDir = `other-${room}`
      const locateHook = async () => {
        if (!jobLocateWait) return
        const gate = jobLocateWait
        jobLocateWait = undefined
        gate.entered.resolve()
        await gate.release.promise
      }
      await withSweepCapture("home", async () => {
        home = await startRoom(0, undefined, homeDir, await freshPlugin(), { onLocate: locateHook })
      })
      await withSweepCapture("other", async () => {
        other = await startRoom(0, undefined, otherDir, await freshPlugin(), { onLocate: locateHook })
      })
      const { home: h, other: o } = requireServers()
      installHomeHooks(h)

      const joinAndOpen = async (name: string) => {
        const joined = await h.join(room, name)
        const s = { room, memberID: joined.memberID, secret: joined.secret }
        seats.push({ seat: s, editor: true })
        const opened = (await h.call("open", s)) as { draftID: string; version: string }
        draftID = opened.draftID
        return s
      }
      const seatA = await joinAndOpen("A")
      await joinAndOpen("B")
      const edit1 = (await h.call("update", {
        ...seatA,
        draftID,
        version: "",
        seq: ++seq,
        diff: { start: 0, remove: 0, insert: "X" },
      })) as SummaryAck
      recordVersion(edit1.version)
      await registry().queue.get(room)
      await flushMicrotasks(6)
      h.events.length = 0
      o.events.length = 0

      const pos = registry().positions.get(room)
      if (!pos) throw new Error("Setup left no room position")
      if (pos.cursor.order !== 5) throw new Error(`Expected setup order 5, got ${pos.cursor.order}`)
      binder.bind(pos.cursor.lifetime, 1)
      lastOut = NO_OUT
    },

    async step(step: ItfStep<LifetimeOwnerState>) {
      const { home: h, other: o } = requireServers()
      const { action, picks, prevModel, model } = step
      if (!prevModel) throw new Error("Missing prevModel")
      if (action === "") return
      lastOut = NO_OUT

      switch (action) {
        case "Expire": {
          const targetLive = picks.l as number
          const targetSeated = picks.n as number
          const currentLive = liveTrackedSeats(h.clock.now)
          if (targetLive === 0) {
            h.clock.now += EXPIRY_MS
            o.clock.now = h.clock.now
            return
          }
          const editorsLive = currentLive.filter((s) => s.editor && registry().editors.get(room)?.has(s.seat.memberID))
          const nonEditorsLive = currentLive.filter(
            (s) => !(s.editor && registry().editors.get(room)?.has(s.seat.memberID)),
          )
          const keep = [...editorsLive.slice(0, targetSeated), ...nonEditorsLive.slice(0, targetLive - targetSeated)]
          if (keep.length !== targetLive) {
            throw new Error(`Could not select ${targetLive} survivors (${targetSeated} editors)`)
          }
          const keepIds = new Set(keep.map((s) => s.seat.memberID))
          const map = presence().get(room)
          let maxDropped = -1
          for (const entry of map?.values() ?? []) {
            if (!keepIds.has(entry.member.memberID)) maxDropped = Math.max(maxDropped, entry.lastSeen)
          }
          // Refresh kept seats at current time first so they cannot expire when advancing past maxDropped.
          for (const s of keep) {
            if (!beat(presence(), s.seat, h.clock.now)) {
              throw new Error(`Failed to keep seat ${s.seat.memberID} alive before Expire`)
            }
          }
          if (maxDropped >= h.clock.now) {
            h.clock.now = maxDropped + 1
            o.clock.now = h.clock.now
            for (const s of keep) beat(presence(), s.seat, h.clock.now)
          }
          if (maxDropped >= 0) {
            h.clock.now = Math.max(h.clock.now, maxDropped + EXPIRY_MS)
            o.clock.now = h.clock.now
          }
          return
        }

        case "Join": {
          const gate = makeGate()
          jobLocateWait = gate
          activeJobLocateGate = gate
          jobDone = h
            .join(room, `M${++memberSeq}`)
            .then((joined) => {
              const s = { room, memberID: joined.memberID, secret: joined.secret }
              if (!seats.some((x) => x.seat.memberID === s.memberID)) seats.push({ seat: s, editor: false })
            })
            .catch(() => {})
          // Capture seat synchronously from presence (join() runs before announce()).
          const map = presence().get(room)
          for (const entry of map?.values() ?? []) {
            if (!seats.some((x) => x.seat.memberID === entry.member.memberID)) {
              seats.push({
                seat: { room, memberID: entry.member.memberID, secret: entry.secret },
                editor: false,
              })
            }
          }
          if (!prevModel.held) await gate.entered.promise
          else await flushMicrotasks(6)
          return
        }

        case "Leave": {
          const targetSeated = picks.n as number
          const dropEditor = targetSeated < prevModel.seated
          const currentLive = liveTrackedSeats(h.clock.now)
          const activeEditorIds = registry().editors.get(room) ?? new Set<string>()
          const chosen = currentLive.find((s) => activeEditorIds.has(s.seat.memberID) === dropEditor)
          if (!chosen) throw new Error(`No matching seat to leave (dropEditor=${dropEditor})`)
          const gate = makeGate()
          jobLocateWait = gate
          activeJobLocateGate = gate
          jobDone = h.leave(chosen.seat).catch(() => {})
          if (!prevModel.held) await gate.entered.promise
          else await flushMicrotasks(6)
          return
        }

        case "Sweep": {
          const c = picks.c as "home" | "other"
          const fn = sweeps.get(c)
          if (!fn) throw new Error(`Missing sweep callback for ${c}`)
          if (model.job !== "none") {
            let entered = false
            const gate = makeGate()
            jobLocateWait = gate
            activeJobLocateGate = gate
            void gate.entered.promise.then(() => {
              entered = true
            })
            fn()
            if (!prevModel.held) {
              await Promise.race([gate.entered.promise, flushMicrotasks(24)])
              if (!entered) {
                jobLocateWait = undefined
                activeJobLocateGate = undefined
              }
            } else {
              await flushMicrotasks(6)
            }
          } else {
            fn()
            await flushMicrotasks(8)
          }
          return
        }

        case "Announce": {
          let enteredCleanup = false
          if (model.clean !== "none") {
            const cGate = makeGate()
            cleanScanWait = cGate
            activeCleanScanGate = cGate
            void cGate.entered.promise.then(() => {
              enteredCleanup = true
            })
          }
          if (activeJobLocateGate) {
            const g = activeJobLocateGate
            activeJobLocateGate = undefined
            jobLocateWait = undefined
            g.release.resolve()
          }
          if (activeCleanScanGate) {
            await Promise.race([
              activeCleanScanGate.entered.promise,
              jobDone ?? flushMicrotasks(16),
              flushMicrotasks(32),
            ])
            if (!enteredCleanup) {
              cleanScanWait = undefined
              activeCleanScanGate = undefined
            }
          } else if (jobDone) {
            await jobDone
            jobDone = undefined
          } else {
            await registry().queue.get(room)
            await flushMicrotasks(8)
          }
          const ev = takeEvents().find((e) => e.kind === "presence")
          if (ev) {
            const data = ev.data as PresenceEvent
            const lifeNum = binder.bind(data.lifetime, model.out.life)
            lastOut = {
              kind: "presence",
              life: lifeNum,
              order: data.order,
              occ: data.members.length > 0,
              ops: [],
              via: ev.via,
            }
          }
          return
        }

        case "Cleanup": {
          if (activeCleanScanGate) {
            const g = activeCleanScanGate
            activeCleanScanGate = undefined
            cleanScanWait = undefined
            g.release.resolve()
          }
          if (jobDone) {
            await jobDone
            jobDone = undefined
          } else {
            await registry().queue.get(room)
            await flushMicrotasks(8)
          }
          const ev = takeEvents().find((e) => e.kind === "summary")
          if (ev) {
            const data = ev.data as SummaryEvent
            const occ = liveCount(h.clock.now) > 0 && registry().positions.has(room)
            const lifeNum = binder.bind(data.lifetime, model.out.life)
            lastOut = {
              kind: "summary",
              life: lifeNum,
              order: data.order,
              occ,
              ops: [],
              via: ev.via,
            }
          }
          return
        }

        case "AdmitEdit": {
          const liveSeat = liveTrackedSeats(h.clock.now)[0]
          if (!liveSeat) throw new Error("AdmitEdit without live seat")
          const gate = makeGate()
          saveSetWait = gate
          activeSaveGate = gate
          saveDone = h
            .call("update", {
              ...liveSeat.seat,
              draftID,
              version: versions.at(-1),
              seq: ++seq,
              diff: { start: prevModel.version, remove: 0, insert: "Y" },
            })
            .catch(() => {})
          await gate.entered.promise
          return
        }

        case "ReleaseSave": {
          if (activeSaveGate) {
            const g = activeSaveGate
            activeSaveGate = undefined
            saveSetWait = undefined
            g.release.resolve()
          }
          if (saveDone) {
            const ack = (await saveDone) as SummaryAck | undefined
            if (ack && typeof ack === "object" && "version" in ack && ack.version) recordVersion(ack.version)
            saveDone = undefined
          }
          const ev = takeEvents().find((e) => e.kind === "summary")
          if (ev) {
            const data = ev.data as SummaryEvent
            const lifeNum = binder.bind(data.lifetime, model.out.life)
            if (data.summary.version) recordVersion(data.summary.version)
            lastOut = {
              kind: "summary",
              life: lifeNum,
              order: data.order,
              occ: true,
              ops: [],
              via: ev.via,
            }
          }
          return
        }

        case "CatchUp": {
          const liveSeat = liveTrackedSeats(h.clock.now)[0]
          if (liveSeat) {
            const reply = (await h.call("catchUp", {
              ...liveSeat.seat,
              draftID,
              version: "",
            })) as SummaryCatchUp
            const lifeNum = binder.bind(reply.lifetime, model.out.life)
            const ops = "ops" in reply ? reply.ops.map((op) => versionIndex(op.version)) : []
            lastOut = {
              kind: "catchUp",
              life: lifeNum,
              order: reply.order,
              occ: reply.members.length > 0,
              ops,
              via: "home",
            }
            return
          }
          const snap = await h.snapshot(room)
          const lifeNum = binder.bind(snap.lifetime, model.out.life)
          lastOut = {
            kind: "catchUp",
            life: lifeNum,
            order: snap.order,
            occ: snap.members.length > 0,
            ops: [],
            via: "home",
          }
          return
        }

        case "Snapshot": {
          if (prevModel.held) {
            void h.snapshot(room).catch(() => {})
            return
          }
          await h.snapshot(room)
          return
        }

        case "Stop": {
          const c = picks.c as "home" | "other"
          sweeps.delete(c)
          await (c === "home" ? h : o).stop()
          return
        }

        case "Setup": {
          const c = picks.c as "home" | "other"
          const fresh = Boolean(picks.fresh)
          await withSweepCapture(c, async () => {
            await (c === "home" ? h : o).start(fresh)
          })
          return
        }

        default:
          throw new Error(`Unhandled LifetimeOwner action: ${action}`)
      }
    },

    projectModel(model: LifetimeOwnerState) {
      return {
        live: model.live,
        phys: model.phys,
        owner: model.owner,
        out: model.out,
      }
    },

    projectCode() {
      const { home: h } = requireServers()
      return {
        live: liveCount(h.clock.now),
        phys: physCount(),
        owner: dirToCopy(registry().owners.get(room)),
        out: lastOut,
      }
    },

    async cleanup() {
      for (const gate of [activeJobLocateGate, activeCleanScanGate, activeSaveGate]) {
        gate?.release.resolve()
      }
      jobLocateWait = undefined
      activeJobLocateGate = undefined
      cleanScanWait = undefined
      activeCleanScanGate = undefined
      saveSetWait = undefined
      activeSaveGate = undefined
      await Promise.allSettled([jobDone, saveDone].filter(Boolean))
      if (home) {
        for (const s of seats) await home.leave(s.seat).catch(() => {})
        await home.stop()
        home = undefined
      }
      if (other) {
        await other.stop()
        other = undefined
      }
    },
  }
}
