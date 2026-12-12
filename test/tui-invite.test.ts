import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { BAD_PUBLIC_URL, invite, REFUSED } from "../src/tui/invite.ts"

// The line runs in a real POSIX shell with real jq. curl and opencode are stubs that record what they got.
const dir = mkdtempSync(join(tmpdir(), "together-invite-test-"))
const stubs = join(dir, "bin")
const out = join(dir, "out")
const TOKEN = "tok_3cR3t-session-token"
const stub = (name: string, body: string) => {
  writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(stubs, name), 0o755)
}
spawnSync("mkdir", ["-p", stubs, out])
stub(
  "curl",
  `printf '%s\\0' "$@" > "$STUB_OUT/curl"
case "$STUB_CURL" in
  fail) echo "curl: (22) The requested URL returned error: 401" >&2; exit 22 ;;
  error) printf '{"_tag":"UnauthorizedError","message":"Pairing link expired or already used"}' ;;
  *) printf '{"token":"%s"}' "$STUB_TOKEN" ;;
esac`,
)
stub("opencode", `printf '%s\\0' "$@" > "$STUB_OUT/opencode"\nprintf '%s' "$OPENCODE_PASSWORD" > "$STUB_OUT/password"`)
// jq 1.6, still the packaged jq on some distributions, exits 0 on empty input where 1.7 exits 4.
const jq16 = join(dir, "jq16")
spawnSync("mkdir", ["-p", jq16])
const realJq = spawnSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).stdout.trim()
writeFileSync(join(jq16, "jq"), `#!/bin/sh\nin=$(cat)\n[ -z "$in" ] && exit 0\nprintf '%s' "$in" | ${realJq} "$@"\n`)
chmodSync(join(jq16, "jq"), 0o755)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const run = (line: string, options: { curl?: "fail" | "error"; path?: string } = {}) => {
  rmSync(out, { recursive: true, force: true })
  spawnSync("mkdir", ["-p", out])
  const result = spawnSync("/bin/sh", ["-c", line], {
    encoding: "utf8",
    env: {
      PATH: options.path ?? `${stubs}:${process.env.PATH}`,
      STUB_OUT: out,
      STUB_TOKEN: TOKEN,
      STUB_CURL: options.curl ?? "",
    },
  })
  const read = (name: string) => {
    try {
      return readFileSync(join(out, name), "utf8")
    } catch {
      return undefined
    }
  }
  const args = (name: string) => read(name)?.split("\0").slice(0, -1)
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    curl: args("curl"),
    opencode: args("opencode"),
    password: read("password"),
  }
}

const made = (input: Partial<Parameters<typeof invite>[0]> = {}) => {
  const result = invite({ urls: ["http://192.168.1.5:4096"], code: "c0de", expiresInSeconds: 300, ...input })
  if (result.kind !== "line") throw new Error(result.message)
  return result
}

test("the line redeems the link and opens the room with the token as the password", () => {
  const { line } = made({ sessionID: "ses_1" })
  const ran = run(line)
  expect(ran.status).toBe(0)
  expect(ran.curl?.at(-1)).toBe("http://192.168.1.5:4096/auth/connect/c0de")
  expect(ran.curl).toContain("accept: application/json")
  expect(ran.opencode).toEqual(["--server", "http://192.168.1.5:4096", "--session", "ses_1"])
  expect(ran.password).toBe(TOKEN)
})

test("without a session the line opens the server's home screen", () => {
  expect(run(made().line).opencode).toEqual(["--server", "http://192.168.1.5:4096"])
})

test("the token never appears in the line, the message or the joiner's terminal", () => {
  const { line, message } = made({ sessionID: "ses_1" })
  const ran = run(line)
  expect(ran.password).toBe(TOKEN)
  expect(line).not.toContain(TOKEN)
  expect(message).not.toContain(TOKEN)
  expect(ran.output).not.toContain(TOKEN)
})

test.each([
  ["a used or expired link", { curl: "fail" as const }],
  ["an error body", { curl: "error" as const }],
])("%s stops before OpenCode starts and says why", (_, options) => {
  const ran = run(made().line, options)
  expect(ran.status).toBe(1)
  expect(ran.opencode).toBeUndefined()
  expect(ran.output).toContain("Could not use this invite. It works once, within 5 minutes, and needs curl and jq.")
})

test("a used link stops before OpenCode starts with jq 1.6 too", () => {
  const ran = run(made().line, { curl: "fail", path: `${stubs}:${jq16}:${process.env.PATH}` })
  expect(ran.status).toBe(1)
  expect(ran.opencode).toBeUndefined()
  expect(ran.output).toContain("Could not use this invite.")
})

