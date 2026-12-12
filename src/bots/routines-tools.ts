import type { Plugin, Rpc } from "@opencode/plugin"
import { type NewRoutine, routines, serializeBotWrites } from "./routines.ts"
import type { botMethods } from "./rpc.ts"
import type { botHandlers } from "./server.ts"

const text = { type: "string", minLength: 1 }
const byID = { type: "object", properties: { id: text }, required: ["id"], additionalProperties: false }

export async function withRoutines(ctx: Plugin.Context, handlers: ReturnType<typeof botHandlers>) {
  async function current({ sessionID, agent }: { sessionID: string; agent: string }) {
    const session = await ctx.session.get({ sessionID })
    const id = session.metadata?.botID
    if (
      typeof id !== "string" ||
      sessionID !== `ses_bot_${id}` ||
      agent !== `together-${id}` ||
      session.agent !== agent
    )
      throw new Error("Routines belong to the active bot chat.")
    return routines(ctx, id, async () => {
      if (!(await handlers.listBots({})).bots.some((bot) => bot.id === id))
        throw new Error("Routines belong to the active bot chat.")
    })
  }

  await ctx.tool.transform((tools) => {
    tools.add({
      name: "routine_create",
      description:
        "Schedule a prompt in this bot chat every N minutes, hours, or days. Minimum 15 minutes, up to 96 runs per day across all routines.",
      input: {
        type: "object",
        properties: { name: text, schedule: { ...text, description: "For example, every 2 hours" }, prompt: text },
        required: ["name", "schedule", "prompt"],
        additionalProperties: false,
      },
      async execute(input, caller) {
        const bot = await current(caller)
        return { content: JSON.stringify(await bot.create(input as NewRoutine)) }
      },
    })
    tools.add({
      name: "routine_list",
      description: "List this bot's routines, their IDs, and next run times in Unix milliseconds.",
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute(_, caller) {
        const bot = await current(caller)
        return { content: JSON.stringify(await bot.list()) }
      },
    })
    tools.add({
      name: "routine_pause",
      description: "Pause a routine by ID. Keep its prompt and schedule in the list.",
      input: byID,
      async execute(input, caller) {
        const bot = await current(caller)
        return { content: JSON.stringify(await bot.pause((input as { id: string }).id)) }
      },
    })
    tools.add({
      name: "routine_delete",
      description: "Delete a routine by ID.",
      input: byID,
      async execute(input, caller) {
        const bot = await current(caller)
        await bot.delete((input as { id: string }).id)
        return { content: "Deleted." }
      },
    })
  })
  return {
    ...handlers,
    async createBot(input: unknown) {
      const bot = await handlers.createBot(input)
      await routines(ctx, bot.id).initialize()
      return bot
    },
    deleteBot(input: unknown, context?: { error: Rpc.ErrorFactory<typeof botMethods.deleteBot> }) {
      const { id } = input as { id: string }
      return serializeBotWrites(id, async () => {
        const bot = routines(ctx, id)
        const result = await handlers.deleteBot(input, { cancelRoutines: bot.cancelAll })
        await bot.forget()
        return result
      }).catch((error) => {
        if (error?._tag !== "Automation.DisabledError" || !context) throw error
        return context.error(
          "automations_disabled",
          "Enable automations or remove this bot's routines before deleting it.",
          {},
        )
      })
    },
  }
}
