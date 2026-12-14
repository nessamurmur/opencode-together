import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import type { OpenCodeClient } from "@opencode/client"
import { openBotChat, promptBot } from "../src/bots/chat.ts"
import { reports } from "../src/bots/reports.ts"
import { type BotGrant, memoryTools } from "../src/bots/rpc.ts"
import type { Bot } from "../src/bots/store.ts"
import { reportTitle } from "../src/chat.ts"
import { retryUnavailable } from "../src/client.ts"
import { type Joined, type Snapshot, Together } from "../src/rpc.ts"
import { botChatServer } from "../test/bot-chat-server.ts"
import { timetable } from "../test/bot-routines-model.ts"

const answer = "The first train leaves at nine."
const report = { title: "Departures", body: "First train at nine.\nPlatform 2." }
const busy = Promise.withResolvers<void>()
await using server = botChatServer(100, (request) => {
  const last = request.messages.at(-1)
  if (last?.content === "Keep busy") busy.resolve()
  const pending = request.messages.slice(request.messages.findLastIndex((m) => m.role === "assistant") + 1)
  if (pending.some((m) => m.content.includes("Post departures"))) return { name: "report_post", args: report }
  return last?.role === "tool" || last?.content?.startsWith("{") ? timetable(request) : answer
})
const { client, project, peer } = await server.start()
const room = await client.session.create({ location: { directory: project } })
const { location } = room
const rpc = client.rpc(Together)
const input = { name: "🦊".repeat(24), job: "Answer train timetable questions." }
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
assert.deepEqual(session.permissions, [
  { action: "*", resource: "*", effect: "deny" },
  ...memoryTools.map((action) => ({ action, resource: "*", effect: "allow" })),
])
console.log("PASS: Two concurrent opens found one bot session with only bot tool grants.")
await client.session.update({ sessionID, permissions: session.permissions.slice(0, -2) })
const upgraded = await openBotChat(client, bot, location)
const stored = await client.session.get({ sessionID })
assert.deepEqual(stored.permissions, session.permissions)
assert.deepEqual(upgraded.permissions, stored.permissions)
console.log("PASS: Reopening a seven-tool chat returns the same nine grants as the stored session.")
async function join(client: OpenCodeClient, room: string) {
  const rpc = client.rpc(Together)
  const { location } = await client.session.get({ sessionID: room })
  const { memberID, secret } = (await retryUnavailable(() => rpc.join({ room }, { location }))) as Joined
  return () => rpc.snapshot({ room, memberID, secret }, { location }) as Promise<Snapshot & { botGrant: BotGrant }>
}
const firstSeat = await join(client, room.id)
const send = (text: string) => promptBot(client, session, text, room.id, firstSeat)
const text = "When does the first train leave?"
await send(text)
await client.experimental.session.wait({ sessionID })
const agent = await client.agent.get({ location: session.location, agentID: session.agent })
assert.equal(agent.data.system, input.job)
const request = server.requests.find((r) => r.messages.some((m) => m.role === "user" && m.content === text))
assert(request)
assert(request.messages.some((m) => m.role === "system" && m.content.includes(room.id)))
assert(request.messages.some((m) => m.role === "system" && m.content.includes(input.job)))
assert.deepEqual(request.tools?.map((tool) => tool.function.name).sort(), memoryTools.toSorted())
assert.equal((await client.message.list({ sessionID: room.id })).data.length, 0)
console.log("PASS: The model received exactly", memoryTools.join(", "))
console.log("PASS: The room transcript stayed empty.")
const listed = async (archived?: boolean) =>
  (await client.session.list({ archived })).data.some((s) => s.id === sessionID)
assert(await listed())
assert(await listed(true))
assert(!(await listed(false)))
console.log("PASS: After sending, session.list() includes the archived bot. With archived: false it does not.")
async function invoke(client: OpenCodeClient, name: (typeof memoryTools)[number], args = {}) {
  const text = JSON.stringify({ name, args })
  if (name === "report_post") await send(text)
  else await client.session.prompt({ sessionID, text })
  await client.experimental.session.wait({ sessionID })
  const result = server.requests.at(-1)?.messages.at(-1)
  assert.equal(result?.role, "tool")
  return result.content
}

const directory = `${project}-other`
await mkdir(directory)
const second = await client.session.create({ location: { directory } })
const counts = async () =>
  Promise.all(
    [room, second].map(
      async ({ id, location }) =>
        ((await retryUnavailable(() => rpc.snapshot({ room: id }, { location }))) as Snapshot).messages.length,
    ),
  )