test("missing jq stops before OpenCode starts and says what is needed", () => {
  const ran = run(made().line, { path: stubs })
  expect(ran.status).toBe(1)
  expect(ran.opencode).toBeUndefined()
  expect(ran.output).toContain("needs curl and jq")
})

const BASES = [
  "http://127.0.0.1:4096",
  "http://[::1]:4096/",
  "https://pair.example.com/",
  "http://10.0.0.5:4096",
  "https://example.com/it's",
  "https://example.com/a b/$(echo no)",
]
// OpenCode's codes and session IDs are printable, so: any printable text, quotes and `$` included.
const word = gs.text({ minSize: 1, maxSize: 30, excludeCategories: ["Cc", "Cs"] })

test("the line is well formed for odd URLs, codes and session IDs", () =>
  hegel.test((tc) => {
    const base = tc.draw(gs.sampledFrom(BASES), "base")
    const code = tc.draw(word, "code")
    const sessionID = tc.draw(gs.booleans(), "in a session") ? tc.draw(word, "session") : undefined
    const result = invite({ urls: [base], code, expiresInSeconds: 300, sessionID })
    if (result.kind !== "line") throw new Error(result.message)
    const ran = run(result.line)
    expect(ran.status).toBe(0)
    expect(ran.curl?.at(-1)).toBe(`${new URL(base).origin}/auth/connect/${encodeURIComponent(code)}`)
    // The server's own URL goes to --server as reported.
    const server = base.replace(/\/+$/, "")
    expect(ran.opencode).toEqual(["--server", server, ...(sessionID === undefined ? [] : ["--session", sessionID])])
    expect(ran.password).toBe(TOKEN)
    expect(result.line).not.toContain("\n")
  }))

test("prefers an address a teammate can reach and names the others", () => {
  const { line, message } = made({
    urls: ["http://127.0.0.1:4096", "http://192.168.1.5:4096", "http://100.64.0.2:4096"],
  })
  expect(run(line).opencode?.[1]).toBe("http://192.168.1.5:4096")
  expect(message).toContain("replace it in both places with one of: http://100.64.0.2:4096.")
  expect(message).not.toContain("only listens on this machine")
  expect(message).toContain("plain HTTP")
})

test("an HTTPS address needs no plain-HTTP warning", () => {
  expect(made({ urls: ["https://pair.example.com"] }).message).not.toContain("plain HTTP")
})

test("a server that only listens on this machine says so", () => {
  expect(made({ urls: ["http://127.0.0.1:4096"] }).message).toContain("only listens on this machine")
})

test("the message warns about full access and names what the teammate needs", () => {
  const { message } = made({ expiresInSeconds: 600 })
  expect(message).toContain("same full access to this server as you")
  expect(message).toContain("curl, jq")
  expect(message).toContain("within the next 10 minutes")
})

test("a server with no URLs has nothing to invite to", () => {
  expect(invite({ urls: [], code: "c0de", expiresInSeconds: 300 })).toEqual({
    kind: "refused",
    message: "This server has no address to invite to.",
  })
})

const PLAIN_HTTP = "This address uses plain HTTP"
const tried = (urls: string[], insecure?: boolean) => invite({ urls, code: "c0de", expiresInSeconds: 300, insecure })

test.each([
  ["a private address", "http://10.0.0.5:4096", true],
  ["a link-local address", "http://169.254.10.20:4096", true],
  ["a Tailscale address", "http://100.101.102.103:4096", true],
  ["a unique-local IPv6 address", "http://[fd7a:115c:a1e0::1]:4096", true],
  ["a Tailscale name", "http://host.example.ts.net:4096", true],
  ["HTTPS on a public address", "https://203.0.113.5:4096", false],
  ["a loopback address", "http://127.0.0.1:4096", false],
])("%s gets a line, with or without --insecure, and nothing about the override", (_, url, plain) => {
  for (const insecure of [false, true]) {
    const result = tried([url], insecure)
    if (result.kind !== "line") throw new Error(result.message)
    expect(result.message).toContain(result.line)
    expect(result.message).not.toContain("--insecure")
    expect(result.message.includes(PLAIN_HTTP)).toBe(plain)
    expect(tried([url], !insecure)).toEqual(result)
  }
})

test.each([
  ["a public address", "http://203.0.113.5:4096"],
  ["another host name", "http://pair.example.com:4096"],
  ["a malformed address", "http://010.0.0.1:4096"],
])("%s over plain HTTP is refused, with no line and no code", (_, url) => {
  const result = tried([url])
  expect(result).toEqual({ kind: "refused", message: REFUSED })
  expect(result.message).not.toContain("c0de")
  expect(result.message).not.toContain(url)
})

