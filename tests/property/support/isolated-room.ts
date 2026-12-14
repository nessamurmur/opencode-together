import type { Plugin } from "@opencode/plugin"
import { join, type Presence } from "../../../src/presence.ts"
import type { PresenceEvent, SummaryEvent } from "../../../src/rpc.ts"
import { summaryDrafts } from "../../../src/summary-draft.ts"
import { fakeStorage, freshRoom } from "./room.ts"

export function isolatedRoom() {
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
      const drafts = summaryDrafts(ctx, presence, () => clock.now, emit)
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
