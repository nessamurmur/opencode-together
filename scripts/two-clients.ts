// End-to-end check: two headless clients on a real `opencode serve` see each other and chat
// through the plugin, and the session's messages and model context stay unchanged.
//
// It starts its own throwaway server (temp HOME and XDG dirs, random password, 127.0.0.1 on a
// free port, this checkout installed as the config plugin `together`), then stops it and deletes
// the temp folder. The password and temp path are redacted from the output.
//
// Usage: bun scripts/two-clients.ts
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { OpenCode } from "@opencode/client"
import { retryUnavailable } from "../src/client.ts"
import { type ChatEvent, type Joined, type Member, type PresenceEvent, Together } from "../src/rpc.ts"

const tmp = mkdtempSync(join(tmpdir(), "together-e2e-"))
const password = randomBytes(24).toString("hex")
const redact = (text: string) => text.replaceAll(password, "<redacted>").replaceAll(tmp, "<tmp>")
const log = (line: string) => console.log(redact(line))

const home = join(tmp, "home")
const config = join(home, ".config")
const projA = join(tmp, "projA")
const projB = join(tmp, "projB")
for (const dir of [join(config, "opencode", "plugins"), projA, projB]) mkdirSync(dir, { recursive: true })
symlinkSync(resolve(import.meta.dir, ".."), join(config, "opencode", "plugins", "together"))

const port = await new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const address = probe.address()
    probe.close(() => done(typeof address === "object" && address ? address.port : 0))
  })
})
const url = `http://127.0.0.1:${port}`
const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: projA,
  env: {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    OPENCODE_PASSWORD: password,
  },
  stdio: ["ignore", "pipe", "pipe"],
})
let serverLog = ""
server.stdout.on("data", (chunk) => (serverLog += chunk))
server.stderr.on("data", (chunk) => (serverLog += chunk))

let failed = false
const unsubscribe: (() => void)[] = []
const check = (ok: boolean, what: string) => {
  log(`${ok ? "PASS" : "FAIL"}: ${what}`)
  if (!ok) failed = true
}