test("the refusal says why, what to do instead and how to override", () => {
  expect(REFUSED).toContain("could cross the internet unencrypted")
  expect(REFUSED).toContain("https or on a private network such as Tailscale")
  expect(REFUSED).toContain("/invite --insecure")
  expect(REFUSED.split("\n")).toHaveLength(3)
})

test("--insecure on a public plain-HTTP address gives the line with the plain-HTTP warning", () => {
  const result = tried(["http://127.0.0.1:4096", "http://203.0.113.5:4096"], true)
  if (result.kind !== "line") throw new Error(result.message)
  expect(run(result.line).opencode).toEqual(["--server", "http://203.0.113.5:4096"])
  expect(result.message).toContain(PLAIN_HTTP)
  expect(result.message).not.toContain("only listens on this machine")
})

test("a safe address wins over one that needs --insecure, which is offered only with --insecure", () => {
  const urls = ["http://203.0.113.5:4096", "http://192.168.1.5:4096"]
  const plain = tried(urls)
  const forced = tried(urls, true)
  if (plain.kind !== "line" || forced.kind !== "line") throw new Error("no line")
  expect(run(plain.line).opencode?.[1]).toBe("http://192.168.1.5:4096")
  expect(plain.message).not.toContain("203.0.113.5")
  expect(run(forced.line).opencode?.[1]).toBe("http://192.168.1.5:4096")
  expect(forced.message).toContain("replace it in both places with one of: http://203.0.113.5:4096.")
})

test("an IPv6 link-local address is refused alone and ranks after a public one with --insecure", () => {
  const link = "http://[fe80::1]:4096"
  const global = "http://[2001:db8::1]:4096"
  const urls = ["http://[::1]:4096", link, global]
  expect(tried([link])).toEqual({ kind: "refused", message: REFUSED })
  expect(tried(urls)).toEqual({ kind: "refused", message: REFUSED })
  const forced = tried(urls, true)
  if (forced.kind !== "line") throw new Error(forced.message)
  expect(run(forced.line).opencode).toEqual(["--server", global])
  expect(forced.message).toContain(`replace it in both places with one of: ${link}.`)
  const only = tried([link], true)
  if (only.kind !== "line") throw new Error(only.message)
  expect(run(only.line).opencode).toEqual(["--server", link])
})

test("loopback plus a public plain-HTTP address is refused, since the loopback line works nowhere else", () => {
  expect(tried(["http://127.0.0.1:4096", "http://203.0.113.5:4096"]).kind).toBe("refused")
})

// OPENCODE_TOGETHER_PUBLIC_URL: the address of an https reverse proxy in front of the server.
const viaProxy = (publicUrl: string, insecure?: boolean, urls = ["http://203.0.113.5:4096"]) =>
  invite({ urls, publicUrl, code: "c0de", expiresInSeconds: 300, insecure })

test("an https public URL on a public host makes the line from its origin, with no plain-HTTP warning", () => {
  for (const publicUrl of ["https://opencode.example.com", "https://opencode.example.com/"]) {
    const result = viaProxy(publicUrl)
    if (result.kind !== "line") throw new Error(result.message)
    const ran = run(result.line)
    expect(ran.curl?.at(-1)).toBe("https://opencode.example.com/auth/connect/c0de")
    expect(ran.opencode).toEqual(["--server", "https://opencode.example.com"])
    expect(result.message).not.toContain(PLAIN_HTTP)
    expect(result.message).not.toContain("203.0.113.5")
  }
})

test("an https public URL keeps its port in the line", () => {
  const result = viaProxy("https://opencode.example.com:8443")
  if (result.kind !== "line") throw new Error(result.message)
  expect(run(result.line).curl?.at(-1)).toBe("https://opencode.example.com:8443/auth/connect/c0de")
})

test("an http public URL on a public host is refused, and --insecure gives the line with the plain-HTTP warning", () => {
  expect(viaProxy("http://203.0.113.9:8080", false, ["http://192.168.1.5:4096"])).toEqual({
    kind: "refused",
    message: REFUSED,
  })
  const forced = viaProxy("http://203.0.113.9:8080", true, ["http://192.168.1.5:4096"])
  if (forced.kind !== "line") throw new Error(forced.message)
  expect(run(forced.line).opencode).toEqual(["--server", "http://203.0.113.9:8080"])
  expect(forced.message).toContain(PLAIN_HTTP)
  expect(forced.message).not.toContain("192.168.1.5")
})

