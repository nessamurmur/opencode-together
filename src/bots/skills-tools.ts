import { homedir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { BotListRequest } from "./rpc.ts"
import type { botHandlers } from "./server.ts"
import { skillLimit, skills } from "./skills.ts"

const files = (id: string) =>
  skills(
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "together", "bots", id, "skills"),
  )

// Drops the blank lines around the instructions. The first line may be indented code, so keep its spaces.
const instructions = (body: string) => body.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "")

export async function withSkills(ctx: Plugin.Context, handlers: ReturnType<typeof botHandlers>) {
  async function owner({ sessionID, agent }: { sessionID: string; agent: string }) {
    if (!sessionID.startsWith("ses_bot_")) return
    const id = sessionID.slice("ses_bot_".length)
    if (agent !== `together-${id}`) return
    const session = await ctx.session.get({ sessionID })
    if (session.agent !== agent || session.metadata?.botID !== id) return
    if ((await handlers.listBots({})).bots.some((bot) => bot.id === id)) return files(id)
  }

  await ctx.tool.transform((tools) => {
    tools.add({
      name: "skill_write",
      description: `Create or replace one of your skills for future runs. Send the full SKILL.md (up to ${skillLimit} UTF-8 bytes).`,
      input: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "1 to 64 lowercase letters or digits with single hyphens between words.",
          },
          text: {
            type: "string",
            description:
              "Between --- lines, put name and description on separate unindented YAML lines, each once. Match the name to the folder. Follow with Markdown instructions.",
          },
        },
        required: ["name", "text"],
        additionalProperties: false,
      },
      async execute(input, caller) {
        const store = await owner(caller)
        if (!store) throw new Error("Skills belong to the active bot chat.")
        const { name, text } = input as { name: string; text: string }
        await store.write(name, text)
        return { content: `Saved ${name}.` }
      },
    })
  })

  await ctx.session.hook("context", async (request) => {
    const store = await owner(request)
    if (!store) {
      delete request.tools.skill_write
      return
    }
    const { skills } = await store.list()
    for (const { name, description, body } of skills) {
      request.system.push({ type: "text", text: `Skill: ${name}\nWhen to use: ${description}\n${instructions(body)}` })
    }
  })

  return {
    ...handlers,
    async listBots(input: unknown) {
      const result = await handlers.listBots(input)
      const { skillsFor } = input as BotListRequest
      if (skillsFor === undefined) return result
      if (!result.bots.some((bot) => bot.id === skillsFor)) throw new Error("Bot deleted.")
      const { skills, errors } = await files(skillsFor).list()
      const entries = skills.map(({ name, description, body }) => `${name} · ${description}\n${instructions(body)}`)
      return { ...result, skills: [...errors, ...entries].join("\n\n") }
    },
  }
}
