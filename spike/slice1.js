// Slice 1 proof: two people on one `opencode serve` see each other in a roster and chat through the
// plugin's RPC. Then show the chat never reached the session the model reads.
// Usage: bun slice1.js <project dir>
import { client, url, Room, at } from "./lib.js"
const dir = process.argv[2]
const raw = client()

// A session with one known pending input, so "unchanged" compares against something.
const session = await raw.session.create(at(dir))
await raw.session.synthetic({ sessionID: session.id, text: "baseline note, not chat", resume: false })
await Bun.sleep(500)
const messages = async () => {
  const res = await fetch(`${url}/api/session/${session.id}/message`, { headers: { authorization: "Basic " + Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64") } })
  const body = await res.json()
  return (body.data ?? body).map((m) => `${m.id}:${m.type}`)
}
const context = async () => (await raw.session.context({ sessionID: session.id })).map((m) => `${m.id}:${m.type}`)
const inbox = async () => (await raw.session.inbox.list({ sessionID: session.id })).map((m) => `${m.id}:${m.type}:${m.payload?.text}`)
const snapshot = async () => ({ messages: await messages(), inbox: await inbox(), context: await context() })
const before = await snapshot()

// Each person is a separate client with its own event stream.
async function person(name) {
  const room = client().rpc(Room)
  const p = { name, room, roster: [], heard: [] }
  room.events.on("presence", (e) => (p.roster = e.data.members))
  room.events.on("chat", (e) => p.heard.push(`${e.data.icon} ${e.data.name}: ${e.data.text}`))
  await Bun.sleep(300)
  p.me = await room.join({ name }, at(dir))
  return p
}
const ada = await person("Ada")
const bo = await person("Bo")
await Bun.sleep(300)
const show = (p) => p.roster.map((m) => `${m.icon} ${m.name} ${m.color}`).join(" | ")
console.log(`Ada's roster: ${show(ada)}`)
console.log(`Bo's roster:  ${show(bo)}`)

await ada.room.say({ memberID: ada.me.memberID, secret: ada.me.secret, text: "hi Bo, want to look at the failing test?" }, at(dir))
await bo.room.say({ memberID: bo.me.memberID, secret: bo.me.secret, text: "yes, I'm on it" }, at(dir))
const forged = await bo.room.say({ memberID: ada.me.memberID, secret: "wrong", text: "pretending to be Ada" }, at(dir))
await Bun.sleep(300)
console.log(`Ada heard: ${JSON.stringify(ada.heard)}`)
console.log(`Bo heard:  ${JSON.stringify(bo.heard)}`)
console.log(`say with Ada's id but a wrong secret: ${JSON.stringify(forged)}`)

const after = await snapshot()
console.log(`session before: ${JSON.stringify(before)}`)
console.log(`session after:  ${JSON.stringify(after)}`)
const same = JSON.stringify(before) === JSON.stringify(after)
console.log(same ? "PASS: chat did not touch the session or the model context" : "FAIL: session changed")
await raw.session.remove({ sessionID: session.id })
process.exit(same ? 0 : 1)