test("an http public URL on a private host gets the line with the plain-HTTP warning", () => {
  const result = viaProxy("http://host.example.ts.net")
  if (result.kind !== "line") throw new Error(result.message)
  expect(run(result.line).opencode).toEqual(["--server", "http://host.example.ts.net"])
  expect(result.message).toContain(PLAIN_HTTP)
})

test.each([undefined, "", "  "])("a public URL of %p leaves the invite as it was", (publicUrl) => {
  for (const urls of [["http://192.168.1.5:4096"], ["http://203.0.113.5:4096"], []]) {
    for (const insecure of [false, true]) {
      expect(invite({ urls, publicUrl, code: "c0de", expiresInSeconds: 300, insecure })).toEqual(
        invite({ urls, code: "c0de", expiresInSeconds: 300, insecure }),
      )
    }
  }
})

test.each([
  ["no scheme", "opencode.example.com"],
  ["another scheme", "ftp://opencode.example.com"],
  ["a websocket scheme", "wss://opencode.example.com"],
  ["credentials", "https://user:secret@opencode.example.com"],
  ["a path", "https://opencode.example.com/opencode"],
  ["a query", "https://opencode.example.com/?room=1"],
  ["a fragment", "https://opencode.example.com#top"],
  ["two trailing slashes", "https://opencode.example.com//"],
  ["no host", "https://"],
  ["a bad port", "https://opencode.example.com:99999"],
  ["a brace in the host", "https://opencode.example.com{"],
  ["an encoded brace in the host", "https://opencode.example.com%7B"],
  ["a space", "https://opencode example.com"],
  ["a backslash", "https://opencode.example.com\\evil"],
  ["not a URL", "yes"],
])("a public URL with %s is refused with a plain error, no line and no fallback", (_, publicUrl) => {
  for (const insecure of [false, true]) {
    expect(viaProxy(publicUrl, insecure, ["https://pair.example.com", "http://192.168.1.5:4096"])).toEqual({
      kind: "refused",
      message: BAD_PUBLIC_URL,
    })
  }
})

test("the bad public URL error names the setting and what it needs", () => {
  expect(BAD_PUBLIC_URL).toContain("OPENCODE_TOGETHER_PUBLIC_URL")
  expect(BAD_PUBLIC_URL).toContain("only a scheme, a host and an optional port")
  expect(BAD_PUBLIC_URL).toContain("no user name, password, path, query or #fragment")
  expect(BAD_PUBLIC_URL.split("\n")).toHaveLength(3)
})

test("the bad public URL error never echoes the value", () => {
  const publicUrl = "https://user:hunter2@opencode.example.com/secret-path"
  const result = viaProxy(publicUrl, false, ["https://pair.example.com"])
  expect(result.message).not.toContain("hunter2")
  expect(result.message).not.toContain("secret-path")
})

const SERVER_URLS = [
  "http://127.0.0.1:4096",
  "http://[::1]:4096",
  "http://192.168.1.5:4096",
  "http://100.64.0.2:4096",
  "http://host.example.ts.net:4096",
  "http://203.0.113.5:4096",
  "https://198.51.100.7:4096",
  "http://[2001:db8::1]:4096",
]
const label = gs.text({ minSize: 1, maxSize: 12, alphabet: "abcdefghijklmnopqrstuvwxyz0123456789" })

test("any https public URL is the one address in the line, whatever the server reports", () =>
  hegel.test((tc) => {
    const urls = tc.draw(gs.arrays(gs.sampledFrom(SERVER_URLS), { maxSize: 5 }), "server urls")
    const port = tc.draw(gs.booleans(), "has port")
      ? `:${tc.draw(gs.integers({ minValue: 1, maxValue: 65535 }), "port")}`
      : ""
    const publicUrl = `https://${tc.draw(label, "label")}.example.com${port}${tc.draw(gs.booleans(), "slash") ? "/" : ""}`
    const result = viaProxy(publicUrl, tc.draw(gs.booleans(), "insecure"), urls)
    if (result.kind !== "line") throw new Error(result.message)
    const origin = new URL(publicUrl).origin
    const ran = run(result.line)
    expect(ran.curl?.at(-1)).toBe(`${origin}/auth/connect/c0de`)
    expect(ran.opencode).toEqual(["--server", publicUrl.replace(/\/$/, "")])
    expect(result.message).not.toContain(PLAIN_HTTP)
    for (const url of urls) expect(result.message).not.toContain(new URL(url).host)
  }))
