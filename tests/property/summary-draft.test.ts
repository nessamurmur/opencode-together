import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Plugin, StorageEntry, StorageScanOptions } from "@opencode/plugin"
import { diff, type Joined, type Snapshot, type Summary, type SummaryEvent } from "../../src/rpc.ts"
import { createPlugin } from "../../src/server.ts"
import type { SharedText, TextChange } from "../../src/shared-text.ts"
import * as Y from "../../vendor/yjs/yjs.cjs"
import { freshRoom } from "./support/room.ts"

type Handler = (input: object, context: unknown) => Promise<unknown>
type Client = Awaited<ReturnType<ReturnType<typeof host>["join"]>>

function host() {
  const room = freshRoom()
  const data = new Map<string, StorageEntry["value"]>()
  const events: SummaryEvent[] = []
  const prompts: { sessionID: string; id: string; text: string }[] = []
  const storage = {
    get: async (key: string) => data.get(key),
    scan: async ({ prefix }: StorageScanOptions) => ({
      entries: Array.from(data, ([key, value]) => ({ key, value: structuredClone(value) })).filter((entry) =>
        entry.key.startsWith(prefix),
      ),
    }),
    set: async (key: string, value: StorageEntry["value"]) => void data.set(key, structuredClone(value)),
  }

  const location = { directory: room }
  let clients = 0
  async function setup() {
    let handlers: Record<string, Handler> = {}
    const ctx = {
      location,
      storage,
      tool: { transform: async () => {} },
      session: {
        get: async () => ({ location }),
        hook: async () => {},
        prompt: async (request: (typeof prompts)[number]) => void prompts.push(request),
      },
      rpc: {
        register: async (_definition: unknown, methods: typeof handlers) => {
          handlers = methods
          return {
            events: {
              emit: async (event: string, value: SummaryEvent) => {
                if (event === "summary") events.push(value)
              },
            },
          }
        },
      },
    }
    const stop = await createPlugin().setup(ctx as unknown as Plugin.Context)
    return { handlers, stop }
  }
  let running: ReturnType<typeof setup> | undefined
  async function join(name: string, target = room) {
    clients++
    running ??= setup()
    const { handlers, stop } = await running
    const context = {
      error(type: string, message: string) {
        throw Object.assign(new Error(message), { type })
      },
    }
    const { memberID, secret, summary } = (await handlers.join({ room: target, name }, context)) as Joined
    const seat = { room: target, memberID, secret }
    return {
      memberID,
      summary,
      open: () => handlers.open(seat, context) as Promise<Summary>,
      update: (draftID: string, change: object) =>
        handlers.update({ ...seat, draftID, ...change }, context) as Promise<Summary>,
      send: (draftID: string) => handlers.send({ ...seat, draftID }, context) as Promise<Summary>,
      snapshot: async () => ((await handlers.snapshot({ room: target }, context)) as Snapshot).summary,
      async close() {
        await handlers.leave(seat, context)
        if (--clients === 0) {
          await stop?.()
          running = undefined
        }
      },
    }
  }
  return { room, join, events, prompts, storage }
}

async function withClients(count: number, run: (clients: Client[], server: ReturnType<typeof host>) => Promise<void>) {
  const server = host()
  const clients = await Promise.all(Array.from({ length: count }, (_, i) => server.join(`Writer ${i}`)))
  try {
    await run(clients, server)
  } finally {
    await Promise.all(clients.map((client) => client.close()))
  }
}

function desktop({ version }: Summary, start: number, insert: string) {
  return { version, diff: { start, remove: 0, insert } }
}

const terminal = (base: Summary, next: string) => ({ version: base.version, diff: diff(base.text, next) })

