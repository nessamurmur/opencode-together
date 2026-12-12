import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseInvite } from "../src/invite-link.ts"
import { BAD_PUBLIC_URL, type InviteInput, invite, LAN_WARNING, REFUSED } from "../src/tui/invite.ts"

const input = {
  urls: ["https://pair.example.com:4096"],
  code: "A".repeat(22),
  expiresInSeconds: 300,
  sessionID: "ses_room",
}

function made(overrides: Partial<InviteInput> = {}) {
  const result = invite({ ...input, ...overrides })
  if (result.kind !== "line") throw new Error(result.message)
  return result
}

test("the clipboard line and the manual copy in the dialog are the same one-use link", () => {
  const { line, message } = made()
  expect(parseInvite(line)).toEqual({ origin: input.urls[0], code: input.code, sessionID: input.sessionID })
  expect(message).toContain(line)
  expect(message).toContain("once within 5 minutes")
  expect(message).toContain("full server access")
  expect(line).not.toMatch(/\s/)
})

test("the terminal command redeems the Desktop code once and opens the same room", async () => {
  let attempts = 0
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== `/auth/connect/${input.code}`) return new Response(null, { status: 404 })
      if (++attempts > 1) return new Response(null, { status: 401 })
      return Response.json({ token: "fixture" })
    },
  })
  const origin = server.url.origin
  const { line, message, terminal } = made({ urls: [origin] })
  expect(parseInvite(line)).toEqual({ origin, code: input.code, sessionID: input.sessionID })
  const command = message.split("\n").find((line) => line.startsWith("("))
  if (!command) throw new Error("No terminal command in the invite dialog")
  expect(command).toBe(terminal)
  expect(command).toContain(line)

  const dir = mkdtempSync(join(tmpdir(), "invite-"))
  try {
    writeFileSync(
      join(dir, "opencode"),
      `#!/bin/sh
echo opened
[ "$OPENCODE_PASSWORD" = fixture ] && [ "$*" = "--server ${origin} --session ${input.sessionID}" ]`,
      { mode: 0o700 },
    )
    const run = async () => {
      const child = Bun.spawn(["sh", "-c", command], { env: { PATH: `${dir}:${process.env.PATH}` }, stderr: "ignore" })
      return { exit: await child.exited, output: await child.stdout.text() }
    }
    expect(await run()).toEqual({ exit: 0, output: "opened\n" })
    const reuse = await run()
    expect(reuse.exit).not.toBe(0)
    expect(reuse.output).toBe("")
    expect(attempts).toBe(2)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("a session, valid pairing code and usable server address are required", () => {
  for (const invalid of [{ sessionID: undefined }, { code: "bad" }, { urls: [] }]) {
    const result = invite({ ...input, ...invalid })
    expect(result.kind).toBe("refused")
    expect(result.message).not.toContain(input.code)
  }
})

test.each(["http://127.0.0.1:4096", "http://[::1]:4096"])("a local invite to %s warns the host", (url) => {
  expect(made({ urls: [url] }).summary).toContain("only on this machine")
})

test.each(["http://100.64.0.2:4096", "http://10.0.0.5:4096", "http://169.254.10.20:4096", "http://[fd00::1]:4096"])(
  "the host has to choose a trusted LAN before copying %s",
  (url) => {
    const urls = [url]
    const result = invite({ ...input, urls })
    expect(result.kind).toBe("lan")
    expect(result.message).toContain(LAN_WARNING)
    expect(result.message).toContain("/invite --insecure")
    expect(result.message).not.toContain(input.code)
    expect(parseInvite(made({ urls, insecure: true }).line)?.origin).toBe(url)
  },
)

test("a proxy replaces every server address and keeps its port", () => {
  const publicUrl = "https://pair.example.com:8443"
  const { line, message } = made({ publicUrl: ` ${publicUrl}/ ` })
  expect(parseInvite(line)?.origin).toBe(publicUrl)
  expect(message).not.toContain(input.urls[0])
  expect(made({ publicUrl: "  " })).toEqual(made())
})

test("a proxy cannot bypass the network choice", () => {
  expect(invite({ ...input, publicUrl: "http://100.64.example.com:4096" }).kind).toBe("refused")
  expect(invite({ ...input, publicUrl: "http://10.0.0.1" }).kind).toBe("lan")
  expect(invite({ ...input, publicUrl: "http://203.0.113.9", insecure: true })).toEqual({
    kind: "refused",
    message: REFUSED,
  })
})

test.each([
  "example.com",
  "ftp://example.com",
  "https://user:pass@example.com",
  "https://example.com/path",
  "https://example.com?key=value",
  "https://example.com#top",
  "https://example.com//",
  "https://",
  "https://example.com:99999",
  "https://example.com{",
  "https://example.com%7B",
  "https://example.com\\evil",
  "http://010.0.0.1:4096",
])("invalid proxy %s fails without echoing the setting or falling back", (publicUrl) => {
  expect(invite({ ...input, publicUrl, insecure: true })).toEqual({ kind: "refused", message: BAD_PUBLIC_URL })
})
