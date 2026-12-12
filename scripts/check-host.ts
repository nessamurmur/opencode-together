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
async function joinRoom(line: string, name: string) {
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
  const guest = (await retryUnavailable(() => rpc.join({ room, name }, at))) as Snapshot
  assert(guest.members.some((member) => member.name === name))
  return {
    room,
    origin,
    snapshot: () => rpc.snapshot({ room }, at) as Promise<Snapshot>,
    bots: async () => ((await rpc.listBots({}, at)) as { bots: { id: string }[] }).bots,
    create: () => rpc.createBot({ name: "Reviewer", job: "Review changes" }, at) as Promise<{ id: string }>,
    remove: (id: string) => rpc.deleteBot({ id }, at),
  }
}

async function host() {
  const server = await startHost("127.0.0.1", home)
  cleanup.push(server.stop)
  return server
}

try {
  const original = await joinRoom((await host()).line, "Original")
  const bot = await original.create()
  const server = await host()
  const shared = await joinRoom(server.line, "Guest")
  const owner = await joinRoom(await server.pair(), "Host")
  assert(owner.room === shared.room && owner.origin === shared.origin)
  for (const client of [owner, shared]) {
    assert.deepEqual((await client.snapshot()).members.map((m) => m.name).sort(), ["Guest", "Host"])
  }
  console.log("PASS host and guest see each other using separate single-use links")
  assert.deepEqual(await shared.bots(), [])
  await shared.remove(bot.id)
  await shared.remove((await shared.create()).id)
  assert.deepEqual(
    (await original.bots()).map((b) => b.id),
    [bot.id],
  )
  console.log("PASS room bot changes leave the original bot list intact")
  assert(original.room !== shared.room && original.origin !== shared.origin)
  console.log("PASS two separate servers and sessions, one redemption each, both guests joined")
  await server.stop()
  await assert.rejects(fetch(shared.origin))
  assert((await original.snapshot()).members.length === 1)
  console.log("PASS stopping the room disconnects its guest and preserves the other pairing")
} finally {
  for (const stop of cleanup) await stop()
  rmSync(home, { recursive: true, force: true })
}
