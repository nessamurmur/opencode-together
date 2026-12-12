import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { OpenCode } from "@opencode/client"
import { retryUnavailable } from "../src/client.ts"
import { startHost } from "../src/host.ts"
import { parseInvite } from "../src/invite-link.ts"
import { type Snapshot, Together } from "../src/rpc.ts"

const home = mkdtempSync(join(tmpdir(), "together-host-"))
const plugins = join(home, "config", "opencode", "plugins")
mkdirSync(plugins, { recursive: true })
symlinkSync(resolve(import.meta.dir, ".."), join(plugins, "together"))
process.env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_STATE_HOME: join(home, "state"),
  XDG_CACHE_HOME: join(home, "cache"),
  OPENCODE_DISABLE_MODELS_FETCH: "true",
}

const cleanup: (() => Promise<void>)[] = []
async function joinRoom() {
  const { line, stop } = await startHost("127.0.0.1", home)
  cleanup.push(stop)
  const invite = parseInvite(line)
  assert(invite)
  const { origin, code, sessionID: room } = invite
  assert((await fetch(`${origin}/api/info`)).status === 401)
  const redeem = () => fetch(`${origin}/auth/connect/${code}`)
  const response = await redeem()
  assert(response.ok)
  const { token } = (await response.json()) as { token: string }
  assert(token && !line.includes(token))
  assert((await redeem()).status === 401)
  const client = OpenCode.make({
    baseUrl: origin,
    headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` },
  })
  const session = await client.session.get({ sessionID: room })
  assert(session.id === room && session.location.directory === home)
  const rpc = client.rpc(Together)
  const at = { location: session.location }
  const guest = (await retryUnavailable(() => rpc.join({ room, name: "Guest" }, at))) as Snapshot
  assert(guest.members.length === 1)
  return { room, stop, snapshot: () => rpc.snapshot({ room }, at) as Promise<Snapshot>, origin }
}

try {
  const original = await joinRoom()
  const shared = await joinRoom()
  assert(original.room !== shared.room && original.origin !== shared.origin)
  console.log("PASS two separate servers and sessions, one redemption each, both guests joined")
  await shared.stop()
  await assert.rejects(fetch(shared.origin))
  assert((await original.snapshot()).members.length === 1)
  console.log("PASS stopping the room disconnects its guest and preserves the other pairing")
} finally {
  for (const stop of cleanup) await stop()
  rmSync(home, { recursive: true, force: true })
}
