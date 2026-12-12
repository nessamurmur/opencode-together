import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { openBotChat } from "../src/bots/chat.ts"

test("Chat refuses a saved session that grants a native tool", async () => {
  const bot = { id: "one", name: "Scout", job: "Check links" }
  const input = { agent: "scout", location: { directory: "scout" }, metadata: { botID: bot.id } }
  const deny = { action: "*", resource: "*", effect: "deny" }
  for (const action of ["shell", "read", "edit", "write"]) {
    const permissions = [deny, { action, resource: "*", effect: "allow" }]
    const client = {
      rpc: () => ({ listBots: async () => ({ bots: [bot], chat: input }) }),
      session: { create: async () => ({ ...input, permissions, time: { archived: 1 } }) },
    } as unknown as OpenCodeClient
    await expect(openBotChat(client, bot)).rejects.toThrow("permissions")
  }
})

if (Bun.which("opencode")) {
  test("OpenCode sends no tools to the bot model and restores the chat after restart", async () => {
    await import("../scripts/bot-chat.ts")
  }, 30000)
}
