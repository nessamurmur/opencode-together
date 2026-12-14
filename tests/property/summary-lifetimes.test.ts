import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { Plugin } from "@opencode/plugin"
import { beat, expire, join, leave, type Presence } from "../../src/presence.ts"
import type { Summary, SummaryCatchUp } from "../../src/rpc.ts"
import { summaryDrafts } from "../../src/summary-draft.ts"
import { freshRoom } from "./support/room.ts"

const step = gs.record({
  change: gs.sampledFrom(["leave", "expire", "sweep", "restart", "one leaves", "one expires"]),
  save: gs.sampledFrom(["none", "failed", "lost reply", "saved"]),
  insert: gs.sampledFrom(["a", "🦊", "日"]),
})

test("catch-up replays only this room lifetime across delayed saves and seat changes", () =>
  hegel.testAsync(async (tc) => {
    const steps = tc.draw(gs.arrays(step, { minSize: 1, maxSize: 8 }), "steps")
    const room = freshRoom()
    let presence: Presence = new Map()
    let now = 0
    let stored: unknown
    const store = async (_key: string, value: unknown) => {
      stored = structuredClone(value)
    }
    const storage = {
      scan: async () => ({ entries: stored ? [{ value: structuredClone(stored) }] : [] }),
      set: store,
    }
    const start = () =>
      summaryDrafts(
        {
          storage,
          location: { directory: room },
          session: { get: async () => ({ location: { directory: room } }) },
        } as unknown as Plugin.Context,
        presence,
        () => now,
        async () => {},
      )
    const enter = () => {
      const { member, secret } = join(presence, room, "Editor", now)
      return { room, memberID: member.memberID, secret }
    }
    let drafts = start()
    let reader = enter()
    const { draftID } = (await drafts.act("open", reader)) as Summary
    const versions = [""]
    let first = 0
    let text = ""
    for (const { change, save, insert } of steps) {
      const writer = enter()
      const confirmed = (await drafts.act("open", writer)) as Summary
      const edit = (insert: string) =>
        drafts.act("update", {
          ...writer,
          draftID,
          version: versions.at(-1),
          diff: { start: text.length, remove: 0, insert },
        }) as Promise<Summary>
      const written = await edit(insert)
      text += insert
      versions.push(written.version)

      const saving = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      storage.set = async (key, value) => {
        saving.resolve()
        await resume.promise
        if (save !== "failed") await store(key, value)
        if (save !== "saved") throw new Error(save)
      }
      const pending = save === "none" ? undefined : edit("!")
      if (pending) await saving.promise

      if (change === "leave" || change === "one leaves") {
        leave(presence, writer)
        if (change === "leave") leave(presence, reader)
      } else if (change === "restart") {
        presence = new Map()
      } else {
        now += 10_000
        if (change === "one expires") beat(presence, reader, now)
        now += 5_000
        if (change === "sweep") expire(presence, now)
      }
      const continuous = change === "one leaves" || change === "one expires"
      if (continuous) expect(beat(presence, reader, now)).toBe(true)
      else reader = enter()

      resume.resolve()
      if (pending) {
        if (save === "saved") await pending
        else await expect(pending).rejects.toThrow(save)
      }
      storage.set = store
      if (change === "restart") drafts = start()
      await drafts.prune(room)
      const { summary } = await drafts.snapshot(room)
      if (!summary) throw new Error("Missing draft")
      if (save === "saved" || save === "lost reply") {
        text += "!"
        versions.push(summary.version)
      }
      expect(summary.text).toBe(text)
      if (!continuous || save === "failed" || save === "lost reply") first = versions.length - 1
      for (const [i, version] of versions.entries()) {
        const reply = (await drafts.act("catchUp", { ...reader, draftID, version })) as SummaryCatchUp
        if (i < first || first === versions.length - 1) expect(reply).toMatchObject({ summary })
        else {
          if (!("ops" in reply)) throw new Error("Missing live replay")
          expect(reply.ops.map((op) => op.version)).toEqual(versions.slice(i + 1))
        }
        if (version === confirmed.version) {
          const current = "summary" in reply ? reply.summary : reply
          expect(current.editors).toEqual(summary.editors)
          expect(
            "summary" in reply
              ? reply.summary.text
              : reply.ops.reduce((s, op) => s + op.ranges[0].insert, confirmed.text),
          ).toBe(text)
        }
      }
    }
    leave(presence, reader)
    await drafts.prune(room)
  }))

test.each(["update", "catchUp"] as const)("%s waiting for the draft rejects old seats", async (method) => {
  let now = 0
  const room = freshRoom()
  const presence: Presence = new Map()
  const draftID = "original"
  const loading = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let value: unknown = { draftID, log: [] }
  const storage = {
    scan: async () => {
      loading.resolve()
      await resume.promise
      return { entries: [{ value }] }
    },
    set: async (_key: string, next: unknown) => {
      value = next
    },
  }
  const drafts = summaryDrafts(
    {
      storage,
      location: { directory: room },
      session: { get: async () => ({ location: { directory: room } }) },
    } as unknown as Plugin.Context,
    presence,
    () => now,
    async () => {},
  )
  const enter = () => {
    const { member, secret } = join(presence, room, "Editor", now)
    return { room, memberID: member.memberID, secret, draftID, version: "" }
  }
  const writer = enter()
  const pending =
    method === "catchUp"
      ? drafts.act("catchUp", writer)
      : drafts.act("update", { ...writer, diff: { start: 0, remove: 0, insert: "a" } })
  await loading.promise
  if (method === "catchUp") now = 15_000
  else leave(presence, writer)
  const reader = enter()
  resume.resolve()
  expect(await pending).toBe("not_member")
  expect(await drafts.act("catchUp", reader)).toMatchObject({ summary: { draftID, text: "" } })
})
