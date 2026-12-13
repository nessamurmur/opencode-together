import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { expire, type Presence } from "../../src/presence.ts"
import type { Summary, SummaryCatchUp, SummaryEvent } from "../../src/rpc.ts"
import { freshRoom, startRoom } from "./support/room.ts"

const step = gs.record({
  seats: gs.sampledFrom(["stay", "leave", "expire", "sweep", "reuse", "one leaves"]),
  save: gs.sampledFrom(["saved", "lost", "failed"]),
  insert: gs.sampledFrom(["A", "日", "🦊"]),
})

type Server = Awaited<ReturnType<typeof startRoom>>

async function run(server: Server, tc: hegel.TestCase) {
  const steps = tc.draw(gs.arrays(step, { minSize: 1, maxSize: 5 }), "steps")
  const room = freshRoom()
  const presence: Presence = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1"))
  const enter = (name: string) => server.join(room, name)
  let reader = await enter("Ada")
  const { draftID } = (await server.call("open", reader)) as Summary
  const catchUp = () => server.call("catchUp", { ...reader, draftID, version: "" }) as Promise<SummaryCatchUp>
  function reload() {
    const cache = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1"))
    Object.setPrototypeOf(cache.live.get(presence.get(room)).doc, null)
  }
  let text = ""
  for (const { seats, save, insert } of steps) {
    const emptied = ["leave", "expire", "sweep"].includes(seats)
    const writer = await enter("Writer")
    const current = (await server.call("open", writer)) as Summary
    const before = await catchUp()
    const { set } = server.storage
    const saving = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    server.storage.set = async (key, value) => {
      if (save !== "failed") await set(key, value)
      saving.resolve()
      await resume.promise
      if (save !== "saved") throw new Error(save)
    }
    const start = server.events.length
    const edit = {
      ...writer,
      draftID,
      seq: 1,
      version: current.version,
      diff: { start: text.length, remove: 0, insert },
    }
    const write = server.call("update", edit)
    await saving.promise
    const leaves = []
    if (seats === "expire" || seats === "sweep") {
      server.clock.now += 15_000
      if (seats === "sweep") expire(presence, server.clock.now)
    } else if (seats === "leave" || seats === "one leaves") {
      leaves.push(server.leave(writer))
      if (emptied) leaves.push(server.leave(reader))
    }
    const newcomer = emptied && enter("Cy")
    resume.resolve()
    if (save === "saved") await write
    else await expect(write).rejects.toThrow(save)
    server.storage.set = set
    await Promise.all(leaves)
    if (newcomer) reader = await newcomer
    if (save !== "failed") text += insert
    if (!emptied && seats !== "one leaves" && save === "lost")
      expect(await server.call("update", edit)).toMatchObject({ replayed: true, text })
    const live = server.events
      .slice(start)
      .filter(({ name }) => name === "summary")
      .map(({ data }) => data as SummaryEvent)
      .filter((event) => event.op)
    expect(live).toHaveLength(!emptied && save === "saved" ? 1 : 0)
    for (const event of live) {
      expect(event.lifetime).toBe(before.lifetime)
      expect(event.op?.previousVersion).toBe(current.version)
      expect(event.op?.version).toBe(event.summary.version)
      expect(event.summary.text).toBe(text)
      if (seats === "one leaves") expect(event.summary.editors).not.toContainEqual(writer.members.at(-1))
    }
    await server.leave(writer)
    if (seats === "reuse") reload()
    const checkpoint = await catchUp()
    const reset = emptied || seats === "reuse"
    expect(checkpoint.lifetime !== before.lifetime).toBe(reset)
    if (reset) expect(checkpoint).toMatchObject({ summary: { text } })

    const { summary, members, lifetime, order } = await server.snapshot(room)
    expect(checkpoint).toMatchObject({ lifetime, order, members })
    const draft = "summary" in checkpoint ? checkpoint.summary : checkpoint
    expect(summary).toMatchObject({ text, version: draft.version, editors: draft.editors })
  }

  await server.leave(reader)
}

test("delayed saves never emit an operation into a later room lifetime", () => {
  return new hegel.Hegel(async (tc) => {
    const server = await startRoom(0)
    try {
      await run(server, tc)
    } finally {
      await server.stop()
    }
  })
    .example([{ seats: "leave", save: "saved", insert: "A" }])
    .run()
})
