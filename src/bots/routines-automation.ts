import type { AutomationInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"
import type { NewRoutine } from "./routines.ts"

export type AutomationHost = { experimental: Pick<Plugin.Context["experimental"], "automation"> }

export function automations(ctx: AutomationHost, botID: string) {
  const api = ctx.experimental.automation
  const sessionID = `ses_bot_${botID}`
  const prefix = `together:${botID}:`

  function owned({ id, name, sessionID: owner, action, trigger, status, nextDueAt, lastRunAt }: AutomationInfo) {
    if (
      owner !== sessionID ||
      !name.startsWith(prefix) ||
      action.type !== "prompt" ||
      action.to.session !== sessionID ||
      trigger.type !== "every"
    )
      return
    return {
      id,
      name: name.slice(prefix.length),
      schedule: `every ${trigger.every}`,
      prompt: action.prompt,
      status,
      nextDueAt,
      lastRunAt,
    }
  }

  return {
    async list(orphanDirectories?: Iterable<string>) {
      const rows = await api.list({ sessionID }).catch(async (error) => {
        if (!orphanDirectories || error?._tag !== "Session.NotFoundError") throw error
        // Only a scoped list reports disabled automations. The global list silently hides them.
        for (const directory of orphanDirectories) await api.list({ directory })
        return api.list()
      })
      return rows.map(owned).filter((item) => item !== undefined)
    },
    async create({ name, schedule, prompt }: NewRoutine) {
      const item = owned(
        await api.create({
          sessionID,
          name: prefix + name,
          trigger: { type: "every", every: schedule.slice("every ".length) },
          action: { type: "prompt", prompt, to: { session: sessionID } },
        }),
      )
      if (!item) throw new Error("OpenCode returned an unexpected automation.")
      return item
    },
    delete: (id: string) => api.delete({ automationID: id }),
  }
}
