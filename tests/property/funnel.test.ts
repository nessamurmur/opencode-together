import { expect, test } from "bun:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { startHost } from "../../src/host.ts"
import { inviteLink, parseInvite } from "../../src/invite-link.ts"

const opencode = Bun.which("opencode")

// The unit-test job has no OpenCode CLI. Keep the same HTTP contract there.
const fixture = `
  const codes = new Map()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/api/session") return Response.json({ data: { id: "ses_room" } })
    if (path === "/api/pair") {
      const code = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url")
      codes.set(code, Date.now() + 300000)
      return Response.json({ code })
    }
    const code = path.slice("/auth/connect/".length)
    const accepted = codes.get(code) > Date.now() && codes.delete(code)
    return new Response(null, { status: accepted ? 200 : 401 })
  }})
  console.log(JSON.stringify({ url: server.url.origin }))
  process.stdin.resume().on("end", () => process.exit())
`

test(`Funnel invites work only once before five minutes (${opencode ? "OpenCode" : "pairing fixture"})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pairing-"))
  const plugins = join(dir, "opencode", "plugins")
  const tick = (now: number) => {
    writeFileSync(join(dir, "next"), String(now))
    renameSync(join(dir, "next"), join(dir, "now"))
  }
  const clock = `
    import { readFileSync, writeFileSync } from "node:fs"
    const dir = process.env.XDG_CONFIG_HOME
    Date.now = () => Number(readFileSync(dir + "/now"))
    writeFileSync(dir + "/ready", "")
    export default { id: "clock", async setup() {} }
  `
  const now = Date.now()
  tick(now)
  mkdirSync(plugins, { recursive: true })
  writeFileSync(join(plugins, "clock.js"), clock)
  const cli = opencode ? [opencode] : [process.execPath, "-e", clock + fixture]
  const room = await startHost("127.0.0.1", dir, ["env", `HOME=${dir}`, `XDG_CONFIG_HOME=${dir}`, ...cli])
  try {
    for (let i = 0; i < 250 && !existsSync(join(dir, "ready")); i++) await Bun.sleep(20)
    expect(existsSync(join(dir, "ready"))).toBe(true)
    await hegel.testAsync(async (tc) => {
      const age = gs.oneOf(gs.integers({ minValue: 0, maxValue: 600000 }), gs.sampledFrom([299999, 300000]))
      const attempts = tc.draw(gs.arrays(age, { minSize: 1, maxSize: 5 }), "attemptsMs").toSorted((a, b) => a - b)
      tick(now)
      const local = parseInvite(await room.pair())
      assert(local)
      const line = inviteLink({ ...local, origin: "https://host.example.ts.net" })
      assert(line)
      const url = new URL(new URL(line).hash.slice(1))
      expect(url.origin).toBe("https://host.example.ts.net")
      for (const [index, elapsed] of attempts.entries()) {
        tick(now + elapsed)
        // Forward the public URL's path and query to the room without exposing it.
        const response = await fetch(new URL(url.pathname + url.search, local.origin))
        await response.body?.cancel()
        expect(response.status).toBe(index === 0 && elapsed < 300000 ? 200 : 401)
      }
    })
  } finally {
    await room.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)
