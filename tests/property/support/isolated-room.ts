import type { Plugin } from "@opencode/plugin"
import { join, type Presence } from "../../../src/presence.ts"
import type { PresenceEvent, SummaryEvent } from "../../../src/rpc.ts"
import { summaryRequestID } from "../../../src/rpc.ts"
import { summaryDrafts } from "../../../src/summary-draft.ts"
import { fakeStorage, freshRoom } from "./room.ts"

export function isolatedRoom(
  options: { maxReplies?: number; window?: number; summaryLog?: (room: string) => boolean } = {},
) {
  const room = freshRoom()
  const presence: Presence = new Map()
  const clock = { now: 0 }
  const setups: ReturnType<typeof summaryDrafts>[] = []
  function copy(directory: string) {
    const location = { directory: "home" }
    const events: (PresenceEvent | SummaryEvent)[] = []
    const prompts: string[] = []
    const io: string[] = []
    const kv = fakeStorage()
    const storage = {
      ...kv,
      async get(key: string) {
        io.push(key)
        return kv.get(key)
      },
      async scan(options: Parameters<typeof kv.scan>[0]) {
        io.push(options.prefix)
        return kv.scan(options)
      },
      async set(...args: Parameters<typeof kv.set>) {
        io.push(args[0])
        await kv.set(...args)
      },
    }
    const session = {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location }),
      prompt: async ({ text }: { text: string }) => void prompts.push(text),
    }
    const emit = async (event: PresenceEvent | SummaryEvent) => void events.push(event)
    function start() {
      const ctx = { location: { directory }, storage, session } as unknown as Plugin.Context
      const drafts = summaryDrafts(
        ctx,
        presence,
        () => clock.now,
        emit,
        options.summaryLog,
        options.maxReplies,
        options.window,
      )
      drafts.own((room) => drafts.prune(room, emit))
      setups.push(drafts)
      return drafts
    }
    return { location, storage, io, events, prompts, session, emit, start, drafts: start() }
  }
  return {
    room,
    presence,
    clock,
    home: copy("home"),
    other: copy("other"),
    join(name = "Ada") {
      const { member, secret } = join(presence, room, name, clock.now)
      return { room, memberID: member.memberID, secret }
    },
    [Symbol.dispose]() {
      for (const setup of setups) setup.stop()
    },
  }
}

export async function commitRoom() {
  const r = isolatedRoom()
  const { room, home, other } = r
  const { storage } = home
  const { set } = storage
  storage.set = (key, value) => set(key, JSON.parse(JSON.stringify(value)))
  const ada = r.join()
  const bo = r.join("Bo")
  const { commit } = other.drafts
  const open = (seat: typeof ada) => commit({ ...seat, protocol: "v2", method: "open" })
  await other.drafts.initialize(room, "stream")
  const opened = await open(ada)
  if (typeof opened === "string" || !opened.reply) throw new Error("Missing draft")
  const { draftID } = opened.reply
  function request(seat: typeof ada, seq: number) {
    return { ...seat, draftID, protocol: "v2", seq, requestID: summaryRequestID(draftID, seat.memberID, seq) } as const
  }
  function edit(seat: typeof ada, version: string, start: number, insert: string, seq = 1) {
    return { ...request(seat, seq), method: "update" as const, version, diff: { start, remove: 0, insert } }
  }
  const bytes = () => JSON.stringify([...storage.data])
  return { ...r, storage, ada, bo, draftID, commit, open, request, edit, bytes }
}