const forged = JSON.stringify({ name: "report_post", args: report })
await client.session.prompt({ sessionID, text: forged, metadata: { togetherRoom: second.id } })
await client.experimental.session.wait({ sessionID })
const forgedCounts = await counts()
console.log("Forged metadata, cards added in A and B", forgedCounts)
const forgedRequest = server.requests.findLast((r) => r.messages.at(-1)?.content === forged)
assert(forgedRequest)
assert(!forgedRequest.tools?.some((t) => t.function.name === "report_post"))
const { botGrant } = await firstSeat()
assert(botGrant)
assert(!("botGrant" in ((await rpc.snapshot({ room: room.id }, { location })) as Snapshot)))
await assert.rejects(rpc.promptBot({ ...botGrant, room: second.id, sessionID, text: forged }, { location }))
assert.deepEqual(forgedCounts, [0, 0])
assert.deepEqual(await counts(), forgedCounts)
console.log("PASS: Room B rejected room A's grant and both histories stayed empty.")
const secondSeat = await join(peer, second.id)
await client.session.prompt({ sessionID, text: "Keep busy" })
await busy.promise
const a = send("Post departures")
const b = promptBot(peer, session, "Hello", second.id, secondSeat)
await Promise.all([a, b])
await client.experimental.session.wait({ sessionID })
const after = await counts()
const queued = after.map((n, i) => n - forgedCounts[i])
console.log("Queued report from A then greeting from B, cards added in A and B", queued)
const oversized = [
  await invoke(client, "report_post", { ...report, title: "x".repeat(161) }),
  await invoke(client, "report_post", { ...report, body: "x".repeat(1801) }),
]
const invalid = (await counts()).map((n, i) => n - after[i])
console.log("Oversized title and preview, cards added in A and B", invalid)
assert.deepEqual(queued, [1, 0])
assert.deepEqual(invalid, [0, 0])
for (const result of oversized) assert.notEqual(result, "Report posted.")
const next = { title: "🦊".repeat(160), body: `${"x".repeat(1_800)}\nChange at Elm.` }
await promptBot(peer, session, JSON.stringify({ name: "report_post", args: next }), second.id, secondSeat)
await peer.experimental.session.wait({ sessionID })
assert.match(await invoke(client, "report_post", { title: " ", body: "Rejected" }), /one-line title/)
await client.session.prompt({ sessionID, text: "Hello" })
await client.experimental.session.wait({ sessionID })
assert(!server.requests.at(-1)?.tools?.some((tool) => tool.function.name === "report_post"))
const fact = "The last train leaves at 21:37."
assert.equal(await invoke(client, "memory_write", { text: fact }), "Saved.")
const authorErrors: string[] = []
for (const length of [25, 70_000]) {
  const author = (await rpc.createBot({ ...input, name: "x".repeat(length) }, { location })) as Bot
  const chat = await openBotChat(client, author, location)
  await promptBot(client, chat, "Post departures", room.id, firstSeat)
  await client.experimental.session.wait({ sessionID: chat.id })
  const result = server.requests.at(-1)?.messages.at(-1)
  assert.equal(result?.role, "tool")
  authorErrors.push(result.content)
}
const { client: restarted, peer: member } = await server.start()
assert.equal((await openBotChat(restarted, bot, location)).id, sessionID)
const { data } = await restarted.message.list({ sessionID, order: "asc" })
assert(data.some((m) => m.type === "user" && m.text === text))
assert(!JSON.stringify(data).includes(botGrant.botKey))
assert.deepEqual(data.flatMap(reports), [report, next])
for (const [{ id, location }, expected] of [
  [room, report],
  [second, next],
] as const) {
  const { messages } = (await retryUnavailable(() =>
    member.rpc(Together).snapshot({ room: id }, { location }),
  )) as Snapshot
  const lengths = messages.map((m) => [...m.from.name].length)
  console.log("Stored author lengths after restart", lengths)
  assert.deepEqual(lengths, [24])
  assert.equal(messages[0].from.name, bot.name)
  assert.equal(reportTitle(messages[0]), expected.title)
  assert.equal(messages[0].text, expected.body.split("\n")[0])
  assert.equal((await member.message.list({ sessionID: id })).data.length, 0)
}
for (const error of authorErrors) assert.match(error, /24 characters/)
console.log("PASS: Both reports survived restart. Each room got only its own card and no coding messages.")
const reply = data.find((m) => m.type === "assistant")
assert.equal(reply?.agent, session.agent)
assert.deepEqual(reply?.content, [{ type: "text", text: answer }])
console.log("PASS: After restart the same bot session still holds the question and answer.")
assert.equal(await invoke(restarted, "memory_read"), fact)
assert.equal(await invoke(restarted, "memory_write", { note: "trip", text: "Change at Elm." }), "Saved.")
assert.equal(await invoke(restarted, "memory_search", { keyword: "elm" }), "trip: Change at Elm.")
console.log("PASS: The bot read a saved fact after restart and found a line in a named note.")
const routine = JSON.parse(
  await invoke(restarted, "routine_create", {
    name: "Timetable",
    schedule: "every 2 hours",
    prompt: "Check the timetable.",
  }),
)
assert.equal(routine.status, "active")
assert.deepEqual(JSON.parse(await invoke(restarted, "routine_list")), [routine])
const target = { id: routine.id }
assert.equal(JSON.parse(await invoke(restarted, "routine_pause", target)).status, "paused")
assert.equal(await invoke(restarted, "routine_delete", target), "Deleted.")
assert.deepEqual(JSON.parse(await invoke(restarted, "routine_list")), [])
console.log("PASS: The bot created, listed, paused and deleted a routine.")
const control = await restarted.session.create({ location: session.location, agent: "build", title: "Control" })
await restarted.session.prompt({ sessionID: control.id, text: "Control" })
await restarted.experimental.session.wait({ sessionID: control.id })
const tools = server.requests.at(-1)?.tools?.map((tool) => tool.function.name)
for (const name of ["shell", "read", "edit", "write"]) assert(tools?.includes(name))
assert(!memoryTools.some((name) => tools?.includes(name)))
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
