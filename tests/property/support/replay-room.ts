import { type SummaryCursor, type SummaryRead, type SummaryReplay, summaryRequestID } from "../../../src/rpc.ts"
import { freshRoom, type Seat, startRoom } from "./room.ts"

type Reader = Seat & { protocol: "v2" }

export async function replayRoom() {
  const room = freshRoom()
  let enabled = true
  const server = await startRoom(0, undefined, "home", undefined, { summaryLog: (id) => enabled && room === id })
  const { call, storage } = server
  const seats: Reader[] = []
  return {
    ...server,
    room,
    enable(value: boolean) {
      enabled = value
    },
    bytes: () => JSON.stringify([...storage.data]),
    async enter(name: string) {
      const joined = (await call("join", { room, name, protocol: "v2" })) as Seat & SummaryRead
      const { memberID, secret } = joined
      const seat = { room, memberID, secret, protocol: "v2" } as const
      seats.push(seat)
      return { ...seat, cursor: joined.cursor }
    },
    open: (seat: Reader) => call("open", seat) as Promise<SummaryRead & { nextSeq: number | null }>,
    snapshot: (seat: Reader) => call("snapshot", seat) as Promise<SummaryRead>,
    since: (seat: Reader, after: SummaryCursor) => call("catchUp", { ...seat, after }) as Promise<SummaryReplay>,
    edit(
      { memberID, protocol, secret }: Reader,
      { draftID, version }: SummaryCursor,
      start: number,
      insert: string,
      seq = 1,
    ) {
      if (!draftID || version === null) throw new Error("Expected an open draft")
      return {
        room,
        memberID,
        protocol,
        secret,
        draftID,
        version,
        seq,
        requestID: summaryRequestID(draftID, memberID, seq),
        diff: { start, remove: 0, insert },
      }
    },
    async [Symbol.asyncDispose]() {
      for (const seat of seats) await server.leave(seat)
      await server.stop()
    },
  }
}
