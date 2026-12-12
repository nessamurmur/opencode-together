import type { Plugin } from "@opencode/plugin"
import type { ReportCard } from "../chat.ts"
import { PALETTE } from "../palette.ts"
import { parseReport, type Report } from "./reports.ts"
import type { botHandlers } from "./server.ts"

export type PostCard = (room: string, card: Omit<ReportCard, "id" | "at">) => Promise<unknown>

function destination(room: unknown) {
  return typeof room === "string" && room.startsWith("ses") && room.length <= 128 ? room : undefined
}

export async function withReports(ctx: Plugin.Context, handlers: ReturnType<typeof botHandlers>, post: PostCard) {
  await ctx.session.hook("context", (request) => {
    if (!request.tools.report_post) return
    const room = destination(request.messages.findLast((m) => m.role === "user")?.metadata?.togetherRoom)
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
        properties: { title: { ...text, description: "One line" }, body: text },
        required: ["title", "body"],
        additionalProperties: false,
      },
      async execute(input, { sessionID, agent, messageID }) {
        const report = parseReport(input as Report)
        if (!report) throw new Error("Enter a one-line title and a report body.")
        const session = await ctx.session.get({ sessionID })
        const bot = (await handlers.listBots({})).bots.find((b) => b.id === session.metadata?.botID)
        if (!bot || sessionID !== `ses_bot_${bot.id}` || agent !== `together-${bot.id}` || session.agent !== agent)
          throw new Error("Reports belong to the active bot chat.")
        // A later prompt for this bot can come from another room. Stop at this tool call.
        const messages = await ctx.session.context({ sessionID })
        const index = messages.findIndex((m) => m.id === messageID)
        const room = destination(messages.slice(0, index).findLast((m) => m.type === "user")?.metadata?.togetherRoom)
        if (index < 0 || !room) throw new Error("Ask the bot to post a report from a room.")
        await ctx.session.get({ sessionID: room })
        await post(room, {
          from: { ...PALETTE[0], memberID: sessionID, name: bot.name, initial: [...bot.name][0], icon: "🤖" },
          reportTitle: report.title,
          text: report.body.split("\n", 1)[0],
        })
        return { content: "Report posted." }
      },
    })
  })
  return handlers
}
