import type { SessionCreateInput } from "@opencode/client"
import type { Bot } from "./store.ts"

export type BotListRequest = { chatFor?: string; skillsFor?: string }
export type BotList = { bots: Bot[]; chat?: SessionCreateInput; skills?: string }

export function skillText(skills: string | undefined) {
  if (skills === undefined) return "This server does not support bot skills."
  return skills || "No skills yet."
}

const object = { type: "object" } as const
const text = { type: "string", minLength: 1 } as const

export type BotGrant = { room: string; memberID: string; botKey: string }
export type BotPrompt = BotGrant & { sessionID: string; text: string }

export const botMethods = {
  promptBot: {
    input: {
      ...object,
      properties: { room: text, memberID: text, botKey: text, sessionID: text, text },
      required: ["room", "memberID", "botKey", "sessionID", "text"],
    },
    output: object,
  },
  listBots: { input: object, output: object },
  createBot: {
    input: { ...object, properties: { name: text, job: text }, required: ["name", "job"] },
    output: object,
  },
  deleteBot: {
    input: { ...object, properties: { id: text }, required: ["id"] },
    output: object,
    errors: { automations_disabled: object },
  },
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
  "report_post",
] as const
