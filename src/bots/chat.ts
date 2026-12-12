import type { LocationRef, OpenCodeClient, SessionMessageInfo } from "@opencode/client"
import { retryUnavailable } from "../client.ts"
import { Together } from "../rpc.ts"
import type { BotList, BotListRequest } from "./rpc.ts"
import type { Bot } from "./store.ts"

export async function openBotChat(client: OpenCodeClient, bot: Bot, location?: LocationRef) {
  const rpc = client.rpc(Together)
  const request: BotListRequest = { chatFor: bot.id }
  const { bots, chat } = (await retryUnavailable(() => rpc.listBots(request, { location }))) as BotList
  if (!bots.some((b) => b.id === bot.id)) throw new Error("Bot deleted.")
  if (!chat) throw new Error("This server does not support bot chat.")
  // OpenCode returns the existing session when two members create the same ID.
  const session = await client.session.create({ ...chat, location })
  const rules = session.permissions
  if (
    session.metadata?.botID !== bot.id ||
    session.agent !== chat.agent ||
    !session.agent ||
    rules?.length !== 1 ||
    rules[0].action !== "*" ||
    rules[0].resource !== "*" ||
    rules[0].effect !== "deny"
  )
    throw new Error("This session no longer matches the bot or its permissions.")
  if (!session.time.archived) await client.session.update({ sessionID: session.id, archived: true })
  for (let attempt = 0; ; attempt++) {
    const { data } = await client.agent.list({ location: session.location })
    if (data.some((a) => a.id === session.agent && a.system === bot.job.trim())) break
    if (attempt >= 20) throw new Error("OpenCode could not load the bot agent.")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return session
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
