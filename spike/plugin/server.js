// Spike only: one in-memory room per plugin instance. Identity is self-asserted.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import { Plugin } from "@opencode/plugin"
import { Room } from "./rpc.js"

const COLORS = ["#e06c75", "#61afef", "#98c379", "#e5c07b", "#c678dd", "#56b6c2"]
const ICONS = ["🦊", "🐢", "🦉", "🐙", "🌵", "🚀"]
// Check 4: is module state shared between per-directory plugin instances?
const MODULE_ID = randomUUID().slice(0, 8)

export default Plugin.define({
  id: "together",
  async setup(ctx) {
    const instance = randomUUID().slice(0, 8)
    const members = new Map()
    const chat = []
    const listeners = await openListeners(instance)

    const roster = () => [...members.values()].map(({ secret, ...m }) => m)
    const check = (input) => {
      const member = members.get(input.memberID)
      if (!member) return undefined
      const a = Buffer.from(member.secret)
      const b = Buffer.from(input.secret)
      return a.length === b.length && timingSafeEqual(a, b) ? member : undefined
    }

    const registration = await ctx.rpc.register(Room, {
      join: async ({ name }) => {
        const n = members.size
        const member = {
          memberID: randomUUID(),
          secret: randomBytes(16).toString("hex"),
          name,
          color: COLORS[n % COLORS.length],
          icon: ICONS[n % ICONS.length],
        }
        members.set(member.memberID, member)
        await ctx.storage.set(`members/${member.memberID}`, { name, instance })
        await registration.events.emit("presence", { instance, members: roster() })
        return { ...member, instance }
      },
      say: async (input) => {
        const member = check(input)
        if (!member) return { error: "not a member" }
        const line = { from: member.memberID, name: member.name, icon: member.icon, text: input.text, at: Date.now() }
        chat.push(line)
        await registration.events.emit("chat", line)
        return { ok: true }
      },
      beat: async (input) => {
        if (!check(input)) return { error: "not a member" }
        await registration.events.emit("beat", { memberID: input.memberID, seq: input.seq, sentAt: input.sentAt })
        return { ok: true }
      },
      snapshot: async () => ({
        instance,
        moduleID: MODULE_ID,
        globalID: (globalThis.__togetherSpike ??= randomUUID().slice(0, 8)),
        storage: (await ctx.storage.scan({ prefix: "members/" })).entries?.length ?? "n/a",
        directory: ctx.location?.directory,
        pid: process.pid,
        runtime: { bun: globalThis.Bun?.version, node: process.versions.node, execPath: process.execPath },
        listeners: listeners.info,
        members: roster(),
        chat,
      }),
    })

    return () => listeners.close()
  },
})

// Check 6: can the server part open its own HTTP and WebSocket listener?
async function openListeners(instance) {
  const info = {}
  const closers = []
  try {
    const http = createServer((_, res) => res.end(`together ${instance} via node:http\n`))
    await new Promise((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve))
    info.nodeHttp = http.address().port
    closers.push(() => http.close())
  } catch (e) {
    info.nodeHttpError = String(e)
  }
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return
        return new Response(`together ${instance} via Bun.serve\n`)
      },
      websocket: { message: (ws, msg) => ws.send(`echo ${instance}: ${msg}`) },
    })
    info.bunServe = server.port
    closers.push(() => server.stop(true))
  } catch (e) {
    info.bunServeError = String(e)
  }
  return { info, close: () => closers.forEach((c) => c()) }
}
