import { expect, test } from "bun:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hostChoices, startHost } from "../src/host.ts"
import { parseInvite } from "../src/invite-link.ts"

function fixture({ state = "Running", code = "", unavailable = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "funnel-"))
  const executable = (name: string, source: string) =>
    writeFileSync(join(dir, name), `#!${process.execPath}\n${source}`, { mode: 0o700 })
  executable(
    "opencode",
    `
    import { randomBytes } from "node:crypto"
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      websocket: { message(ws, data) { ws.send(data) } },
      fetch(req, server) {
        if (server.upgrade(req)) return
        if (req.url.endsWith("/session")) return Response.json({ data: { id: "ses_room" } })
        return Response.json({ code: "${code}" || randomBytes(16).toString("base64url") })
      }
    })
    console.log(JSON.stringify({ url: server.url.origin }))
    process.stdin.on("end", () => process.exit()).resume()
  `,
  )
  const log = join(dir, "argv")
  writeFileSync(log, "")
  if (state !== "missing") {
    executable(
      "tailscale",
      `
      import { appendFileSync } from "node:fs"
      const record = line => appendFileSync(import.meta.dir + "/argv", line + "\\n")
      record(process.argv.slice(2).join(" "))
      if (process.argv[2] === "status") {
        console.log(JSON.stringify({ BackendState: "${state}" }))
      } else {
        if (${unavailable}) process.exit(1)
        process.on("SIGINT", () => { record("SIGINT"); process.exit() })
        console.log("Available on the internet:")
        console.log("https://host.example.ts.net")
        setInterval(() => {}, 1000)
      }
    `,
    )
  }
  const path = process.env.PATH
  process.env.PATH = dir
  let room: Awaited<ReturnType<typeof startHost>> | undefined
  return {
    async host(funnel?: boolean) {
      room = await startHost("127.0.0.1", dir, undefined, funnel)
      return room
    },
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    async [Symbol.asyncDispose]() {
      process.env.PATH = path
      await room?.stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test.serial("hosting a room leaves Tailscale alone by default", async () => {
  await using fake = fixture()
  expect(hostChoices().findIndex((choice) => choice.kind === "Share beyond my network")).toBeGreaterThan(0)
  const room = await fake.host()
  expect(parseInvite(room.line)?.origin).toStartWith("http://127.0.0.1:")
  expect(room.funnel).toBeUndefined()
  await room.stop()
  expect(fake.calls()).toEqual([])
})

test.serial("a fresh Funnel invite keeps the same room", async () => {
  await using fake = fixture()
  const room = await fake.host(true)
  const first = parseInvite(room.line)
  const next = parseInvite(await room.inviteGuest())
  assert(first && next)
  expect(next.origin).toBe("https://host.example.ts.net:443")
  expect(next.sessionID).toBe(first.sessionID)
  expect(next.code).not.toBe(first.code)
  await room.funnel?.stop()
  await expect(room.inviteGuest()).rejects.toThrow(/Funnel/)
  expect(parseInvite(await room.pair())?.origin).toStartWith("http://127.0.0.1:")
})

test.serial("only the guest invite uses Funnel, and turning it off keeps the room open", async () => {
  await using fake = fixture({ code: "A".repeat(22) })
  const room = await fake.host(true)
  expect(parseInvite(room.line)).toEqual({
    origin: "https://host.example.ts.net:443",
    code: "A".repeat(22),
    sessionID: "ses_room",
  })
  const local = parseInvite(await room.pair())
  assert(local)
  expect(local.origin).toStartWith("http://127.0.0.1:")
  const calls = fake.calls()
  expect(calls).toEqual(["status --json", expect.stringMatching(/^funnel [0-9]+$/)])
  const port = calls[1].split(" ")[1]
  const guest = new WebSocket(`ws://127.0.0.1:${port}`)
  const disconnected = new Promise<void>((resolve) => {
    guest.onclose = () => resolve()
  })
  await new Promise<void>((resolve, reject) => {
    guest.onerror = () => reject(new Error("Guest connection failed"))
    guest.onopen = () => guest.send("connected")
    guest.onmessage = ({ data }) => {
      if (data === "connected") resolve()
    }
  })
  await room.funnel?.stop()
  await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow()
  await disconnected
  expect(room.funnel).toBeUndefined()
  expect(fake.calls()).toEqual([...calls, "SIGINT"])
  expect(parseInvite(await room.pair())?.origin).toBe(local.origin)
})

test.serial("Stop sharing closes the active Funnel and the server", async () => {
  await using fake = fixture()
  const room = await fake.host(true)
  const local = parseInvite(await room.pair())
  assert(local)
  await room.stop()
  expect(fake.calls().at(-1)).toBe("SIGINT")
  await expect(fetch(local.origin)).rejects.toThrow()
})

test.serial("a missing CLI gives the host an installation step", async () => {
  await using fake = fixture({ state: "missing" })
  await expect(fake.host(true)).rejects.toThrow(/install.*tailscale/i)
})

test.serial("a signed-out host gets a sign-in step without starting Funnel or logging in", async () => {
  await using fake = fixture({ state: "NeedsLogin" })
  await expect(fake.host(true)).rejects.toThrow(/sign in/i)
  expect(fake.calls()).toEqual(["status --json"])
})

test.serial("an invalid pairing code closes Funnel before returning an error", async () => {
  await using fake = fixture({ code: "invalid" })
  await expect(fake.host(true)).rejects.toThrow(/invite/i)
  expect(fake.calls().at(-1)).toBe("SIGINT")
})

test.serial("a failed Funnel never falls back to a local invite or resets other routes", async () => {
  await using fake = fixture({ unavailable: true })
  await expect(fake.host(true)).rejects.toThrow(/enable funnel/i)
  expect(fake.calls()).toEqual(["status --json", expect.stringMatching(/^funnel [0-9]+$/)])
})
