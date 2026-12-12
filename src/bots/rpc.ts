import type { SessionCreateInput } from "@opencode/client"
import type { Bot } from "./store.ts"

export type BotListRequest = { chatFor?: string; skillsFor?: string }
export type BotList = { bots: Bot[]; chat?: SessionCreateInput; skills?: string }

const object = { type: "object" } as const
const text = { type: "string", minLength: 1 } as const

export const botMethods = {
  listBots: { input: object, output: object },
  createBot: {
    input: { ...object, properties: { name: text, job: text }, required: ["name", "job"] },
    output: object,
  },
  deleteBot: { input: { ...object, properties: { id: text }, required: ["id"] }, output: object },
} as const

export const memoryTools = [
  "memory_read",
  "memory_write",
  "memory_search",
  "routine_create",
  "routine_list",
  "routine_pause",
  "routine_delete",
  "skill_write",
] as const