const client = () =>
  OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` } })

try {
  for (let i = 0; !serverLog.includes("listening"); i++) {
    if (i > 100) throw new Error(`server did not start: ${serverLog}`)
    await Bun.sleep(100)
  }
  log(`server: ${serverLog.trim()}`)

  const host = client()
  const session = await host.session.create({ location: { directory: projA } })
  await host.session.synthetic({ sessionID: session.id, text: "baseline note, not chat", resume: false })
  const at = { location: session.location }
  const sessionState = async () => {
    const res = await fetch(`${url}/api/session/${session.id}/message`, {
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
    })
    const body = (await res.json()) as { data: { id: string; type: string }[] }
    const messages = body.data.map((m) => `${m.id}:${m.type}`)
    const context = (await host.session.context({ sessionID: session.id })).map((m) => `${m.id}:${m.type}`)
    const inbox = (await host.session.inbox.list({ sessionID: session.id })).map((m) => `${m.id}:${m.type}`)
    return JSON.stringify({ messages, context, inbox })
  }
  await Bun.sleep(300)
  const before = await sessionState()

  const show = (m: Member) => `${m.icon} ${m.initial} ${m.name} (dark ${m.colour.dark}, light ${m.colour.light})`
  const person = async (name: string) => {
    const rpc = client().rpc(Together)
    const p = { name, rpc, roster: [] as Member[], heard: [] as string[], me: undefined as unknown as Joined }
    unsubscribe.push(
      rpc.events.on("presence", (e) => {
        const data = e.data as unknown as PresenceEvent
        if (data.room === session.id) p.roster = [...data.members]
      }),
      rpc.events.on("chat", (e) => {
        const data = e.data as unknown as ChatEvent
        if (data.room === session.id)
          p.heard.push(`${data.message.from.icon} ${data.message.from.name}: ${data.message.text}`)
      }),
    )
    await Bun.sleep(300)
    p.me = (await retryUnavailable(() => rpc.join({ room: session.id, name }, at))) as Joined
    return p
  }

  const ada = await person("Ada")
  const bo = await person("  Bo\u001b[31m  ")
  await Bun.sleep(500)
  log(`Ada's roster: ${ada.roster.map(show).join(" | ")}`)
  log(`Bo's roster:  ${bo.roster.map(show).join(" | ")}`)
  check(ada.roster.length === 2 && bo.roster.length === 2, "both clients see both members")
  check(new Set(ada.roster.map((m) => m.colour.dark)).size === 2, "each member has their own colour")
  check(
    bo.me.members.some((m) => m.name === "Bo"),
    "Bo's name was cleaned of the escape code and spaces",
  )

  const seat = (p: typeof ada) => ({ room: session.id, memberID: p.me.memberID, secret: p.me.secret })
  await ada.rpc.say({ ...seat(ada), text: "hi Bo, want to look at the failing test?" }, at)
  await bo.rpc.say({ ...seat(bo), text: "yes, I'm on it" }, at)
  const forged = await bo.rpc
    .say({ ...seat(ada), secret: "wrong", text: "pretending to be Ada" }, at)
    .catch((error: { type: string }) => error.type)
  await Bun.sleep(500)
  log(`Ada heard: ${JSON.stringify(ada.heard)}`)
  log(`Bo heard:  ${JSON.stringify(bo.heard)}`)
  log(`say with Ada's member id and a wrong secret: ${JSON.stringify(forged)}`)
  check(ada.heard.length === 2 && bo.heard.length === 2, "one chat message each way, heard by both")
  check(forged === "not_member", "a wrong secret is refused")
  const badRoom = await ada.rpc.snapshot({ room: "" }, at).then(
    () => "accepted",
    (error: { type: string }) => error.type,
  )
  check(badRoom === "rpc.invalid_input", `an empty room key is refused before the handler runs (${badRoom})`)

  const fromB = (await retryUnavailable(() =>
    client()
      .rpc(Together)
      .snapshot({ room: session.id }, { location: { directory: projB } }),
  )) as { members: Member[]; messages: unknown[] }
  log(
    `snapshot through a plugin instance in another directory: ${fromB.members.length} members, ${fromB.messages.length} messages`,
  )
  check(
    fromB.members.length === 2 && fromB.messages.length === 2,
    "another directory's plugin instance sees the same room",
  )

  await bo.rpc.leave(seat(bo), at)
  await Bun.sleep(500)
  log(`Ada's roster after Bo leaves: ${ada.roster.map(show).join(" | ")}`)
  check(ada.roster.length === 1, "leave removes Bo at once")

  const plugins = await host.plugin.list({ location: { directory: projA } })
  const together = plugins.data.find((plugin) => plugin.id === "together")
  log(`plugin: ${JSON.stringify({ features: together?.features, state: together?.state })}`)
  check(
    together?.state.status === "active" &&
      !!together.features.server &&
      !!together.features.tui &&
      !!together.features.gui,
    "OpenCode loads the server part and detects the TUI and Desktop parts",
  )

  const after = await sessionState()
  log(`session before: ${before}`)
  log(`session after:  ${after}`)
  check(before === after, "chat did not touch the session messages, inbox or model context")
  await host.session.remove({ sessionID: session.id })
} catch (error) {
  failed = true
  log(`ERROR: ${error instanceof Error ? error.stack : JSON.stringify(error)}`)
} finally {
  for (const off of unsubscribe) off()
  if (server.exitCode === null) {
    server.kill()
    await new Promise((done) => server.once("exit", done))
  }
  rmSync(tmp, { recursive: true, force: true })
}
log(failed ? "RESULT: FAIL" : "RESULT: PASS")
process.exit(failed ? 1 : 0)
