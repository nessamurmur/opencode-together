import type {
  LocationRef,
  OpenCodeClient,
  SessionCreateInput,
  SessionMessageAssistant,
  SessionMessageInfo,
} from "@opencode/client"
import { retryUnavailable } from "../client.ts"
import type { Snapshot } from "../rpc.ts"
import { type BotGrant, type BotList, type BotListRequest, botMethods, memoryTools } from "./rpc.ts"
import type { Bot } from "./store.ts"

const toolSets = [
  memoryTools,
  memoryTools.filter((name) => name !== "report_post"),
  memoryTools.filter((name) => name !== "skill_write"),
  memoryTools.filter((name) => name !== "skill_write" && name !== "report_post"),
]

function validPermissions(rules: SessionCreateInput["permissions"]) {
  if (!rules?.length || rules[0].action !== "*" || rules[0].resource !== "*" || rules[0].effect !== "deny") return false
  if (rules.length === 1) return true
  return toolSets.some(
    (names) =>
      rules.length === names.length + 1 &&
      names.every((name, i) => {
        const rule = rules[i + 1]
        return rule.action === name && rule.effect === "allow" && rule.resource === "*"
      }),
  )
}

export async function openBotChat(
  client: OpenCodeClient,
  bot: Bot,
  location?: LocationRef,
  rpc = client.rpc({ id: "together", methods: botMethods, events: {} }),
) {
  const request: BotListRequest = { chatFor: bot.id }
  const { bots, chat } = (await retryUnavailable(() => rpc.listBots(request, { location }))) as BotList
  if (!bots.some((b) => b.id === bot.id)) throw new Error("Bot deleted.")
  if (!chat) throw new Error("This server does not support bot chat.")
  if (!validPermissions(chat.permissions)) throw new Error("Invalid bot chat permissions.")
  // OpenCode returns the existing session when two members create the same ID.
  const session = await client.session.create({ ...chat, location })
  const rules = session.permissions
  if (session.metadata?.botID !== bot.id || session.agent !== chat.agent || !session.agent || !validPermissions(rules))
    throw new Error("This session no longer matches the bot or its permissions.")
  if (rules && chat.permissions && chat.permissions.length > rules.length) {
    await client.session.update({ sessionID: session.id, permissions: chat.permissions })
    session.permissions = [...chat.permissions]
  }
  if (!session.time.archived) await client.session.update({ sessionID: session.id, archived: true })
  for (let attempt = 0; ; attempt++) {
    const { data } = await client.agent.list({ location: session.location })
    if (data.some((a) => a.id === session.agent && a.system === bot.job.trim())) break
    if (attempt >= 20) throw new Error("OpenCode could not load the bot agent.")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return session
}

export function assistantText(message: SessionMessageAssistant) {
  const parts = message.content.map((part) => {
    if (part.type === "text") return part.text
    if (part.type === "tool") return ` [${part.name}${part.state.status === "error" ? " failed" : ""}] `
    return ""
  })
  return [parts.join("").trim(), message.error?.message].filter(Boolean).join(" ")
}

export async function messagesSince(client: OpenCodeClient, sessionID: string, newest?: string) {
  const fresh: SessionMessageInfo[] = []
  let cursor: string | undefined
  do {
    const page = await client.message.list({ sessionID, cursor })
    for (const message of page.data) {
      if (message.id === newest) return fresh.reverse()
      if (message.type !== "assistant" || message.time.completed !== undefined) fresh.push(message)
    }
    cursor = page.cursor.next ?? undefined
  } while (cursor)
  return fresh.reverse()
}

export async function promptBot(
  client: OpenCodeClient,
  session: { id: string; location: LocationRef },
  text: string,
  room: string,
  snapshot?: () => Promise<Snapshot & { botGrant?: BotGrant }>,
) {
  const grant = (await snapshot?.())?.botGrant
  if (!grant || grant.room !== room) throw new Error("Join this room before messaging the bot.")
  const rpc = client.rpc({ id: "together", methods: botMethods, events: {} })
  await rpc.promptBot({ ...grant, sessionID: session.id, text }, { location: session.location })
}
