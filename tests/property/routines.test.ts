import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { parseSchedule, routines } from "../../src/bots/routines.ts"
import { host } from "../../test/routines-host.ts"

const input = { name: "Train", prompt: "Check timetable", schedule: "every 1 hour" }

test("whole intervals keep their units and reject extra text", () =>
  hegel.test((tc) => {
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 10000 }), "count")
    const unit = tc.draw(gs.sampledFrom(["minute", "hour", "day"]), "unit")
    const schedule = `every ${n} ${unit}${n === 1 ? "" : "s"}`
    expect(parseSchedule(schedule)).toBe(n * (unit === "day" ? 1440 : unit === "hour" ? 60 : 1))
    expect(() => parseSchedule(`${schedule} ${tc.draw(gs.text({ maxSize: 8 }), "extra")}`)).toThrow()
  }))

test("only the matching name, session and prompt target are visible or mutable", () =>
  new hegel.Hegel(async (tc) => {
    const id = tc.draw(gs.text({ categories: ["Ll"], minSize: 1, maxSize: 5 }), "bot")
    const other = `${id}a`
    const ctx = host()
    const bot = routines(ctx, id)
    const own = await bot.create(input)
    const foreign = await routines(ctx, other).create(input)
    const row = ctx.rows[1]
    const mismatch = tc.draw(gs.sampledFrom(["name", "session", "target", "all"]), "mismatch")
    if (mismatch !== "all") {
      if (mismatch !== "name") row.name = ctx.rows[0].name
      if (mismatch !== "session") row.sessionID = ctx.rows[0].sessionID
      if (mismatch !== "target") row.action = ctx.rows[0].action
    }
    expect(await bot.list()).toEqual([own])
    await expect(bot.pause(foreign.id)).rejects.toThrow("Routine not found")
    await expect(bot.delete(foreign.id)).rejects.toThrow("Routine not found")
    expect(ctx.deleted).toEqual([])
    expect(ctx.rows).toHaveLength(2)
  }).run())

test("a bot schedules at most 96 runs per day with at least 15 minutes between repeats", () =>
  new hegel.Hegel(async (tc) => {
    const intervals = tc.draw(
      gs.arrays(gs.integers({ minValue: 1, maxValue: 90 }), { minSize: 1, maxSize: 10 }),
      "minutes",
    )
    const ctx = host()
    const bot = routines(ctx, "scout")
    let remaining = 96
    let accepted = 0
    for (const interval of intervals) {
      const runs = Math.ceil(1440 / interval)
      const creation = bot.create({ ...input, schedule: `every ${interval} minutes` })
      if (interval < 15) await expect(creation).rejects.toThrow("15 minutes")
      else if (runs > remaining) await expect(creation).rejects.toThrow("96 runs")
      else {
        await creation
        remaining -= runs
        accepted++
      }
      expect(ctx.rows.length).toBe(accepted)
    }
  }).run())

test("the next run follows the server clock, and a paused routine has no next run", () =>
  new hegel.Hegel(async (tc) => {
    const next = tc.draw(gs.integers({ minValue: 1, maxValue: 86400000 }), "delay")
    const ctx = host()
    const bot = routines(ctx, "scout")
    const { id } = await bot.create(input)
    const due = Date.now() + next
    ctx.rows[0].nextDueAt = due
    expect((await bot.list())[0].nextDueAt).toBe(due)
    await bot.pause(id)
    expect((await bot.list())[0].nextDueAt).toBeUndefined()
  }).run())
