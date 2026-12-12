import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { withMemory } from "./memory-tools.ts"
import { type PostCard, withReports } from "./reports-tool.ts"
import { withRoutines } from "./routines-tools.ts"
import type { BotGrant, BotList, BotListRequest } from "./rpc.ts"
import { withSkills } from "./skills-tools.ts"
import { sshBotStore } from "./ssh-store.ts"
import { type Bot, type BotStore, localBotStore } from "./store.ts"

const agentName = (id: string) => `together-${id}`
function agentFile(id: string) {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  const agents = join(config, "opencode", "agents")
  return join(agents, `${agentName(id)}.md`)
}

async function chatSession(bot: Bot) {
  const file = agentFile(bot.id)
  const content = `---
mode: primary
hidden: true
permission:
  "*": deny
---
${bot.job}
`
  if ((await readFile(file, "utf8").catch(() => undefined)) !== content) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${randomUUID()}`
    await writeFile(temp, content, { flag: "wx", mode: 0o600 })
    await rename(temp, file)
  }
  return {
    id: `ses_bot_${bot.id}`,
    title: bot.name,
    agent: agentName(bot.id),
    metadata: { botID: bot.id },
    permissions: [{ action: "*", resource: "*", effect: "deny" }] as const,
  }
}

export function botHandlers(source: BotStore | string = localBotStore()) {
  function store(): BotStore {
    if (typeof source !== "string") return source
    try {
      return sshBotStore(JSON.parse(source))
    } catch {
      throw new Error("Invalid OPENCODE_TOGETHER_BOT_HOST setting.")
    }
  }

  return {
    promptBot: async (_input: unknown): Promise<object> => {
      throw new Error("No room")
    },
    listBots: async (input: unknown): Promise<BotList> => {
      const { chatFor } = input as BotListRequest
      const bots = await store().list()
      if (chatFor === undefined) return { bots }
      const bot = bots.find((entry) => entry.id === chatFor)
      if (!bot) return { bots }
      return { bots, chat: await chatSession(bot) }
    },
    createBot: async (input: unknown) => {
      const { name, job } = input as Pick<Bot, "name" | "job">
      return store().create({ name, job })
    },
    deleteBot: async (
      input: unknown,
      context?: { signal?: AbortSignal; cancelRoutines?: (id: string) => Promise<void> },
    ) => {
      const { id } = input as Pick<Bot, "id">
      const bots = store()
      const ownsBot = (await bots.list()).some((bot) => bot.id === id)
      if (ownsBot) await context?.cancelRoutines?.(id)
      await bots.delete(id)
      if (ownsBot) await rm(agentFile(id), { force: true })
      return {}
    },
  }
}

export async function setupBots(
  ctx: Plugin.Context,
  post?: PostCard,
  canPrompt: (grant: BotGrant) => boolean = () => false,
) {
  const handlers = await withMemory(ctx, botHandlers(process.env.OPENCODE_TOGETHER_BOT_HOST))
  await (await import("./hands.ts")).registerHands(ctx, handlers)
  const skills = await withSkills(ctx, handlers)
  const reports = post ? await withReports(ctx, skills, post, canPrompt) : skills
  return withRoutines(ctx, reports)
}
