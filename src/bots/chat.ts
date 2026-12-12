import type { LocationRef, OpenCodeClient, SessionMessageInfo } from "@opencode/client"
import { retryUnavailable } from "../client.ts"
import { Together } from "../rpc.ts"
import type { BotList, BotListRequest } from "./rpc.ts"
import type { Bot } from "./store.ts"

export async function openBotChat(client: OpenCodeClient, bot: Bot, location?: LocationRef) {
  const rpc = client.rpc(Together)
  const request: BotListRequest = { chatFor: bot.id }
  const { chat } = (await retryUnavailable(() => rpc.listBots(request, { location }))) as BotList
  if (!chat) throw new Error("This server does not support bot chat.")
  // OpenCode returns the existing session when two members create the same ID.
  const session = await client.session.create(chat)
  const rules = session.permissions
  if (
    session.metadata?.botID !== bot.id ||
    session.agent !== chat.agent ||
    session.location.directory !== chat.location?.directory ||
    rules?.length !== 1 ||
    rules[0].action !== "*" ||
    rules[0].resource !== "*" ||
    rules[0].effect !== "deny"
  )
    throw new Error("This session no longer matches the bot or its permissions.")
  if (!session.time.archived) await client.session.update({ sessionID: session.id, archived: true })
  return session.id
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
