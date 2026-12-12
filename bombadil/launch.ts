// The program Bombadil drives: a throwaway `opencode serve` with this checkout as the config plugin
// `together`, one seeded session, and the terminal UI open on that session in this terminal.
//
// Temp HOME and XDG dirs, a random password, 127.0.0.1 on a free port. No model provider is enabled,
// so nothing typed here can reach a model. Server output goes to a log file in the temp folder, never
// to the terminal under test. When the terminal UI exits, or Bombadil stops this process, the server
// is stopped and the temp folder deleted. Set KEEP_TMP=1 to keep it for debugging.
//
// Set OTHERS=<n> to seat n more people in the room before the terminal UI opens, so a test can start with a crowded
// room. They are headless clients that keep their seats with heartbeats until this process ends.
//
// Usage: bun bombadil/launch.ts
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { OpenCode } from "@opencode/client"
import { BEAT_MS, type Credentials } from "../src/presence.ts"
import { type Joined, Together } from "../src/rpc.ts"

const tmp = mkdtempSync(join(tmpdir(), "together-bombadil-"))
const password = randomBytes(24).toString("hex")
const home = join(tmp, "home")
const config = join(home, ".config")
const project = join(tmp, "project")
const plugins = join(config, "opencode", "plugins")
for (const dir of [plugins, project]) mkdirSync(dir, { recursive: true })
symlinkSync(resolve(import.meta.dir, ".."), join(plugins, "together"))
writeFileSync(join(config, "opencode", "opencode.json"), JSON.stringify({ enabled_providers: [] }))

const env = {
  PATH: process.env.PATH,
  TERM: process.env.TERM,
  COLORTERM: process.env.COLORTERM,
  HOME: home,
  XDG_CONFIG_HOME: config,
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_STATE_HOME: join(home, ".local", "state"),
  XDG_CACHE_HOME: join(home, ".cache"),
  OPENCODE_PASSWORD: password,
}

const port = await new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const address = probe.address()
    probe.close(() => done(typeof address === "object" && address ? address.port : 0))
  })
})
const url = `http://127.0.0.1:${port}`
const log = openSync(join(tmp, "server.log"), "a")
const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: project,
  env,
  stdio: ["ignore", log, log],
})

let tui: ReturnType<typeof spawn> | undefined
let cleaned = false
const cleanup = () => {
  if (cleaned) return
  cleaned = true
  tui?.kill()
  server.kill()
  if (!process.env.KEEP_TMP) rmSync(tmp, { recursive: true, force: true })
}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => {
    cleanup()
    process.exit(1)
  })

try {
  const host = OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` } })
  const session = await retry(() => host.session.create({ location: { directory: project } }))
  // A shell command, not a prompt: it puts a line in the agent transcript without a model.
  await host.session.shell({ sessionID: session.id, command: "echo seeded transcript line" })
  const at = { location: session.location }
  const others = host.rpc(Together)
  for (let person = 1; person <= Number(process.env.OTHERS ?? 0); person++) {
    const joined = (await retry(() => others.join({ room: session.id, name: `Guest ${person}` }, at))) as Joined
    const seat: Credentials = { room: session.id, memberID: joined.memberID, secret: joined.secret }
    setInterval(() => void others.beat(seat, at).catch(() => undefined), BEAT_MS)
  }

  tui = spawn("opencode", ["--server", url, "--session", session.id], {
    cwd: project,
    env: { ...env, OPENCODE_TOGETHER_NAME: "Bombadil" },
    stdio: "inherit",
  })
  const code = await new Promise<number>((done) => tui?.once("exit", (exit) => done(exit ?? 1)))
  cleanup()
  process.exit(code)
} catch (error) {
  cleanup()
  console.error(error)
  process.exit(1)
}

// The server takes a moment to listen; the first calls are refused until it does.
async function retry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      if (attempt >= 100) throw error
      await Bun.sleep(100)
    }
  }
}
