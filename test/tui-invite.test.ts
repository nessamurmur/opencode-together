import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseInvite } from "../src/invite-link.ts"
import {
  BAD_PUBLIC_URL,
  COPY_REQUESTED,
  COPY_UNAVAILABLE,
  INVITE_LINK_END,
  INVITE_LINK_START,
  type InviteInput,
  invite,
  LAN_WARNING,
  REFUSED,
} from "../src/tui/invite.ts"
import { type InviteContext, runInvite } from "../src/tui/invite-command.ts"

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
    expect(result.message).toBe(LAN_WARNING)
    expect(result.message).not.toContain("/invite --insecure")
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

function inviteHarness(options: {
  urls: readonly string[]
  confirm?: boolean | undefined
  route?: { readonly type: "home" } | { readonly type: "session"; readonly sessionID: string }
  code?: string
  copyResult?: boolean
}) {
  const confirms: { title: string; message: string }[] = []
  const alerts: { title: string; message: string }[] = []
  const toasts: { message: string; variant?: string }[] = []
  const copied: string[] = []
  const ctx: InviteContext = {
    client: {
      server: {
        async info() {
          return { urls: [...options.urls] } as never
        },
        async pair() {
          return { code: options.code ?? input.code, expires_in: 300 } as never
        },
      },
    },
    renderer: {
      copyToClipboardOSC52(text: string) {
        copied.push(text)
        return options.copyResult ?? true
      },
    },
    ui: {
      dialog: {
        async confirm(prompt) {
          confirms.push({ title: prompt.title, message: prompt.message })
          return options.confirm
        },
        async alert(prompt) {
          alerts.push(prompt)
        },
        set() {},
      },
      router: {
        current: () => options.route ?? { type: "session", sessionID: "ses_hosted" },
      },
      toast: {
        show(toast) {
          toasts.push(toast)
        },
      },
    },
  }
  return { ctx, confirms, alerts, toasts, copied }
}

test("plain-HTTP /invite confirms with a dialog; confirming shows the link and declining shows and copies nothing", async () => {
  const lanUrl = "http://192.168.1.20:41234"
  const declined = inviteHarness({ urls: [lanUrl], confirm: false })
  await runInvite(declined.ctx, { argv: ["opencode", "--server", lanUrl, "--session", "ses_hosted"], env: {} })
  expect(declined.confirms).toEqual([{ title: "Trust this network?", message: LAN_WARNING }])
  expect(declined.alerts).toEqual([])
  expect(declined.copied).toEqual([])
  expect(declined.toasts).toEqual([])

  const escaped = inviteHarness({ urls: [lanUrl], confirm: undefined })
  await runInvite(escaped.ctx, { argv: ["opencode", "--server", lanUrl, "--session", "ses_hosted"], env: {} })
  expect(escaped.alerts).toEqual([])
  expect(escaped.copied).toEqual([])

  const confirmed = inviteHarness({ urls: [lanUrl], confirm: true })
  await runInvite(confirmed.ctx, { argv: ["opencode", "--server", lanUrl, "--session", "ses_hosted"], env: {} })
  expect(confirmed.confirms).toEqual([{ title: "Trust this network?", message: LAN_WARNING }])
  expect(confirmed.copied).toHaveLength(1)
  expect(parseInvite(confirmed.copied[0])).toEqual({ origin: lanUrl, code: input.code, sessionID: "ses_hosted" })
  expect(confirmed.alerts).toHaveLength(1)
  expect(confirmed.alerts[0].title).toBe("Invite a teammate")
  expect(confirmed.alerts[0].message).toContain(confirmed.copied[0])
  expect(confirmed.alerts[0].message).not.toContain("only on this machine")
})

test("/invite --insecure skips the confirmation dialog as a shortcut", async () => {
  const lanUrl = "http://192.168.1.20:41234"
  const harness = inviteHarness({ urls: [lanUrl], confirm: false })
  await runInvite(harness.ctx, {
    insecure: true,
    argv: ["opencode", "--server", lanUrl, "--session", "ses_hosted"],
    env: {},
  })
  expect(harness.confirms).toEqual([])
  expect(harness.copied).toHaveLength(1)
  expect(parseInvite(harness.copied[0])?.origin).toBe(lanUrl)
  expect(harness.alerts).toHaveLength(1)
})

