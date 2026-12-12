import { expect, test } from "bun:test"
import type { OpenCodeClient, PermissionRule } from "@opencode/client"
import { openBotChat } from "../src/bots/chat.ts"

const bot = { id: "one", name: "Scout", job: "Check links" }
const deny = { action: "*", resource: "*", effect: "deny" } as const
const allow = (action: string) => ({ action, resource: "*", effect: "allow" }) as const
const grants = [
  deny,
  allow("memory_read"),
  allow("memory_write"),
  allow("memory_search"),
  allow("routine_create"),
  allow("routine_list"),
  allow("routine_pause"),
  allow("routine_delete"),
  allow("skill_write"),
  allow("report_post"),
]

function chatClient(saved: PermissionRule[], proposed: PermissionRule[] = grants) {
  const chat = { id: "shared", agent: "scout", metadata: { botID: bot.id }, permissions: proposed }
  const updates: unknown[] = []
  const client = {
    rpc: () => ({ listBots: async () => ({ bots: [bot], chat }) }),
    session: {
      create: async () => ({ ...chat, permissions: saved, time: { archived: 1 } }),
      update: async (input: unknown) => updates.push(input),
    },
    agent: { list: async () => ({ data: [{ id: chat.agent, system: bot.job }] }) },
  } as unknown as OpenCodeClient
  return { client, updates }
}

test("Chat upgrades deny-only and seven-tool sessions to include skill_write", async () => {
  for (const saved of [[deny], grants.slice(0, -2)]) {
    const { client, updates } = chatClient(saved)
    const session = await openBotChat(client, bot)
    expect(updates).toEqual([{ sessionID: "shared", permissions: grants }])
    expect(session.permissions).toEqual(grants)
  }
})

test("Chat opens on a seven-tool server without granting skill_write", async () => {
  const previous = grants.slice(0, -2)
  const { client, updates } = chatClient(previous, previous)
  expect((await openBotChat(client, bot)).id).toBe("shared")
  expect(updates).toEqual([])
  const legacy = chatClient([deny], previous)
  expect((await openBotChat(legacy.client, bot)).permissions).toEqual(previous)
  expect(legacy.updates).toEqual([{ sessionID: "shared", permissions: previous }])
})

test("Chat upgrades bots with only one of the skills and reports tools", async () => {
  for (const missing of ["skill_write", "report_post"]) {
    const { client, updates } = chatClient(grants.filter((rule) => rule.action !== missing))
    const session = await openBotChat(client, bot)
    expect(updates).toEqual([{ sessionID: "shared", permissions: grants }])
    expect(session.permissions).toEqual(grants)
  }
})

test("Chat rejects any extra tool in the proposed or saved session", async () => {
  for (const name of ["shell", "read", "edit", "write", "memory_*", "routine_run", "unknown"]) {
    const extra = [...grants, allow(name)]
    for (const { client } of [
      chatClient(extra),
      chatClient(grants, extra),
      chatClient([...grants.slice(0, -1), allow(name)]),
      chatClient([...grants.slice(0, -2), allow(name)]),
      chatClient(grants, [...grants.slice(0, -2), allow(name)]),
    ]) {
      await expect(openBotChat(client, bot)).rejects.toThrow("permissions")
    }
  }
})

if (Bun.which("opencode")) {
  test("Bot chat uses a project-only provider with only bot tools and survives a restart", async () => {
    await import("../scripts/bot-chat.ts")
  }, 30000)
}
