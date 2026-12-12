import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { invite } from "../src/tui/invite.ts"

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
  if (!result) throw new Error("no invite")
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
    if (!result) throw new Error("no invite")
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
  expect(invite({ urls: [], code: "c0de", expiresInSeconds: 300 })).toBeUndefined()
})
