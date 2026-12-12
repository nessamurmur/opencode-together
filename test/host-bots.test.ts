import { expect, test } from "bun:test"
import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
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

async function checkIsolation(botHost?: string, scenario?: "override" | "race" | "retry") {
  await using server = botChatServer()
  const { client, project, env } = await server.start(botHost)
  const { location } = await client.session.create({ location: { directory: project } })
  const at = { location }
  const regular = client.rpc(Together)
  const input = { name: "Reviewer", job: "Review changes" }
  const saved = (await retryUnavailable(() => regular.createBot(input, at))) as Bot
  const chat = await openBotChat(client, saved, location)
  const config = join(env.HOME, ".config", "opencode")
  const plugin = join(config, "plugins", "together")
  const target = readlinkSync(plugin)
  const agents = join(config, "agents")
  const file = join(agents, `${chat.agent}.md`)
  const content = readFileSync(file, "utf8")
  writeFileSync(join(config, "..", "provider-key"), "fixture")
  writeFileSync(
    join(config, "opencode.json"),
    JSON.stringify({ provider: { sample: { options: { apiKey: "{file:../provider-key}" } } } }),
  )
  const previous = process.env
  process.env =
    scenario === "override" ? { ...env, XDG_CONFIG_HOME: join(env.HOME, ".config"), OPENCODE_CONFIG_DIR: config } : env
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
    const active = (await rpc.createBot({ name: "Guide", job: "Explain changes" }, guestAt)) as Bot
    if (scenario === "race") {
      await openBotChat(guest, active, guestAt.location, {
        ...rpc,
        async listBots(...args) {
          const result = await rpc.listBots(...args)
          // Replay the chat's final rename after deleteBot has removed the record.
          const agent = join(agents, `together-${active.id}.md`)
          renameSync(agent, `${agent}.pending`)
          await rpc.deleteBot({ id: active.id }, guestAt)
          renameSync(`${agent}.pending`, agent)
          return result
        },
      })
      expect(await list()).toEqual([])
    } else {
      await openBotChat(guest, active, guestAt.location)
    }
    const entries = await guest.config.get(guestAt)
    expect(
      entries.some(
        (entry) => entry.type === "document" && entry.info.providers?.sample?.settings?.apiKey === "fixture",
      ),
    ).toBe(true)
    if (scenario === "retry") {
      const mode = statSync(agents).mode
      chmodSync(agents, 0o500)
      try {
        await expect(room.stop()).rejects.toMatchObject({ code: "EACCES" })
      } finally {
        chmodSync(agents, mode)
      }
    }
  } finally {
    await room.stop()
  }
  expect(readlinkSync(plugin)).toBe(target)
  expect(readFileSync(file, "utf8")).toBe(content)
  expect(readdirSync(agents)).toEqual([`${chat.agent}.md`])
  await regular.deleteBot({ id: saved.id }, at)
  expect(existsSync(file)).toBe(false)
}

if (Bun.which("opencode")) {
  test(
    "stopping after concurrent deletion and chat leaves only host agents",
    () => checkIsolation(undefined, "race"),
    30000,
  )
  test("stopping retries cleanup after permissions are restored", () => checkIsolation(undefined, "retry"), 30000)
  test(
    "stopping a room after guest bot chat preserves only the host's SSH bots and agents",
    () => withHost((host) => checkIsolation(JSON.stringify(host))),
    30000,
  )
  test("guest bot chat resolves a relative provider key and preserves local bots", () => checkIsolation(), 30000)
  test("guest bot chat honors OPENCODE_CONFIG_DIR", () => checkIsolation(undefined, "override"), 30000)
}
