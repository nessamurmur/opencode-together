import { type Bot, type BotStore, localBotStore } from "./store.ts"

export function botHandlers(store: BotStore = localBotStore()) {
  return {
    listBots: async () => ({ bots: await store.list() }),
    createBot: async (input: unknown) => {
      const { name, job } = input as Pick<Bot, "name" | "job">
      return store.create({ name, job })
    },
    deleteBot: async (input: unknown) => {
      await store.delete((input as { id: string }).id)
      return {}
    },
  }
}
