import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { BotList, BotListRequest } from "./rpc.ts"
import { sshBotStore } from "./ssh-store.ts"
import { type Bot, type BotStore, data, localBotStore } from "./store.ts"

async function chatSession(bot: Bot) {
  const directory = join(data, "opencode", "together", "chats", bot.id)
  const agents = join(directory, ".opencode", "agents")
  const agent = `together-${bot.id}`
  const file = join(agents, `${agent}.md`)
  const content = `---
mode: primary
hidden: true
permission:
  "*": deny
---
${bot.job}
`
  if ((await readFile(file, "utf8").catch(() => undefined)) !== content) {
    await mkdir(agents, { recursive: true, mode: 0o700 })
    const temp = `${file}.${randomUUID()}`
    await writeFile(temp, content, { flag: "wx", mode: 0o600 })
    await rename(temp, file)
  }
  return {
    id: `ses_bot_${bot.id}`,
    title: bot.name,
    location: { directory },
    agent,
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
    listBots: async (input: unknown): Promise<BotList> => {
      const { chatFor } = input as BotListRequest
      const bots = await store().list()
      if (chatFor === undefined) return { bots }
      const bot = bots.find((entry) => entry.id === chatFor)
      if (!bot) throw new Error("Bot not found.")
      return { bots, chat: await chatSession(bot) }
    },
    createBot: async (input: unknown) => {
      const { name, job } = input as Pick<Bot, "name" | "job">
      return store().create({ name, job })
    },
    deleteBot: async (input: unknown) => {
      await store().delete((input as { id: string }).id)
      return {}
    },
  }
}