test("/invite inside a hosted room reuses the room's network via advertised URLs, --server, or Funnel public URL", async () => {
  const lanUrl = "http://192.168.1.25:45123"
  // Even if server.info() only reports loopback, --server carries the hosted LAN origin.
  const viaServerArg = inviteHarness({ urls: ["http://127.0.0.1:45123"], confirm: true })
  await runInvite(viaServerArg.ctx, {
    argv: ["opencode", "--server", lanUrl, "--session", "ses_hosted"],
    env: {},
  })
  expect(parseInvite(viaServerArg.copied[0])?.origin).toBe(lanUrl)
  expect(viaServerArg.alerts[0].message).not.toContain("only on this machine")

  // Inside a Funnel-hosted room, OPENCODE_TOGETHER_PUBLIC_URL gives the HTTPS Funnel link without a LAN prompt.
  const funnelUrl = "https://host.example.ts.net"
  const funnel = inviteHarness({ urls: ["http://127.0.0.1:45123"], confirm: false })
  await runInvite(funnel.ctx, {
    argv: ["opencode", "--server", "http://127.0.0.1:45123", "--session", "ses_hosted"],
    env: { OPENCODE_TOGETHER_PUBLIC_URL: funnelUrl },
  })
  expect(funnel.confirms).toEqual([])
  expect(parseInvite(funnel.copied[0])?.origin).toBe(`${funnelUrl}:443`)
  expect(funnel.alerts[0].message).not.toContain("only on this machine")

  // Inside a local-only hosted room, loopback is kept with the local-only notice.
  const local = inviteHarness({ urls: ["http://127.0.0.1:45123"], confirm: false })
  await runInvite(local.ctx, {
    argv: ["opencode", "--server", "http://127.0.0.1:45123", "--session", "ses_hosted"],
    env: {},
  })
  expect(local.confirms).toEqual([])
  expect(parseInvite(local.copied[0])?.origin).toBe("http://127.0.0.1:45123")
  expect(local.alerts[0].message).toContain("only on this machine")
})

test("/invite without a hosted room keeps existing behavior on local sessions and home screen", async () => {
  const local = inviteHarness({ urls: ["http://127.0.0.1:4096"], route: { type: "session", sessionID: "ses_local" } })
  await runInvite(local.ctx, { argv: ["opencode"], env: {} })
  expect(local.confirms).toEqual([])
  expect(parseInvite(local.copied[0])).toEqual({
    origin: "http://127.0.0.1:4096",
    code: input.code,
    sessionID: "ses_local",
  })
  expect(local.alerts[0].message).toContain("only on this machine")

  const home = inviteHarness({ urls: ["http://127.0.0.1:4096"], route: { type: "home" } })
  await runInvite(home.ctx, { argv: ["opencode"], env: {} })
  expect(home.copied).toEqual([])
  expect(home.alerts[0].message).toContain("Open a session before you invite someone.")
  expect(home.alerts[0].message).not.toContain(COPY_REQUESTED)
  expect(home.alerts[0].message).not.toContain(COPY_UNAVAILABLE)
})

test.each([
  { copyResult: true, expectedNote: COPY_REQUESTED },
  { copyResult: false, expectedNote: COPY_UNAVAILABLE },
] as const)(
  "/invite gives honest copy feedback and delimits the Desktop link when OSC 52 returns $copyResult",
  async ({ copyResult, expectedNote }) => {
    const harness = inviteHarness({
      urls: [input.urls[0]],
      route: { type: "session", sessionID: input.sessionID },
      copyResult,
    })
    await runInvite(harness.ctx, { argv: ["opencode"], env: {} })
    expect(harness.copied).toHaveLength(1)
    const link = harness.copied[0]
    const message = harness.alerts[0]?.message ?? ""
    expect(message).toContain(expectedNote)
    expect(message).not.toMatch(/\bcopied\b/i)
    expect(message).not.toContain("on your clipboard")

    const lines = message.split("\n")
    const start = lines.indexOf(INVITE_LINK_START)
    const end = lines.indexOf(INVITE_LINK_END)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBe(start + 2)
    expect(lines[start + 1]).toBe(link)
    expect(message.indexOf(expectedNote)).toBeLessThan(message.indexOf(INVITE_LINK_START))

    const terminalHeading = lines.indexOf("Terminal (copy as one line)")
    expect(terminalHeading).toBeGreaterThan(end)
    expect(lines[terminalHeading + 1]).toStartWith(`(link='${link}'`)
  },
)
