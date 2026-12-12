import assert from "node:assert/strict"
import type { OpenCodeClient } from "@opencode/client"
import { openBotChat } from "../src/bots/chat.ts"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"
import { botChatServer } from "../test/bot-chat-server.ts"
import { timetable } from "../test/bot-memory-model.ts"

await using server = botChatServer(0, timetable, "bot-memory-server.ts")
const { client, project } = await server.start()
const location = { directory: project }
const input = { name: "Scout", job: "Answer train timetable questions." }
const bot = (await retryUnavailable(() => client.rpc(Together).createBot(input, { location }))) as Bot

async function ask(client: OpenCodeClient, text: string, expected: string, saved = "") {
  const { id: sessionID } = await openBotChat(client, bot, location)
  const start = server.requests.length
  console.log("Member:", text)
  await client.session.prompt({ sessionID, text })
  await client.experimental.session.wait({ sessionID })
  const requests = server.requests.slice(start)
  assert(requests.length > 0)
  for (const request of requests) {
    assert.deepEqual(request.tools?.map((t) => t.function.name).sort(), [
      "memory_read",
      "memory_search",
      "memory_write",
    ])
    const system = request.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n")
    assert.equal(system.includes("The last train leaves at"), Boolean(saved))
    if (saved) assert(system.includes(saved))
    assert(!system.includes("Change at Elm."))
  }
  const { data } = await client.message.list({ sessionID })
  const reply = data.find((m) => m.type === "assistant")
  assert.deepEqual(reply?.content, [{ type: "text", text: expected }])
  console.log("Scout:", reply.content[0].text)
}

const fact = "The last train leaves at 21:37."
console.log("OpenCode with the bot plugin fixture and a scripted model.")
const initial = await openBotChat(client, bot, location)
await client.session.update({ sessionID: initial.id, permissions: [{ action: "*", resource: "*", effect: "deny" }] })
await ask(client, `Remember ${fact}`, "Saved.")
await ask(client, "Read it back.", fact)
await ask(client, "Save a note.", "Saved.")
await ask(client, "Search for elm.", "trip: Change at Elm.")
console.log("PASS: The system prompt stayed frozen across writes and live reads.")
const { client: restarted } = await server.start()
console.log("Restarted opencode serve. The model answers from the system prompt alone.")
await ask(restarted, "When does the last train leave?", "21:37", fact)
console.log("PASS: The saved fact reached the new prompt. The note did not.")
await ask(restarted, "Remember The last train leaves at 22:05.", "Saved.", fact)
await ask(restarted, "Read it back.", "The last train leaves at 22:05.", fact)
console.log("PASS: Live reads changed while the original system prompt kept 21:37.")
const control = await restarted.session.create({ location, agent: "build", title: "Control" })
await restarted.session.prompt({ sessionID: control.id, text: "When does the last train leave?" })
await restarted.experimental.session.wait({ sessionID: control.id })
const request = server.requests.at(-1)
assert(request?.tools)
assert(request.tools.some((t) => t.function.name === "read"))
assert(!request.tools.some((t) => t.function.name.startsWith("memory_")))
assert(!JSON.stringify(request.messages).includes("21:37"))
console.log("PASS: A regular session received no bot tools or saved facts.")
