import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { Credentials } from "../src/presence.ts"
import type { Joined } from "../src/rpc.ts"
import { createPlugin } from "../src/server.ts"
import * as Y from "../vendor/yjs/yjs.cjs"
import { text, update } from "./shared-text-fixture.ts"

type Handler = (input: object, context: unknown) => Promise<unknown>
const context = { error: (type: string) => ({ type }) }
let handlers: Record<string, Handler>
let seat: Credentials
let stop: Plugin.Cleanup | undefined

beforeEach(async () => {
  const host = {
    storage: { scan: async () => ({ entries: [] }) },
    rpc: {
      register: async (_definition: unknown, methods: Record<string, Handler>) => {
        handlers = methods
        return { events: { emit: async () => {} } }
      },
    },
  }
  stop = (await createPlugin().setup(host as unknown as Plugin.Context)) ?? undefined
  const room = crypto.randomUUID()
  const { memberID, secret } = (await handlers.join({ room }, context)) as Joined
  seat = { room, memberID, secret }
})

afterEach(async () => {
  await handlers.leave(seat, context)
  await stop?.()
})

test("the room returns a base64 Yjs update that recreates the text in a fresh document", async () => {
  const reply = (await handlers.updateText({ ...seat, update }, context)) as { update: string }
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Buffer.from(reply.update, "base64"))
  expect(doc.getText("text").toString()).toBe(text)
  doc.destroy()
})

test("the room refuses an update with a wrong secret", async () => {
  const reply = await handlers.updateText({ ...seat, secret: "wrong", update }, context)
  expect(reply).toMatchObject({ type: "not_member" })
})

test("the room refuses malformed base64 and truncated Yjs data", async () => {
  for (const invalid of [`${update}!`, "AA=="]) {
    const reply = await handlers.updateText({ ...seat, update: invalid }, context)
    expect(reply).toMatchObject({ type: "invalid_update" })
  }
})
