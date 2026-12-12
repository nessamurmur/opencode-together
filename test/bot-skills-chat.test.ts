import { expect, test } from "bun:test"
import { assistantText, openBotChat } from "../src/bots/chat.ts"
import type { BotList } from "../src/bots/rpc.ts"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"
import { botChatServer } from "./bot-chat-server.ts"
import { timetable } from "./bot-routines-model.ts"

if (Bun.which("opencode")) {
  test("skill_write reaches only the writing bot on its next run", async () => {
    await using server = botChatServer(0, timetable)
    const { client, project } = await server.start()
    const location = { directory: project }
    const rpc = client.rpc(Together)
    const create = (name: string) =>
      retryUnavailable(() => rpc.createBot({ name, job: "Check the timetable." }, { location })) as Promise<Bot>
    const bot = await create("Scout")
    const peer = await create("Finch")
    const { id: sessionID, agent } = await openBotChat(client, bot, location)
    const { id: other } = await openBotChat(client, peer, location)
    async function run(id: string, text = "Check departures.") {
      const start = server.requests.length
      await client.session.prompt({ sessionID: id, text })
      await client.experimental.session.wait({ sessionID: id })
      const request = server.requests.slice(start).find((r) => r.messages.at(-1)?.content === text)
      expect(request).toBeDefined()
      return request?.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n")
    }
    const write = async (text: string) => {
      await run(sessionID, JSON.stringify({ name: "skill_write", args: { name: "platform", text } }))
      const result = server.requests.at(-1)?.messages.at(-1)
      expect(result?.role).toBe("tool")
      return result?.content
    }
    const header = "---\nname: platform\ndescription: Report a departure.\n---\n"
    const first = "Always give the platform first."
    const second = "Always give the platform last."
    expect(await write(header + first)).toBe("Saved platform.")
    expect(await run(sessionID)).toContain(first)
    expect(await run(other)).not.toContain(first)
    const copy = await client.session.create({ location, agent, title: "Agent only" })
    expect(await run(copy.id)).not.toContain(first)
    expect(await write(header + second)).toBe("Saved platform.")
    expect(await write(header.replace("name:", "name: wrong\nname:") + first)).toContain("YAML")
    expect(await write("broken")).toContain("front matter")
    expect(await write(header + "🚆".repeat(2048))).toContain("8192")
    const next = await run(sessionID)
    expect(next).toContain(second)
    expect(next).not.toContain(first)
    const list = async (id: string) => ((await rpc.listBots({ skillsFor: id }, { location })) as BotList).skills
    expect(await list(bot.id)).toContain(second)
    expect(await list(peer.id)).toBe("")
    const { data } = await client.message.list({ sessionID })
    const transcript = data.filter((m) => m.type === "assistant").map(assistantText)
    expect(transcript).toContain("[skill_write]")
    expect(transcript).toContain("[skill_write failed]")
  }, 30000)
}
