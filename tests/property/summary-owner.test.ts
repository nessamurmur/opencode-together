import { expect, test } from "bun:test"
import { freshPlugin, freshRoom, startRoom } from "./support/room.ts"

type CatchUp = { lifetime: string; order: number; ops?: unknown[]; summary?: { text?: string } }
type Opened = { draftID: string; version: string }
type Edited = { version: string }

const registry = () =>
  Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")) as {
    positions: Map<string, { cursor: { lifetime: string; order: number } }>
    queue: Map<string, Promise<void> | undefined>
  }

async function sweptByOther() {
  const room = freshRoom()
  const home = await startRoom(0, undefined, "A", await freshPlugin())
  const original = globalThis.setInterval
  let sweep: (() => void) | undefined
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    sweep ??= fn
    return original(fn, ms)
  }) as typeof setInterval
  const other = await startRoom(0, undefined, "B", await freshPlugin())
  try {
    const seat = async () => {
      const joined = await home.join(room)
      return { room, memberID: joined.memberID, secret: joined.secret }
    }
    const a = await seat()
    const b = await seat()
    await seat()
    const opened = (await home.call("open", a)) as Opened
    const edit = (version: string, start: number, insert: string) =>
      home.call("update", {
        ...a,
        draftID: opened.draftID,
        version,
        diff: { start, remove: 0, insert },
      }) as Promise<Edited>
    const x = await edit("", 0, "X")
    home.clock.now = 10_000
    await home.beat(a)
    await home.beat(b)
    await home.reload()
    home.clock.now = 15_000
    other.clock.now = 15_000
    sweep?.()
    await registry().queue.get(room)
    const cursor = registry().positions.get(room)?.cursor
    if (!cursor) throw new Error("sweep left no position")
    await home.call("open", b)
    await seat()
    home.events.length = 0
    other.events.length = 0
    return { home, other, a, draftID: opened.draftID, version: x.version, cursor }
  } finally {
    globalThis.setInterval = original
  }
}

function broadcasts(home: Awaited<ReturnType<typeof startRoom>>, other: Awaited<ReturnType<typeof startRoom>>) {
  return [...home.events, ...other.events].filter((event) => {
    const data = event.data as { op?: unknown }
    return event.name === "summary" && data.op !== undefined
  })
}

test("foreign sweep then reload of the sweeping copy keeps the committed edit", async () => {
  const { home, other, a, draftID, version, cursor } = await sweptByOther()
  try {
    const set = home.storage.set
    home.storage.set = async (...args) => {
      await set(...args)
      await other.stop()
    }
    await home.call("update", { ...a, draftID, version, diff: { start: 1, remove: 0, insert: "Y" } })
    const reply = (await home.call("catchUp", { ...a, draftID, version })) as CatchUp
    expect(broadcasts(home, other)).toHaveLength(1)
    expect(reply.ops).toHaveLength(1)
    expect(reply.lifetime).toBe(cursor.lifetime)
  } finally {
    await home.stop()
    await other.stop()
  }
})

test("foreign sweep then reload of the room owner starts a new lifetime", async () => {
  const { home, other, a, draftID, version, cursor } = await sweptByOther()
  try {
    await home.call("update", { ...a, draftID, version, diff: { start: 1, remove: 0, insert: "Y" } })
    expect(broadcasts(home, other)).toHaveLength(1)
    await home.reload()
    const reply = (await home.call("catchUp", { ...a, draftID, version })) as CatchUp
    expect(reply.lifetime).not.toBe(cursor.lifetime)
    expect(reply.order).toBe(0)
    expect(reply.summary?.text).toBe("XY")
    expect(reply.ops ?? []).toHaveLength(0)
  } finally {
    await home.stop()
    await other.stop()
  }
})
