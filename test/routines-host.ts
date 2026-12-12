import type { AutomationInfo, ExperimentalAutomationCreateInput } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"

export function host() {
  const rows: AutomationInfo[] = []
  const deleted: string[] = []
  const saved = new Map<string, Awaited<ReturnType<Plugin.Context["storage"]["get"]>>>()
  const automation = {
    async create({ sessionID, name, trigger, action }: ExperimentalAutomationCreateInput) {
      if (!sessionID || trigger.type !== "every" || action.type !== "prompt" || !action.to) throw new Error()
      const time = Date.now()
      const row: AutomationInfo = {
        id: crypto.randomUUID(),
        name,
        sessionID,
        trigger,
        action: { ...action, to: action.to },
        status: "active",
        projectID: "project",
        directory: "project",
        tz: "UTC",
        runCount: 0,
        nextDueAt: time + 900_000,
        time: { created: time, updated: time },
      }
      rows.push(row)
      return row
    },
    list: async () => [...rows],
    async delete({ automationID }: { automationID: string }) {
      deleted.push(automationID)
      const index = rows.findIndex((row) => row.id === automationID)
      if (index < 0) throw new Error("Unexpected delete")
      rows.splice(index, 1)
    },
  }
  const storage: Pick<Plugin.Context["storage"], "get" | "set" | "remove"> = {
    get: async (key) => saved.get(key),
    async remove(key) {
      saved.delete(key)
    },
    async set(key, value) {
      saved.set(key, structuredClone(value))
    },
  }
  return { experimental: { automation }, location: { directory: "project" }, storage, rows, deleted }
}
