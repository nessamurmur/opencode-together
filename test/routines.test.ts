import { expect, setSystemTime, test } from "bun:test"
import { join } from "node:path"
import { openBotChat } from "../src/bots/chat.ts"
import { parseSchedule, routines } from "../src/bots/routines.ts"
import { automations } from "../src/bots/routines-automation.ts"
import type { BotList } from "../src/bots/rpc.ts"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"
import { botChatServer } from "./bot-chat-server.ts"
import { timetable } from "./bot-routines-model.ts"
import { host } from "./routines-host.ts"

const input = { name: "Trains", schedule: "every 15 minutes", prompt: "Check train times." }

if (Bun.which("opencode")) {
  test("deleteBot keeps a bot with a hidden routine after chat removal until automations return", async () => {
    await using server = botChatServer(0, timetable)
    const { client, project } = await server.start()
    const location = { directory: project }
    const rpc = client.rpc(Together)
    const bot = (await retryUnavailable(() =>
      rpc.createBot({ name: "Scout", job: "Check trains" }, { location }),
    )) as Bot
    const { id: sessionID } = await openBotChat(client, bot, location)
    await client.session.prompt({ sessionID, text: JSON.stringify({ name: "routine_create", args: input }) })
    await client.experimental.session.wait({ sessionID })
    await client.session.remove({ sessionID })
    const [routine] = await client.experimental.automation.list()
    expect(routine.sessionID).toBe(sessionID)

    const config = Bun.file(join(project, "opencode.json"))
    const defaults = await config.json()
    await Bun.write(config, JSON.stringify({ ...defaults, automations: false }))
    const disabled = (await server.start()).client.rpc(Together)
    for (const directory of [project, server.home]) {
      await expect(
        retryUnavailable(() => disabled.deleteBot({ id: bot.id }, { location: { directory } })),
      ).rejects.toMatchObject({ type: "automations_disabled", message: expect.stringContaining("Enable automations") })
    }
    expect(((await disabled.listBots({}, { location })) as BotList).bots).toEqual([bot])

    await Bun.write(config, JSON.stringify(defaults))
    const enabled = (await server.start()).client
    expect((await enabled.experimental.automation.list()).map((row) => row.id)).toEqual([routine.id])
    await retryUnavailable(() => enabled.rpc(Together).deleteBot({ id: bot.id }, { location }))
    expect(await enabled.experimental.automation.list()).toEqual([])
    expect(((await enabled.rpc(Together).listBots({}, { location })) as BotList).bots).toEqual([])
  }, 30000)

  test("deleteBot removes a bot that never scheduled a routine with automations off", async () => {
    await using server = botChatServer()
    const { client, project } = await server.start()
    const config = Bun.file(join(project, "opencode.json"))
    await Bun.write(config, JSON.stringify({ ...(await config.json()), automations: false }))
    const location = { directory: project }
    const rpc = client.rpc(Together)
    const bot = (await retryUnavailable(() =>
      rpc.createBot({ name: "Scout", job: "Check trains" }, { location }),
    )) as Bot
    await openBotChat(client, bot, location)
    await rpc.deleteBot({ id: bot.id }, { location })
    const other = (await rpc.createBot({ name: "Scout", job: "Check buses" }, { location })) as Bot
    const chat = await openBotChat(client, other, location)
    await client.session.remove({ sessionID: chat.id })
    await rpc.deleteBot({ id: other.id }, { location })
    expect(((await rpc.listBots({}, { location })) as BotList).bots).toEqual([])
  }, 15000)

  test("deleteBot cancels a routine after its chat was removed", async () => {
    await using server = botChatServer()
    const { client, project } = await server.start()
    const location = { directory: project }
    const rpc = client.rpc(Together)
    const bot = (await retryUnavailable(() =>
      rpc.createBot({ name: "Scout", job: "Check trains" }, { location }),
    )) as Bot
    const chat = await openBotChat(client, bot, location)
    await automations(client, bot.id).create(input)
    await client.session.create({ id: "ses_bot_other", location })
    const other = await automations(client, "other").create(input)
    await client.session.remove({ sessionID: chat.id })
    expect(await client.experimental.automation.list()).toHaveLength(2)
    await rpc.deleteBot({ id: bot.id }, { location })
    expect((await client.experimental.automation.list()).map((item) => item.id)).toEqual([other.id])
  }, 15000)

  test("the automation adapter targets the existing session and returns OpenCode's next run", async () => {
    await using server = botChatServer()
    const { client, project } = await server.start()
    const sessionID = "ses_bot_scout"
    await client.session.create({ id: sessionID, location: { directory: project } })
    const api = automations(client, "scout")
    for (const [schedule, ms] of [
      ["every 15 minutes", 900_000],
      ["every 2 hours", 7_200_000],
      ["every 1 day", 86_400_000],
    ] as const) {
      const created = await api.create({ ...input, schedule })
      const row = await client.experimental.automation.get({ automationID: created.id })
      expect(row.name).toBe("together:scout:Trains")
      expect(row.sessionID).toBe(sessionID)
      expect(row.action).toEqual({ type: "prompt", prompt: input.prompt, to: { session: sessionID } })
      expect(row.nextDueAt).toBe(row.time.created + ms)
      expect(created.nextDueAt).toBe(row.nextDueAt)
      expect(await api.list()).toEqual([created])
      await api.delete(created.id)
      expect(await api.list()).toEqual([])
    }
  }, 15000)
}

