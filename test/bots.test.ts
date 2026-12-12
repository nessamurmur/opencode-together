import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { routines } from "../src/bots/routines.ts"
import { withRoutines } from "../src/bots/routines-tools.ts"
import { botHandlers } from "../src/bots/server.ts"
import { localBotStore } from "../src/bots/store.ts"
import { host } from "./routines-host.ts"

const dirs: string[] = []
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "together-bots-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function scheduledBot() {
  const ctx = { ...host(), tool: { transform: async () => {} } }
  const store = localBotStore(await directory())
  const rpc = await withRoutines(ctx as unknown as Plugin.Context, botHandlers(store))
  const bot = await rpc.createBot({ name: "Scout", job: "Check trains" })
  const routine = { name: "Trains", schedule: "every 1 hour", prompt: "Check train times." }
  await routines(ctx, bot.id).create(routine)
  return { ctx, rpc, bot, routine }
}

test("deleteBot cancels only the selected bot's routines", async () => {
  const { ctx, rpc, bot, routine } = await scheduledBot()
  const other = await rpc.createBot({ name: "Scout", job: "Check buses" })
  await routines(ctx, bot.id).create({ ...routine, name: "Delays" })
  const foreign = await routines(ctx, other.id).create(routine)
  ctx.rows.push({ ...ctx.rows[0], id: "unrelated", name: "Personal reminder" })

  await rpc.deleteBot({ id: bot.id })
  expect((await rpc.listBots({})).bots).toEqual([other])
  expect(ctx.rows.map((row) => row.id)).toEqual([foreign.id, "unrelated"])
})

test("deleteBot keeps the bot available when cancellation fails", async () => {
  const { ctx, rpc, bot } = await scheduledBot()
  const api = ctx.experimental.automation
  const remove = api.delete
  api.delete = async () => {
    throw new Error("offline")
  }
  await expect(rpc.deleteBot({ id: bot.id })).rejects.toThrow("offline")
  expect((await rpc.listBots({})).bots).toEqual([bot])
  expect(ctx.rows).toHaveLength(1)

  api.delete = remove
  await rpc.deleteBot({ id: bot.id })
  expect((await rpc.listBots({})).bots).toEqual([])
  expect(ctx.rows).toHaveLength(0)
})

test("deleteBot keeps bots with hidden schedules when automations are off", async () => {
  const { ctx, rpc, bot } = await scheduledBot()
  ctx.experimental.automation.list = async () => {
    throw Object.assign(new Error("disabled"), { _tag: "Automation.DisabledError" })
  }
  await expect(rpc.deleteBot({ id: bot.id })).rejects.toThrow("disabled")
  expect((await rpc.listBots({})).bots).toEqual([bot])
  expect(ctx.rows).toHaveLength(1)
})

test("deleteBot keeps an older bot with no chat when automations are off", async () => {
  const ctx = { ...host(), tool: { transform: async () => {} } }
  ctx.experimental.automation.list = async (scope?: { sessionID?: string; directory?: string }) => {
    if (scope?.sessionID) throw Object.assign(new Error("missing chat"), { _tag: "Session.NotFoundError" })
    if (scope?.directory) throw Object.assign(new Error("disabled"), { _tag: "Automation.DisabledError" })
    return []
  }
  const store = localBotStore(await directory())
  const bot = await store.create({ name: "Scout", job: "Check trains" })
  const rpc = await withRoutines(ctx as unknown as Plugin.Context, botHandlers(store))
  await expect(rpc.deleteBot(bot)).rejects.toThrow("disabled")
  expect(await store.list()).toEqual([bot])
})

test("deleteBot can retry a failed store write with automations off", async () => {
  const ctx = { ...host(), tool: { transform: async () => {} } }
  ctx.experimental.automation.list = async () => {
    throw Object.assign(new Error("disabled"), { _tag: "Automation.DisabledError" })
  }
  const store = localBotStore(await directory())
  const failing = {
    ...store,
    async delete() {
      throw new Error("read-only store")
    },
  }
  const rpc = await withRoutines(ctx as unknown as Plugin.Context, botHandlers(failing))
  const bot = await rpc.createBot({ name: "Scout", job: "Check trains" })
  await expect(rpc.deleteBot(bot)).rejects.toThrow("read-only store")
  expect(await store.list()).toEqual([bot])

  const restarted = await withRoutines(ctx as unknown as Plugin.Context, botHandlers(store))
  await restarted.deleteBot(bot)
  expect(await store.list()).toEqual([])
})

test("two sessions can save bots with the same name and delete only the selected bot", async () => {
  const dir = await directory()
  const first = localBotStore(dir)
  const second = localBotStore(dir)
  expect(await first.list()).toEqual([])
  const [a, b] = await Promise.all([
    first.create({ name: "Scout", job: "Read changes" }),
    second.create({ name: "Scout", job: "Read docs" }),
  ])
  expect(a.id).not.toBe(b.id)
  expect(await localBotStore(dir).list()).toEqual(expect.arrayContaining([a, b]))
  await second.delete(a.id)
  expect(await first.list()).toEqual([b])
})

test("bad data never hides valid bots or supplies a path to delete", async () => {
  const dir = await directory()
  const store = localBotStore(dir)
  await expect(store.create({ name: "Scout", job: " " })).rejects.toThrow()
  await expect(store.create({ name: "\u001b", job: "Read docs" })).rejects.toThrow()
  const bot = await store.create({ name: "Scout", job: "Read docs" })
  await expect(store.delete(`./${bot.id}`)).rejects.toThrow()
  await writeFile(join(dir, `${randomUUID()}.json`), JSON.stringify(bot))
  await writeFile(join(dir, `${randomUUID()}.json`), "{")
  expect(await store.list()).toEqual([bot])
})
