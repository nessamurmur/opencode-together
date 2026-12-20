// The real room server on a fake host: storage in a Map, a clock the test moves, and a record of every event the
// server emits and every part of the host it touches.
import type { Plugin, StorageEntry, StorageScanOptions } from "@opencode/plugin"
import type { Joined, Snapshot } from "../../../src/rpc.ts"
import { createPlugin } from "../../../src/server.ts"

type Json = StorageEntry["value"]
type Handler = (input: unknown, context: unknown) => Promise<unknown>

export type Seat = { room: string; memberID: string; secret: string }

export function fakeStorage() {
  const data = new Map<string, Json>()
  return {
    data,
    get: async (key: string) => data.get(key),
    set: async (key: string, value: Json) => void data.set(key, value),
    remove: async (key: string) => void data.delete(key),
    scan: async ({ prefix, after, limit = 64 }: StorageScanOptions) => {
      const keys = [...data.keys()]
        .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
        .sort()
      const page = keys.slice(0, limit)
      const entries = page.map((key) => ({ key, value: data.get(key) as Json }))
      return keys.length > limit ? { entries, next: page.at(-1) } : { entries }
    },
  }
}

let rooms = 0
/** A room key no other test case has used: live presence is kept once per process. */
export const freshRoom = () => `room-${rooms++}`

// Project-local installs evaluate distinct server, draft and SharedText modules in one
// OpenCode process. Evict just those modules. Existing handlers keep their own imports.
export async function freshPlugin() {
  for (const file of ["server", "summary-draft", "shared-text"]) {
    delete require.cache[require.resolve(`../../../src/${file}.ts`)]
  }
  return (await import("../../../src/server.ts")).createPlugin
}

export async function startRoom(
  now: number,
  prompt?: (request: { text: string }) => Promise<void>,
  directory = "/project",
  entry = createPlugin,
  options: {
    summaryLog?: (room: string) => boolean
    directoryFor?: (room: string) => string
    registering?: () => Promise<void>
    maxReplies?: number
    window?: number
    onEmit?: (name: string, data: unknown) => Promise<void> | void
    onLocate?: (room: string) => Promise<void> | void
  } = {},
) {
  const clock = { now }
  const storage = fakeStorage()
  const events: { name: string; data: unknown }[] = []
  const touched: string[] = []
  let handlers: Record<string, Handler> = {}
  const host = {
    location: { directory },
    storage,
    rpc: {
      register: async (_definition: unknown, registered: Record<string, Handler>) => {
        if (options.registering) await options.registering()
        handlers = registered
        return {
          dispose: async () => {},
          events: {
            emit: async (name: string, data: unknown) => {
              events.push({ name, data })
              await options.onEmit?.(name, data)
            },
          },
        }
      },
    },
  }
  let registering = true
  const ctx = new Proxy(host, {
    get(target, property) {
      if (registering && property === "tool") return { transform: async () => {} }
      if (property === "session")
        return {
          get: async ({ sessionID }: { sessionID: string }) => {
            await options.onLocate?.(sessionID)
            return { location: { directory: options.directoryFor?.(sessionID) ?? directory } }
          },
          hook: async () => {},
          prompt,
        }
      if (!(property in target)) touched.push(String(property))
      return Reflect.get(target, property)
    },
  })
  // A sweep interval this long never fires, so only the test moves time.
  const setup = (entry: typeof createPlugin) =>
    entry({
      summaryLog: options.summaryLog,
      now: () => clock.now,
      sweepMs: 3_600_000,
      maxReplies: options.maxReplies,
      window: options.window,
    }).setup(ctx as unknown as Plugin.Context)
  let stop = await setup(entry)
  registering = false
  const context = {
    signal: new AbortController().signal,
    error: (type: string, message: string) => ({ type, message }),
  }
  const call = (method: string, input: object) => handlers[method](input, context)
  return {
    call,
    clock,
    storage,
    events,
    touched,
    stop: () => stop?.(),
    // OpenCode's location.reload tears down the plugin and runs its entry again. Keep the host,
    // including storage and in-flight RPCs. A new build also evaluates fresh server modules.
    async reload(fresh = true) {
      await stop?.()
      await this.start(fresh)
    },
    async start(fresh = true) {
      if (fresh) entry = await freshPlugin()
      registering = true
      stop = await setup(entry)
      registering = false
    },
    join: (room: string, name?: string) => call("join", { room, name }) as Promise<Joined>,
    leave: (seat: Seat) => call("leave", seat),
    beat: (seat: Seat) => call("beat", seat),
    say: (seat: Seat, text: string) => call("say", { ...seat, text }),
    snapshot: (room: string) => call("snapshot", { room }) as Promise<Snapshot>,
  }
}