test("malformed and overflowing intervals never reach the scheduler", () => {
  for (const schedule of [
    "daily",
    "every -1 day",
    "every 0 hours",
    "every 1.5 hours",
    "every 99999999 days",
    "every 15 minutes later",
  ])
    expect(() => parseSchedule(schedule)).toThrow()
})

test("two simultaneous creates share the daily budget only within a bot", async () => {
  const ctx = host()
  const create = (id: string) => routines(ctx, id).create(input)
  const results = await Promise.allSettled([create("one"), create("two"), create("one")])
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"])
  expect(ctx.rows).toHaveLength(2)
})

test("a fired routine keeps its daily reservation after pause, delete and reload", async () => {
  const ctx = host()
  const bot = routines(ctx, "one")
  const { id } = await bot.create(input)
  ctx.rows[0].lastRunAt = Date.now()
  await bot.pause(id)
  expect(await routines(ctx, "one").list()).toEqual([{ ...input, id, status: "paused" }])
  await bot.delete(id)
  expect(await bot.list()).toEqual([])
  await expect(routines(ctx, "one").create(input)).rejects.toThrow("96 runs")
  expect(ctx.deleted).toEqual([id])
})

test("the daily reservation expires at UTC midnight", async () => {
  const ctx = host()
  const bot = routines(ctx, "one")
  try {
    setSystemTime(new Date("2026-12-01T23:59:00Z"))
    const { id } = await bot.create(input)
    ctx.rows[0].lastRunAt = Date.now()
    await bot.delete(id)
    await expect(bot.create(input)).rejects.toThrow("96 runs")
    setSystemTime(new Date("2026-12-02T00:00:00Z"))
    expect((await bot.create(input)).status).toBe("active")
  } finally {
    setSystemTime()
  }
})

test("a failed pause keeps a single active routine and can be retried", async () => {
  const ctx = host()
  const bot = routines(ctx, "one")
  const created = await bot.create(input)
  const remove = ctx.experimental.automation.delete
  ctx.experimental.automation.delete = async () => {
    throw new Error("offline")
  }
  await expect(bot.pause(created.id)).rejects.toThrow("offline")
  expect(await bot.list()).toEqual([created])
  ctx.experimental.automation.delete = remove
  await bot.pause(created.id)
  expect(await bot.list()).toHaveLength(1)
  await bot.create(input)
})
