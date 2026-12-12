import assert from "node:assert/strict"
import { openBotChat } from "../src/bots/chat.ts"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"
import { botChatServer } from "../test/bot-chat-server.ts"

await using server = botChatServer()
const { client, project, peer } = await server.start()
const room = await client.session.create({ location: { directory: project } })
const { location } = room
const rpc = client.rpc(Together)
const input = { name: "Scout", job: "Answer train timetable questions." }
const bot = (await retryUnavailable(() => rpc.createBot(input, { location }))) as Bot
const [{ id: sessionID }, other] = await Promise.all([
  openBotChat(client, bot, location),
  openBotChat(peer, bot, location),
])
assert.equal(sessionID, other.id)
const session = await client.session.get({ sessionID })
assert.equal(session.metadata?.botID, bot.id)
assert(session.agent)
assert.equal(session.location.directory, project)
assert.equal((await client.model.default({ location: session.location })).data?.id, "train")
assert.deepEqual(session.permissions, [{ action: "*", resource: "*", effect: "deny" }])
console.log("PASS: Two concurrent opens found one bot session with bot metadata and all tools denied.")
const text = "When does the first train leave?"
await client.session.prompt({ sessionID, text })
await client.experimental.session.wait({ sessionID })
const agent = await client.agent.get({ location: session.location, agentID: session.agent })
assert.equal(agent.data.system, input.job)
const request = server.requests.find((r) => r.messages.some((m) => m.role === "user" && m.content === text))
assert(request)
assert(request.messages.some((m) => m.role === "system" && m.content.includes(input.job)))
assert.deepEqual(request.tools?.map((tool) => tool.function.name) ?? [], [])
assert.equal((await client.message.list({ sessionID: room.id })).data.length, 0)
console.log(
  "PASS: The project-only model received the job and question with zero tools. The room transcript stayed empty.",
)
const listed = async (archived?: boolean) =>
  (await client.session.list({ archived })).data.some((s) => s.id === sessionID)
assert(await listed())
assert(await listed(true))
assert(!(await listed(false)))
console.log("PASS: After sending, session.list() includes the archived bot. With archived: false it does not.")
const { client: restarted, peer: member } = await server.start()
assert.equal((await openBotChat(restarted, bot, location)).id, sessionID)
const { data } = await restarted.message.list({ sessionID, order: "asc" })
assert(data.some((m) => m.type === "user" && m.text === text))
const reply = data.find((m) => m.type === "assistant")
assert.equal(reply?.agent, session.agent)
assert.deepEqual(reply?.content, [{ type: "text", text: "The first train leaves at nine." }])
console.log("PASS: After restart the same bot session still holds the question and answer.")
const control = await restarted.session.create({ location: session.location, agent: "build", title: "Control" })
await restarted.session.prompt({ sessionID: control.id, text: "Control" })
await restarted.experimental.session.wait({ sessionID: control.id })
const tools = server.requests.at(-1)?.tools?.map((tool) => tool.function.name)
for (const name of ["shell", "read", "edit", "write"]) assert(tools?.includes(name))
console.log("PASS: The same model receives shell, read, edit and write in a normal session.")
const agentOnly = await restarted.session.create({
  location: session.location,
  agent: session.agent,
  title: "Agent check",
})
await restarted.session.prompt({ sessionID: agentOnly.id, text: "Agent check" })
await restarted.experimental.session.wait({ sessionID: agentOnly.id })
const check = server.requests.at(-1)
assert(check?.messages.some((m) => m.role === "user" && m.content === "Agent check"))
assert.deepEqual(check?.tools?.map((tool) => tool.function.name) ?? [], [])
console.log("PASS: The bot agent alone also exposes zero tools without the session deny rule.")
await member.rpc(Together).deleteBot({ id: bot.id }, { location })
await assert.rejects(openBotChat(restarted, bot, location), /Bot deleted/)
console.log("PASS: The next check before sending rejects a deleted bot.")