test("mixed clients converge across edit and delivery orders, including duplicate updates", () =>
  hegel.testAsync(async (tc) => {
    const inserts = tc.draw(
      gs.arrays(gs.oneOf(gs.text({ categories: ["Ll"], minSize: 1, maxSize: 8 }), gs.sampledFrom(["🦊", "日"])), {
        minSize: 2,
        maxSize: 6,
      }),
      "inserts",
    )
    const writers = inserts.map((_, i) => i)
    const order = tc.draw(gs.permutations(writers), "delivery")
    const refresh = tc.draw(gs.subsequences(writers), "read latest before editing")
    const replay = tc.draw(gs.permutations(writers), "retry")
    await withClients(inserts.length, async (clients, { events }) => {
      const opened = await Promise.all(clients.map((c) => c.open()))
      const initial = opened[0]
      expect(opened.every((s) => s.draftID === initial.draftID)).toBe(true)
      expect(events).toHaveLength(clients.length)
      for (const [i, { summary }] of events.entries()) {
        const editors = clients.slice(0, i + 1).map((c) => c.memberID)
        expect(summary.editors.map((m) => m.memberID).sort()).toEqual(editors.sort())
      }
      const { draftID } = initial
      const base = await clients[0].update(draftID, terminal(initial, writers.join("")))
      const edits: TextChange[] = []
      let latest = base
      for (const i of order) {
        const seen = refresh.includes(i) ? latest : base
        const position = seen.text.indexOf(String(i))
        edits[i] =
          i % 2 ? desktop(seen, position, inserts[i]) : terminal(seen, seen.text.replace(String(i), inserts[i] + i))
        latest = await clients[i].update(draftID, edits[i])
      }
      const expected = inserts.map((s, i) => s + i).join("")
      expect(latest.text).toBe(expected)
      for (const i of replay) expect(await clients[i].update(draftID, edits[i])).toEqual(latest)
      expect(events).toHaveLength(clients.length + 1 + inserts.length)
      for (const client of clients) expect(await client.snapshot()).toEqual(latest)
      const doc = new Y.Doc()
      for (const { summary } of events.toReversed()) Y.applyUpdate(doc, Buffer.from(summary.update, "base64"))
      expect(doc.getText("text").toString()).toBe(expected)
      doc.destroy()
    })
  }))

test("mixed clients racing to send produce exactly one prompt", () =>
  hegel.testAsync(async (tc) => {
    const count = tc.draw(gs.integers({ minValue: 2, maxValue: 6 }), "clients")
    const order = tc.draw(gs.permutations(Array.from({ length: count }, (_, i) => i)), "order")
    await withClients(count, async (clients, { prompts, room, events }) => {
      const initial = await clients[0].open()
      const { draftID } = initial
      const base = await clients[0].update(draftID, terminal(initial, "room"))
      await Promise.all([
        clients[0].update(draftID, terminal(base, "room!")),
        clients[1].update(draftID, desktop(base, 0, "Hello ")),
      ])
      const sends = await Promise.allSettled(order.map((i) => clients[i].send(draftID)))
      expect(prompts).toHaveLength(1)
      const winners = sends.filter((s) => s.status === "fulfilled")
      expect(winners).toHaveLength(1)
      const sent = winners[0].value
      for (const s of sends) if (s.status === "rejected") expect(s.reason.type).toBe("draft_sent")
      const winner = order[sends.indexOf(winners[0])]
      expect(sent.sentBy?.memberID).toBe(clients[winner].memberID)
      expect(sent.text).toBe("Hello room!")
      expect(prompts[0]).toMatchObject({ sessionID: room, text: `Room summary from Writer ${winner}\nHello room!` })
      expect(events.filter((e) => e.summary.sentBy)).toMatchObject([{ room, summary: sent }])
      for (const client of clients) expect(await client.snapshot()).toEqual(sent)
    })
  }))

test("a send includes every accepted edit and refuses every late edit", () =>
  hegel.testAsync(async (tc) => {
    const order = tc.draw(gs.permutations(["terminal", "desktop", "send"] as const), "order")
    await withClients(2, async ([a, b], { prompts }) => {
      const initial = await a.open()
      const { draftID } = initial
      const base = await a.update(draftID, terminal(initial, "room"))
      const prefix = desktop(base, 0, "Hello ")
      const calls = {
        terminal: () => a.update(draftID, terminal(base, "room!")),
        desktop: () => b.update(draftID, prefix),
        send: () => a.send(draftID),
      }
      const results = await Promise.allSettled(order.map((step) => calls[step]()))
      const freeze = order.indexOf("send")
      for (const [i, result] of results.entries()) {
        if (i <= freeze) expect(result.status).toBe("fulfilled")
        else expect(result).toMatchObject({ status: "rejected", reason: { type: "draft_sent" } })
      }
      const text = `${order.indexOf("desktop") < freeze ? "Hello " : ""}room${order.indexOf("terminal") < freeze ? "!" : ""}`
      expect((await b.snapshot())?.text).toBe(text)
      expect(prompts.map((p) => p.text)).toEqual([`Room summary from Writer 0\n${text}`])
    })
  }))

