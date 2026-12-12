import { expect, test } from "bun:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { OpenCode } from "@opencode/client"
import { withHost } from "../scripts/bots-ssh.ts"
import { openBotChat } from "../src/bots/chat.ts"
import type { BotList } from "../src/bots/rpc.ts"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { networks, startHost } from "../src/host.ts"
import { parseInvite } from "../src/invite-link.ts"
import { Together } from "../src/rpc.ts"
import { botChatServer } from "./bot-chat-server.ts"

async function checkIsolation(botHost?: string) {
  await using server = botChatServer()
  const { client, project, env } = await server.start(botHost)
  const { location } = await client.session.create({ location: { directory: project } })
  const at = { location }
  const regular = client.rpc(Together)
  const input = { name: "Reviewer", job: "Review changes" }
  const saved = (await retryUnavailable(() => regular.createBot(input, at))) as Bot
  const chat = await openBotChat(client, saved, location)
  const file = join(env.HOME, ".config", "opencode", "agents", `${chat.agent}.md`)
  const content = readFileSync(file, "utf8")
  const previous = process.env
  process.env = env
  const room = await startHost(networks({})[0].address, project).finally(() => {
    process.env = previous
  })
  try {
    const invite = parseInvite(room.line)
    assert(invite)
    const { origin, code, sessionID } = invite
    const response = await fetch(`${origin}/auth/connect/${code}`)
    assert(response.ok)
    const { token } = (await response.json()) as { token: string }
    const guest = OpenCode.make({ baseUrl: origin, headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` } })
    const guestAt = { location: (await guest.session.get({ sessionID })).location }
    const rpc = guest.rpc(Together)
    const list = async () => ((await rpc.listBots({}, guestAt)) as BotList).bots
    const initial = await retryUnavailable(list)
    const bot = (await rpc.createBot({ name: "Scout", job: "Find links" }, guestAt)) as Bot
    const regularBots = async () => ((await regular.listBots({}, at)) as BotList).bots
    const afterCreate = await regularBots()
    await rpc.deleteBot({ id: saved.id }, guestAt)
    const remaining = await list()
    await rpc.deleteBot({ id: bot.id }, guestAt)
    expect({
      roomBefore: initial.map((b) => b.name),
      regularAfterCreate: afterCreate.map((b) => b.name).sort(),
      regularAfterDelete: (await regularBots()).map((b) => b.name),
      agentUnchanged: existsSync(file) && readFileSync(file, "utf8") === content,
    }).toEqual({
      roomBefore: [],
      regularAfterCreate: ["Reviewer"],
      regularAfterDelete: ["Reviewer"],
      agentUnchanged: true,
    })
    expect(remaining).toEqual([bot])
    expect(await list()).toEqual([])
    await regular.deleteBot({ id: saved.id }, at)
    expect(existsSync(file)).toBe(false)
  } finally {
    await room.stop()
  }
}

if (Bun.which("opencode")) {
  test(
    "a temporary room cannot change the regular server's SSH bots",
    () => withHost((host) => checkIsolation(JSON.stringify(host))),
    30000,
  )
  test("a temporary room leaves local bots and their chat agents intact", () => checkIsolation(), 30000)
}
