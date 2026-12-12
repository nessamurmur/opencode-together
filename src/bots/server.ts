import { sshBotStore } from "./ssh-store.ts"
import { type Bot, type BotStore, localBotStore } from "./store.ts"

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
    listBots: async () => ({ bots: await store().list() }),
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
