import { expect, setSystemTime, test } from "bun:test"
import { parseSchedule, routines } from "../src/bots/routines.ts"
import { automations } from "../src/bots/routines-automation.ts"
import { botChatServer } from "./bot-chat-server.ts"
import { host } from "./routines-host.ts"

const input = { name: "Trains", schedule: "every 15 minutes", prompt: "Check train times." }

if (Bun.which("opencode")) {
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