test("after every seat leaves, the log restores stale edits and a sent draft stays frozen", async () => {
  const { join, prompts } = host()
  const a = await join("Ada")
  const initial = await a.open()
  const { draftID } = initial
  const base = await a.update(draftID, terminal(initial, "abcd"))
  const merged = await a.update(draftID, desktop(base, 2, "!"))
  await a.close()
  const b = await join("Bo")
  expect(b.summary).toEqual({ ...merged, editors: [] })
  const edited = await b.update(draftID, terminal(base, "ad"))
  expect(edited.text).toBe("a!d")
  const sent = await b.send(draftID)
  await b.close()
  const c = await join("Cy")
  try {
    expect(c.summary).toEqual(sent)
    await expect(c.send(draftID)).rejects.toMatchObject({ type: "draft_sent" })
    const late = terminal(edited, "kept")
    await expect(c.update(draftID, late)).rejects.toMatchObject({ type: "draft_sent" })
    const next = await c.open()
    expect(next.draftID).not.toBe(draftID)
    await expect(c.update(draftID, desktop(edited, 0, "late"))).rejects.toMatchObject({ type: "draft_sent" })
    expect(await c.snapshot()).toEqual(next)
    expect((await c.update(next.draftID, terminal(next, "kept"))).text).toBe("kept")
    expect(prompts).toHaveLength(1)
  } finally {
    await c.close()
  }
})

test("a live upgrade preserves the human edit when generated text expects an empty draft", async () => {
  const { room, join } = host()
  const ada = await join("Ada")
  const initial = await ada.open()
  const { draftID } = initial
  const human = await ada.update(draftID, terminal(initial, "Human"))

  // The previous plugin left a live document whose append ignored expectedVersion.
  const seats = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")).get(room)
  const cached: { doc: Pick<SharedText, "view" | "append"> } = Reflect.get(
    globalThis,
    Symbol.for("opencode-together/summary@1"),
  ).live.get(seats)
  const { doc } = cached
  cached.doc = {
    get view() {
      return doc.view
    },
    append: (log, seat, { version, diff }) => doc.append(log, seat, { version, diff }),
  }

  const bo = await join("Bo")
  const result = await bo.update(draftID, { ...terminal(initial, "Generated"), expectedVersion: initial.version })
  await ada.close()
  await bo.close()
  const reopened = await join("Cy")
  await reopened.close()
  const expected = { text: "Human", version: human.version }
  expect(result).toMatchObject(expected)
  expect(reopened.summary).toMatchObject(expected)
})

test("a failed write cannot leak into the next snapshot or prompt", async () => {
  await withClients(2, async ([a, b], { storage, prompts }) => {
    const base = await a.open()
    const { draftID } = base
    const save = storage.set
    storage.set = async () => {
      throw new Error("write failed")
    }
    await expect(a.update(draftID, terminal(base, "unsaved"))).rejects.toThrow("write failed")
    storage.set = save
    expect(await b.snapshot()).toEqual(base)
    await expect(b.send(draftID)).rejects.toMatchObject({ type: "empty_draft" })
    expect(prompts).toHaveLength(0)
  })
})

test("a lost receipt never prompts the session again on retry or reload", async () => {
  await withClients(2, async ([a, b], { storage, prompts }) => {
    const base = await a.open()
    const { draftID } = base
    await a.update(draftID, terminal(base, "once"))
    const save = storage.set
    storage.set = async (key, value) => {
      if (prompts.length) throw new Error("lost receipt")
      await save(key, value)
    }
    await expect(a.send(draftID)).rejects.toThrow("lost receipt")
    storage.set = save
    await expect(b.send(draftID)).rejects.toMatchObject({ type: "draft_sent" })
    const sent = await b.snapshot()
    expect(sent?.sentBy?.memberID).toBe(a.memberID)
    expect(prompts).toHaveLength(1)
    expect(prompts[0].id).toStartWith("msg_")
    expect((await b.open()).draftID).not.toBe(draftID)
    expect(prompts).toHaveLength(1)
  })
})

