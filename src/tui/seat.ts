// One client's seat in one room: join, heartbeat, rejoin, leave. No Solid, so the whole
// lifecycle can be driven by a fake RPC client in a test.
import type { LocationRef } from "@opencode/client"
import { retryUnavailable } from "../client.ts"
import { BEAT_MS, type Credentials } from "../presence.ts"
import type { DraftChange, DraftRequest, Joined, RoomKey, Snapshot, Summary, SummaryCatchUp } from "../rpc.ts"
import { type Step, step, type View } from "./view.ts"

type Call<Input> = (input: Input, options: { readonly location: LocationRef }) => Promise<unknown>

/** The part of `RpcClient<typeof Together>` a seat uses. */
export type SeatRpc = {
  readonly join: Call<{ readonly room: RoomKey; readonly name?: string }>
  readonly leave: Call<Credentials>
  readonly beat: Call<Credentials>
  readonly say: Call<Credentials & { readonly text: string }>
  readonly open?: Call<Credentials>
  readonly catchUp?: Call<Credentials & DraftRequest & { version: string }>
  readonly update?: Call<Credentials & DraftRequest & DraftChange>
  readonly send?: Call<Credentials & DraftRequest>
  readonly snapshot: Call<Credentials>
}

export type SeatOptions = {
  readonly rpc: SeatRpc
  readonly room: RoomKey
  /** The room's own session location, never the client's working directory. */
  readonly location: LocationRef
  readonly name?: string
  readonly beatMs?: number
  readonly onView: (view: View) => void
}

export type Seat = {
  readonly location?: LocationRef
  readonly memberID?: string
  closeSummary?: () => Promise<void>
  readonly apply: (next: Step) => void
  readonly resync: () => Promise<void>
  readonly say: (text: string) => Promise<void>
  readonly open: () => Promise<Summary>
  readonly catchUp?: (draftID: string, version: string) => Promise<SummaryCatchUp>
  readonly update: (draftID: string, change: DraftChange, memberID?: string) => Promise<Summary>
  readonly send: (draftID: string, expectedVersion: string) => Promise<Summary>
  readonly snapshot: () => Promise<Snapshot>
  readonly rename: (name: string | undefined) => Promise<void>
  readonly stop: () => Promise<void>
}

export function openSeat({ rpc, room, location, name, beatMs = BEAT_MS, onView }: SeatOptions): Seat {
  const at = { location }
  let view: View = { status: "idle" }
  let credentials: Credentials | undefined
  let wanted = name
  let generation = 0
  let stopped = false
  let beating: ReturnType<typeof setInterval> | undefined

  const emit = (next: Step) => {
    const updated = step(view, next)
    if (updated === view) return
    view = updated
    onView(view)
  }

  // Every await is a chance for a rename, a stop or another rejoin to make this attempt the old one.
  const stale = (attempt: number) => stopped || attempt !== generation

  const release = async () => {
    const seat = credentials
    credentials = undefined
    clearInterval(beating)
    beating = undefined
    // Leaving is a courtesy; the host drops a silent seat after 15 s anyway.
    if (seat) await rpc.leave(seat, at).catch(() => undefined)
  }

  const rejoin = async (): Promise<void> => {
    const attempt = ++generation
    emit({ type: "connecting", room })
    await release()
    if (stale(attempt)) return
    try {
      const input = wanted === undefined ? { room } : { room, name: wanted }
      const joined = (await retryUnavailable(() => rpc.join(input, at))) as Joined
      const seat: Credentials = { room, memberID: joined.memberID, secret: joined.secret }
      if (stale(attempt)) {
        // A seat won after a stop or a rename would sit in everyone else's roster until it expired.
        await rpc.leave(seat, at).catch(() => undefined)
        return
      }
      credentials = seat
      emit({ type: "joined", joined })
      beating = setInterval(() => void heartbeat(), beatMs)
    } catch (error) {
      if (stale(attempt)) return
      emit({ type: "failed", reason: rpcMessage(error) })
    }
  }

  const heartbeat = async () => {
    const attempt = generation
    const seat = credentials
    if (!seat) return
    try {
      await rpc.beat(seat, at)
    } catch (error) {
      // Any other error is transient: the next beat tries again before the seat expires.
      if (!stale(attempt) && isNotMember(error)) await rejoin()
    }
  }

  const snapshot = () => asMember(rpc.snapshot, {}) as Promise<Snapshot>

  const resync = async () => {
    const attempt = generation
    const seat = credentials
    if (!seat) return rejoin()
    try {
      await rpc.beat(seat, at)
    } catch (error) {
      if (!stale(attempt) && isNotMember(error)) await rejoin()
      return
    }
    // A snapshot that fails leaves the live view alone; the next beat or event catches up.
    const latest = await snapshot().catch(() => undefined)
    if (latest && !stale(attempt)) emit({ type: "snapshot", snapshot: latest })
  }

  const asMember = async <T extends object>(call: Call<Credentials & T> | undefined, input: T) => {
    const seat = credentials
    if (!seat) throw new Error("Not in the room yet")
    if (!call) throw new Error("Summary is unavailable")
    try {
      return await call({ ...input, ...seat }, at)
    } catch (error) {
      if (stopped || seat !== credentials || !isNotMember(error)) throw error
      await rejoin()
      const rejoined = credentials
      if (!rejoined) throw error
      return call({ ...input, ...rejoined }, at)
    }
  }

  const rename = async (next: string | undefined) => {
    wanted = next
    await rejoin()
  }

  const stop = async () => {
    if (seat.closeSummary) await seat.closeSummary()
    stopped = true
    generation++
    emit({ type: "idle" })
    await release()
  }

  const seat: Seat = {
    location,
    get memberID() {
      return credentials?.memberID
    },
    apply: emit,
    resync,
    say: async (text) => {
      await asMember(rpc.say, { text })
    },
    open: () => asMember(rpc.open, {}) as Promise<Summary>,
    catchUp: rpc.catchUp
      ? (draftID, version) => asMember(rpc.catchUp, { draftID, version }) as Promise<SummaryCatchUp>
      : undefined,
    async update(draftID, change, memberID) {
      const input = { ...change, draftID }
      if (!memberID) return asMember(rpc.update, input) as Promise<Summary>
      if (credentials?.memberID !== memberID || !rpc.update) throw new Error("Your seat changed.")
      return rpc.update({ ...input, ...credentials }, at) as Promise<Summary>
    },
    send: (draftID, expectedVersion) => asMember(rpc.send, { draftID, expectedVersion }) as Promise<Summary>,
    snapshot,
    rename,
    stop,
  }
  void rejoin()
  return seat
}

export const rpcMessage = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
    ? error.message
    : String(error)

const isNotMember = (error: unknown) =>
  typeof error === "object" && error !== null && "type" in error && error.type === "not_member"
