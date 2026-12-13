import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { ReportCard } from "../chat.ts"
import { PALETTE } from "../palette.ts"
import { MAX_NAME } from "../presence.ts"
import { parseReport, type Report } from "./reports.ts"
import type { BotGrant, BotPrompt } from "./rpc.ts"
import type { botHandlers } from "./server.ts"

export type PostCard = (room: string, card: Omit<ReportCard, "id" | "at">) => Promise<unknown>

export async function withReports(
  ctx: Plugin.Context,
  handlers: ReturnType<typeof botHandlers>,
  post: PostCard,
  canPrompt: (grant: BotGrant) => boolean,
) {
  const prompts = new Map<string, { sessionID: string; room: string }>()
  const queue = new Map<string, Promise<void>>()

  async function owner(sessionID: string) {
    const session = await ctx.session.get({ sessionID })
    const bot = (await handlers.listBots({})).bots.find((b) => b.id === session.metadata?.botID)
    if (
      session.location.directory !== ctx.location.directory ||
      !bot ||
      sessionID !== `ses_bot_${bot.id}` ||
      session.agent !== `together-${bot.id}`
    )
      throw new Error("Reports belong to the active bot chat.")
    return bot
  }

  async function promptBot(input: unknown) {
    const request = input as BotPrompt
    const { sessionID, room, text } = request
    if (!canPrompt(request)) throw new Error("Join this room before messaging the bot.")

    // OpenCode can combine queued prompts into one reply. Admit one room prompt per bot turn.
    const previous = queue.get(sessionID)
    const { promise, resolve } = Promise.withResolvers<void>()
    queue.set(sessionID, promise)
    const id = `msg_${randomUUID()}`
    function release() {
      prompts.delete(id)
      resolve()
      if (queue.get(sessionID) === promise) queue.delete(sessionID)
    }
    try {
      await previous
      await owner(sessionID)
      await ctx.session.get({ sessionID: room })
      await ctx.session.wait({ sessionID })
      prompts.set(id, { sessionID, room })
      await ctx.session.prompt({ sessionID, id, text, delivery: "queue" })
      void ctx.session.wait({ sessionID }).then(release, release)
      return {}
    } catch (error) {
      release()
      throw error
    }
  }

  async function destination(sessionID: string, messageID?: string) {
    const messages = await ctx.session.context({ sessionID })
    const end = messageID ? messages.findIndex((m) => m.id === messageID) : messages.length
    if (end < 0) return
    const index = messages.findLastIndex((m, i) => i < end && m.type === "user")
    if (index < 0 || messages[index - 1]?.type === "user") return
    const route = prompts.get(messages[index].id)
    return route?.sessionID === sessionID ? route.room : undefined
  }

  await ctx.session.hook("context", async (request) => {
    if (!request.tools.report_post) return
    const room = await destination(request.sessionID)
    if (!room) {
      delete request.tools.report_post
      return
    }
    request.system.push({
      type: "text",
      text: `For this prompt, report_post publishes to room ${JSON.stringify(room)}.`,
    })
  })
  const text = { type: "string", minLength: 1 }
  await ctx.tool.transform((tools) => {
    tools.add({
      name: "report_post",
      description: "Save a report and share its title and first line in the room that sent this prompt.",
      input: {
        type: "object",
        properties: {
          title: { ...text, description: "One line, up to 160 characters" },
          body: { ...text, description: "First line up to 1,800 characters" },
        },
        required: ["title", "body"],
        additionalProperties: false,
      },
      async execute(input, { sessionID, agent, messageID }) {
        const report = parseReport(input as Report)
        if (!report)
          throw new Error(
            "Enter a one-line title (up to 160 characters) and a body with a first line up to 1,800 characters. Avoid control characters.",
          )
        const bot = await owner(sessionID)
        if (agent !== `together-${bot.id}`) throw new Error("Reports belong to the active bot chat.")
        const room = await destination(sessionID, messageID)
        if (!room) throw new Error("Ask the bot to post a report from a room.")
        const name = [...bot.name]
        if (name.length > MAX_NAME) throw new Error(`Reports need a bot name of up to ${MAX_NAME} characters.`)
        await post(room, {
          from: { ...PALETTE[0], memberID: sessionID, name: bot.name, initial: name[0], icon: "🤖" },
          reportTitle: report.title,
          text: report.body.split("\n", 1)[0],
        })
        return { content: "Report posted." }
      },
    })
  })
  return { ...handlers, promptBot }
}
