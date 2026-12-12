import type { Plugin } from "@opencode/plugin"
import { type AutomationHost, automations } from "./routines-automation.ts"

export type NewRoutine = { name: string; schedule: string; prompt: string }
type Routine = NewRoutine & { id: string; status: "active" | "paused" | "done"; nextDueAt?: number }
type State = { paused: Routine[]; day: number; reserved: Record<string, number> }
type Host = AutomationHost & {
  location: { directory: string }
  storage: Pick<Plugin.Context["storage"], "get" | "set" | "remove">
}

const minutes = { minute: 1, hour: 60, day: 1440 }
const dayMs = minutes.day * 60_000
const dailyCap = 96

export function parseSchedule(schedule: string) {
  const match = /^every ([1-9]\d*) (minute|hour|day)s?$/.exec(schedule)
  const interval = match && Number(match[1]) * minutes[match[2] as keyof typeof minutes]
  if (!interval || Number.isNaN(new Date(Date.now() + interval * 60_000).getTime()))
    throw new Error("Use a whole number of minutes, hours or days, like every 30 minutes.")
  return interval
}

const runs = (interval: number) => Math.ceil(minutes.day / interval)

const key = Symbol.for("opencode-together/routines@1")
const shared = globalThis as typeof globalThis & { [key]?: Map<string, Promise<void>> }
shared[key] ??= new Map()
const queue = shared[key]

export async function serializeBotWrites<T>(botID: string, run: () => Promise<T>) {
  const previous = queue.get(botID)
  const { promise, resolve } = Promise.withResolvers<void>()
  queue.set(botID, promise)
  try {
    await previous
    return await run()
  } finally {
    resolve()
    if (queue.get(botID) === promise) queue.delete(botID)
  }
}

export function routines(ctx: Host, botID: string, requireBot?: () => Promise<void>) {
  const api = automations(ctx, botID)
  const path = `routines/${botID}`
  const historyKey = `routines-empty/${botID}`

  async function history() {
    // Bots are shared across projects. A removed chat can leave schedules in another directory.
    const saved = (await ctx.storage.get(historyKey)) as true | string[] | undefined
    const directories = new Set(Array.isArray(saved) ? saved : [])
    directories.add(ctx.location.directory)
    return { neverScheduled: saved === true, directories }
  }

  async function read() {
    await requireBot?.()
    const scheduled = await api.list()
    const saved = (await ctx.storage.get(path)) as State | undefined
    const day = Math.floor(Date.now() / dayMs)
    const reserved = saved?.day === day ? { ...saved.reserved } : {}
    const live = new Set(scheduled.map((item) => item.id))
    for (const id of live) delete reserved[id]
    const paused = saved?.paused.filter((p) => !live.has(p.id)) ?? []
    return { scheduled, state: { day, reserved, paused } }
  }

  async function create(input: NewRoutine) {
    if (!input.name.trim() || !input.prompt.trim()) throw new Error("Enter a routine name and prompt.")
    const interval = parseSchedule(input.schedule)
    if (interval < 15) throw new Error("Routines must run at least 15 minutes apart.")
    const { scheduled, state } = await read()
    let used = Object.values(state.reserved).reduce((sum, count) => sum + count, 0)
    for (const item of scheduled) {
      if (item.status === "active") used += runs(parseSchedule(item.schedule))
    }
    if (used + runs(interval) > dailyCap) throw new Error(`This bot can schedule at most ${dailyCap} runs per day.`)
    const { directories } = await history()
    await ctx.storage.set(historyKey, [...directories])
    return api.create(input)
  }

  async function stop(id: string, pause: boolean) {
    const { scheduled, state } = await read()
    const item = scheduled.find((entry) => entry.id === id)
    const current = item ?? state.paused.find((entry) => entry.id === id)
    if (!current) throw new Error("Routine not found.")
    const { name, schedule, prompt } = current
    const paused = { id, name, schedule, prompt, status: "paused" } as const
    state.paused = state.paused.filter((entry) => entry.id !== id)
    if (pause) state.paused.push(paused)
    if (item && ((item.lastRunAt ?? -1) >= state.day * dayMs || (item.nextDueAt ?? Infinity) <= Date.now()))
      state.reserved[id] = runs(parseSchedule(schedule))
    // The plugin API has no pause. Save the definition before unscheduling it.
    await ctx.storage.set(path, state)
    if (item) await api.delete(item.id)
    return paused
  }

  return {
    initialize: () => ctx.storage.set(historyKey, true),
    forget: () => ctx.storage.remove(historyKey),
    async cancelAll() {
      const { neverScheduled, directories } = await history()
      const scheduled = await api.list(directories).catch((error) => {
        if (error?._tag === "Automation.DisabledError" && neverScheduled) return []
        throw error
      })
      for (const item of scheduled) await api.delete(item.id)
    },
    create: (input: NewRoutine) => serializeBotWrites(botID, () => create(input)),
    async list(): Promise<Routine[]> {
      const { scheduled, state } = await read()
      return [...scheduled, ...state.paused]
    },
    pause: (id: string) => serializeBotWrites(botID, () => stop(id, true)),
    delete: (id: string) =>
      serializeBotWrites(botID, async () => {
        await stop(id, false)
      }),
  }
}
