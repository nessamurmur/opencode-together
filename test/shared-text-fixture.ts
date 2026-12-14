import type { Plugin } from "@opencode/plugin"
import type { Credentials } from "../src/presence.ts"
import { diff, type Joined } from "../src/rpc.ts"
import { createPlugin } from "../src/server.ts"

// Y.encodeStateAsUpdate after inserting the text at offset 0 in getText("text") with client ID 42.
export const update = "AQEqAAQBBHRleHQQSGVsbG8sIHJvb20g8J+RiwA="
export const text = "Hello, room 👋"

type Handler = (input: object, context: unknown) => Promise<unknown>
type View = { text: string; version: string }
type Client = {
  seat: Credentials
  send: (input: object) => Promise<unknown>
  edit: (next: string) => Promise<string>
}
type Join = (room?: string) => Promise<Client>

export async function withDraft(run: (join: Join, clock: { now: number }) => Promise<void>) {
  let handlers: Record<string, Handler> = {}
  const location = { directory: "project" }
  const host = {
    location,
    storage: { scan: async () => ({ entries: [] }) },
    tool: { transform: async () => {} },
    session: { get: async () => ({ location }), hook: async () => {} },
    rpc: {
      register: async (_definition: unknown, methods: Record<string, Handler>) => {
        handlers = methods
        return { events: { emit: async () => {} } }
      },
    },
  }
  const clock = { now: 0 }
  const stop = await createPlugin({ now: () => clock.now }).setup(host as unknown as Plugin.Context)
  const context = { error: (type: string, message: string) => ({ type, message }) }
  const seats: Credentials[] = []
  const defaultRoom = crypto.randomUUID()
  const join: Join = async (room = defaultRoom) => {
    const { memberID, secret } = (await handlers.join({ room }, context)) as Joined
    const seat = { room, memberID, secret }
    seats.push(seat)
    const send = (input: object) => handlers.updateText({ ...seat, ...input }, context)
    let view: View = { text: "", version: "" }
    return {
      seat,
      send,
      async edit(next) {
        view = (await send({ version: view.version, diff: diff(view.text, next) })) as View
        return view.text
      },
    }
  }
  try {
    await run(join, clock)
  } finally {
    for (const seat of seats) await handlers.leave(seat, context)
    await stop?.()
  }
}