test("the server refuses a foreign draft, a missing seat and malformed changes", async () => {
  await withClients(2, async ([a, b], { room, join, events, prompts }) => {
    const initial = await a.open()
    const { draftID } = initial
    const otherRoom = `${room}/different`
    const other = await join("Cy", otherRoom)
    let foreign: Summary
    try {
      foreign = await other.open()
      await expect(other.update(draftID, terminal(initial, "other"))).rejects.toMatchObject({ type: "draft_sent" })
      await expect(a.send(foreign.draftID)).rejects.toMatchObject({ type: "draft_sent" })
      for (const change of [{}, { ...terminal(initial, "x"), version: "unknown" }]) {
        await expect(b.update(draftID, change)).rejects.toMatchObject({ type: "invalid_update" })
      }
    } finally {
      await other.close()
    }
    for (const call of [other.open, () => other.update(draftID, terminal(initial, "x")), () => other.send(draftID)]) {
      await expect(call()).rejects.toMatchObject({ type: "not_member" })
    }
    expect(await b.snapshot()).toEqual(initial)
    expect(prompts).toHaveLength(0)
    expect(events).toMatchObject([
      { room, summary: initial },
      { room: otherRoom, summary: foreign },
      { room: otherRoom, summary: { ...foreign, editors: [] } },
    ])
  })
})

test("raw updates require an upgrade and leave the draft unchanged", async () => {
  await withClients(2, async ([ada, bo], { events }) => {
    const initial = await ada.open()
    const { draftID } = initial
    const change = terminal(initial, "keep")
    const base = await ada.update(draftID, change)
    for (const request of [
      { update: base.update },
      { update: "bad" },
      { update: null },
      { ...change, update: base.update },
      { ...terminal(base, "lost"), update: "", expectedVersion: initial.version },
    ]) {
      await expect(ada.update(draftID, request)).rejects.toMatchObject({
        type: "version_mismatch",
        message: expect.stringMatching(/upgrade/i),
      })
      expect(await bo.snapshot()).toEqual(base)
    }
    expect(events).toHaveLength(2)
  })
})

test("invalid ranges leave the draft unchanged, even if the latest text has a valid offset", async () => {
  await withClients(2, async ([ada, bo], { events }) => {
    const initial = await ada.open()
    const { draftID } = initial
    const fox = await ada.update(draftID, terminal(initial, "🦊"))
    const letter = await ada.update(draftID, terminal(fox, "B"))
    for (const [start, remove] of [
      [-1, 1],
      [1, -1],
      [0.5, 0],
      [0, 0.5],
      [3, 0],
      [0, 3],
      [1, 0],
      [1, 1],
      [0, 1],
    ]) {
      const change = { version: fox.version, diff: { start, remove, insert: "X" } }
      for (const request of [change, { ...change, expectedVersion: fox.version }]) {
        await expect(bo.update(draftID, request)).rejects.toMatchObject({ type: "invalid_update" })
      }
      expect(await ada.snapshot()).toEqual(letter)
    }
    expect(await bo.update(draftID, { ...desktop(fox, 2, "!"), expectedVersion: fox.version })).toEqual(letter)
    expect(events).toHaveLength(3)
    expect((await bo.update(draftID, desktop(letter, 1, "!"))).text).toBe("B!")
  })
})

test("retrying a range edit preserves the teammate's prefix after reopening", async () => {
  const { join } = host()
  const ada = await join("Ada")
  const bo = await join("Bo")
  const initial = await ada.open()
  const { draftID } = initial
  const pending = desktop(initial, 0, "A")
  const latest = await ada.update(draftID, pending)
  await bo.update(draftID, terminal(latest, "XA"))
  expect((await ada.update(draftID, pending)).text).toBe("XA")
  await ada.close()
  await bo.close()
  const renamed = await join("Cy")
  try {
    await expect(renamed.update(draftID, { update: latest.update })).rejects.toMatchObject({ type: "version_mismatch" })
    expect((await renamed.snapshot())?.text).toBe("XA")
  } finally {
    await renamed.close()
  }
})
