import assert from "node:assert/strict"
import type { OpenCodeClient } from "@opencode/client"
import { openBotChat } from "../src/bots/chat.ts"
import { automations } from "../src/bots/routines-automation.ts"
import { routineTools } from "../src/bots/rpc.ts"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"
import { botChatServer } from "../test/bot-chat-server.ts"
import { prompt, timetable } from "../test/bot-routines-model.ts"

const version = (await Bun.$`opencode --version`.text()).trim()
assert.match(version, /v?2\.5\.1\b/)
console.log(version, "with the bot plugin fixture and a scripted model.")
await using server = botChatServer(0, timetable, "bot-routines-server.ts")
const { client, project } = await server.start()
const location = { directory: project }
const input = { name: "Scout", job: "Check train times." }
const bot = (await retryUnavailable(() => client.rpc(Together).createBot(input, { location }))) as Bot
const { id: sessionID } = await openBotChat(client, bot, location)

async function invoke(client: OpenCodeClient, name: string, args = {}) {
  await client.session.prompt({ sessionID, text: JSON.stringify({ name, args }) })
  await client.experimental.session.wait({ sessionID })
  const request = server.requests.at(-1)
  assert(request && routineTools.every((tool) => request.tools?.some((t) => t.function.name === tool)))
  const result = request.messages.at(-1)
  assert.equal(result?.role, "tool")
  return result.content
}

const control = await client.session.create({ location, agent: "build", title: "Control" })
await client.session.prompt({ sessionID: control.id, text: "Ready?" })
await client.experimental.session.wait({ sessionID: control.id })
const tools = server.requests.at(-1)?.tools ?? []
assert(tools.some((tool) => tool.function.name === "read"))
assert(!tools.some((tool) => tool.function.name.startsWith("routine_")))
console.log("PASS: A regular session received no routine tools.")

const schedule = "every 15 minutes"
const routine = { name: "Timetable", schedule, prompt }
assert.match(await invoke(client, "routine_create", { ...routine, schedule: "every 1 minute" }), /15 minutes/)
const created = JSON.parse(await invoke(client, "routine_create", routine))
assert.equal(created.status, "active")
assert.match(await invoke(client, "routine_create", routine), /96 runs/)
assert.deepEqual(JSON.parse(await invoke(client, "routine_list")), [created])
assert.equal(JSON.parse(await invoke(client, "routine_pause", { id: created.id })).status, "paused")
assert.deepEqual(await client.experimental.automation.list({ sessionID }), [])
console.log("PASS: The bot enforced both limits, listed a 15-minute routine and paused it.")

const probe = await automations(client, bot.id).create({ ...routine, schedule: "every 1 minute" })
async function fired(client: OpenCodeClient, count: number) {
  const deadline = Date.now() + 100_000
  while (Date.now() < deadline) {
    const info = await client.experimental.automation.get({ automationID: probe.id })
    if (info.runCount >= count) {
      assert.equal(info.lastOutcome, "fired")
      const { data } = await client.message.list({ sessionID })
      const replies = data.filter(
        (m) => m.type === "assistant" && m.content.some((p) => p.type === "text" && p.text === "Checked."),
      )
      if (replies.length >= count) {
        assert.equal(data.filter((m) => m.type === "user" && m.text === prompt).length, count)
        console.log(`PASS: every 1 minute, run ${count}. The same bot chat received the prompt and replied.`)
        return
      }
    }
    await Bun.sleep(500)
  }
  assert.fail(`Missing scheduled reply ${count}`)
}
console.log("Created a one-minute automation through the adapter to test the scheduler.")
await fired(client, 1)
const { client: restarted } = await server.start()
console.log("Restarted opencode serve without recreating the automation.")
await fired(restarted, 2)
await invoke(restarted, "routine_delete", { id: probe.id })
const paused = JSON.parse(await invoke(restarted, "routine_list"))
assert.equal(paused.length, 1)
assert.equal(paused[0].id, created.id)
assert.equal(paused[0].status, "paused")
await invoke(restarted, "routine_delete", { id: created.id })
assert.deepEqual(JSON.parse(await invoke(restarted, "routine_list")), [])
console.log("PASS: The pause survived restart. The bot deleted both routines.")
