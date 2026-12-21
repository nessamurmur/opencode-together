import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inviteLink, parseInvite } from "../src/invite-link.ts"
import { runInvite } from "../src/tui/invite-command.ts"
import { joinCommand, openRoom } from "../src/tui/join.ts"

const code = "A".repeat(22)
const sessionID = "ses_room"

function link(origin: string) {
  const line = inviteLink({ origin, code, sessionID })
  if (!line) throw new Error("Invalid fixture")
  return line
}

function terminal(confirm: boolean | undefined) {
  const prompts: string[] = []
  const errors: string[] = []
  const events: string[] = []
  const command = joinCommand({
    renderer: {
      async suspend() {
        events.push("suspend")
      },
      async resume() {
        events.push("resume")
      },
    },
    ui: {
      dialog: {
        async confirm({ message }) {
          prompts.push(message)
          return confirm
        },
      },
      toast: {
        show({ message }) {
          errors.push(message)
          events.push("toast")
        },
      },
    },
  })
  return { prompts, errors, events, run: command.run }
}

const valid = link("https://pair.example.com:443")
test.each([
  undefined,
  "",
  "broken",
  valid.replace("pair.", "other."),
  valid.replace("ses_room", "ses_other"),
  `${valid}; echo`,
])("reject a missing, damaged or edited invite before asking to join (%#)", async (input) => {
  const term = terminal(false)
  await term.run(input)
  expect(term.prompts).toEqual([])
  expect(term.errors).toEqual(["Paste the complete invite link after /join."])
})

test.each([
  ["embedded newline", `${valid.slice(0, 40)}\n${valid.slice(40, 85)}\n${valid.slice(85)}`],
  ["embedded CRLF", `${valid.slice(0, 50)}\r\n${valid.slice(50, 95)}\r\n${valid.slice(95)}`],
  ["spaces and tabs around and inside", `  ${valid.slice(0, 35)} \t ${valid.slice(35, 80)}  \n\t ${valid.slice(80)}  `],
] as const)("parseInvite accepts wrapped links with %s", (_, wrapped) => {
  expect(parseInvite(wrapped)).toEqual({ origin: "https://pair.example.com:443", code, sessionID })
})

test.each([
  ["wrapped link with altered character", `${valid.slice(0, 40)}\n${valid.slice(40).replace("ses_room", "ses_other")}`],
  ["wrapped link with trailing text", `${valid.slice(0, 40)}\r\n${valid.slice(40)}\n--- end invite link ---`],
  ["wrapped link missing last character", `${valid.slice(0, 40)}\n${valid.slice(40, -1)}`],
  ["whitespace only", " \t\r\n "],
] as const)("parseInvite still rejects %s", (_, invalid) => {
  expect(parseInvite(invalid)).toBeUndefined()
})

test.each([
  ["newline", (raw: string) => `${raw.slice(0, 42)}\n${raw.slice(42, 88)}\n${raw.slice(88)}`],
  ["CRLF", (raw: string) => `${raw.slice(0, 48)}\r\n${raw.slice(48)}`],
  ["spaces and tabs", (raw: string) => ` ${raw.slice(0, 30)} \t ${raw.slice(30, 75)} \n ${raw.slice(75)} `],
] as const)("/join accepts a wrapped invite with %s and connects to the room", async (_, wrap) => {
  const requests: string[] = []
  await using server = host((req) => {
    const path = new URL(req.url).pathname
    requests.push(path)
    if (path === `/auth/connect/${code}`) return Response.json({ token: "fixture" })
    if (path === `/api/session/${sessionID}`) return Response.json({ data: { id: sessionID } })
    return new Response(null, { status: 404 })
  })
  const dir = mkdtempSync(join(tmpdir(), "join-wrap-"))
  const prevPath = process.env.PATH
  const prevState = process.env.XDG_STATE_HOME
  try {
    writeFileSync(
      join(dir, "opencode"),
      `#!/bin/sh
[ "$OPENCODE_PASSWORD" = fixture ] || exit 2
printf '%s\\n' "$@" > "$PATH/args"
`,
      { mode: 0o700 },
    )
    process.env.PATH = dir
    process.env.XDG_STATE_HOME = dir
    const term = terminal(true)
    await term.run(wrap(link(server.url.origin)))
    expect(term.errors).toEqual([])
    expect(term.prompts).toHaveLength(1)
    expect(term.prompts[0]).toContain(server.url.origin)
    expect(requests).toEqual([`/auth/connect/${code}`, `/api/session/${sessionID}`])
    expect(readFileSync(join(dir, "args"), "utf8").trim().split("\n")).toEqual([
      "--server",
      server.url.origin,
      "--session",
      sessionID,
    ])
  } finally {
    process.env.PATH = prevPath
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    rmSync(dir, { recursive: true, force: true })
  }
})

test("/join rejects a wrapped invite whose checksum or contents are damaged", async () => {
  const term = terminal(true)
  await term.run(`${valid.slice(0, 42)}\n${valid.slice(42).replace("ses_room", "ses_other")}`)
  expect(term.prompts).toEqual([])
  expect(term.errors).toEqual(["Paste the complete invite link after /join."])
})

test("a public HTTP host needs a different invite", async () => {
  const term = terminal(false)
  await term.run(link("http://203.0.113.1:4096"))
  expect(term.prompts).toEqual([])
  expect(term.errors).toEqual(["Ask the host for a tailnet, trusted LAN, or HTTPS invite."])
})

test("the LAN warning shows the destination without the code", async () => {
  const term = terminal(false)
  const origin = "http://192.168.1.2:4096"
  await term.run(link(origin))
  expect(term.prompts[0]).toContain(origin)
  expect(term.prompts[0]).toContain("trusted LAN")
  expect(term.prompts[0]).not.toContain(code)
  expect(term.events).toEqual([])
})

function host(reply: (request: Request) => Response) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: reply })
}

test("Esc cancels before the code is spent and leaves the terminal alone", async () => {
  let calls = 0
  await using server = host(() => {
    calls++
    return new Response(null, { status: 401 })
  })
  const term = terminal(undefined)
  await term.run(link(server.url.origin))
  expect(term.prompts).toHaveLength(1)
  expect(term.events).toEqual([])
  expect(calls).toBe(0)
})

const checkHost = "Check the server address with the host and ask for a new invite."
const missing = "Ask the host for a new invite to an open session."
test.each([
  ["expired code", 401, "This invite expired or was already used, so ask the host for a new one."],
  ["wrong server", 404, checkHost],
  ["unusable credential", 200, checkHost],
] as const)("%s gives one instruction without repeating the response", async (_, status, message) => {
  await using server = host(() => Response.json({ token: "", detail: valid }, { status }))
  const term = terminal(true)
  await term.run(link(server.url.origin))
  expect(term.errors).toEqual([message])
  expect(term.events).toEqual(["toast"])
})

test.each(["pair", "session"])("never follow a redirect during %s", async (step) => {
  let calls = 0
  await using other = host(() => {
    calls++
    return Response.json({})
  })
  await using server = host((req) =>
    step === "session" && new URL(req.url).pathname.startsWith("/auth/")
      ? Response.json({ token: "fixture" })
      : Response.redirect(other.url.href, 307),
  )
  const term = terminal(true)
  await term.run(link(server.url.origin))
  expect(term.errors).toEqual([checkHost])
  expect(calls).toBe(0)
})

test.each([404, 200])("a missing or different session never starts OpenCode (%i)", async (status) => {
  await using server = host((req) =>
    new URL(req.url).pathname.startsWith("/auth/")
      ? Response.json({ token: "fixture" })
      : Response.json({ data: { id: "ses_other" } }, { status }),
  )
  const term = terminal(true)
  await term.run(link(server.url.origin))
  expect(term.errors).toEqual([missing])
  expect(term.events).toEqual(["toast"])
})

test.each(["exit 0", "exit 1", "kill -INT $$", "missing"])(
  "restore the terminal after the child (%s)",
  async (action) => {
    const requests: string[] = []
    const freshCode = `${"B".repeat(21)}A`
    await using server = host((req) => {
      const path = new URL(req.url).pathname
      requests.push(path)
      if (
        [`/auth/connect/${code}`, `/auth/connect/${freshCode}`].includes(path) &&
        req.headers.get("accept") === "application/json"
      )
        return Response.json({ token: "fixture" })
      if (
        path === `/api/session/${sessionID}` &&
        req.headers.get("authorization") === `Basic ${btoa("opencode:fixture")}`
      )
        return Response.json({ data: { id: sessionID } })
      return new Response(null, { status: 403 })
    })
    const dir = mkdtempSync(join(tmpdir(), "join-"))
    const path = process.env.PATH
    const state = process.env.XDG_STATE_HOME
    const password = process.env.OPENCODE_PASSWORD
    try {
      if (action !== "missing")
        writeFileSync(
          join(dir, "opencode"),
          `#!/bin/sh
[ "$OPENCODE_PASSWORD" = fixture ] || exit 2
printf '%s\\n' "$@" > "$PATH/args"
printf '%s\\n' "$XDG_STATE_HOME" >> "$PATH/states"
${action}
`,
          { mode: 0o700 },
        )
      process.env.PATH = dir
      process.env.XDG_STATE_HOME = dir
      const term = terminal(true)
      const line = link(server.url.origin)
      await Promise.all([term.run(line), term.run(line)])
      expect(requests).toEqual([`/auth/connect/${code}`, `/api/session/${sessionID}`])
      if (action !== "missing") {
        expect(readFileSync(join(dir, "args"), "utf8").trim().split("\n")).toEqual([
          "--server",
          server.url.origin,
          "--session",
          sessionID,
        ])
      }
      expect(process.env.OPENCODE_PASSWORD === password).toBe(true)
      expect(process.env.XDG_STATE_HOME).toBe(dir)
      if (action === "exit 1" || action === "missing") {
        expect(term.events).toEqual(["suspend", "resume", "toast"])
        expect(term.errors).toEqual(["Check that OpenCode is installed and ask the host for a new invite."])
      } else expect(term.events).toEqual(["suspend", "resume"])
      if (action === "exit 0") {
        const next = inviteLink({ origin: server.url.origin, code: freshCode, sessionID })
        await term.run(next)
        const [first, second] = readFileSync(join(dir, "states"), "utf8").trim().split("\n")
        expect(first).toStartWith(`${dir}/`)
        expect(second).toBe(first)
      }
    } finally {
      process.env.PATH = path
      if (state === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = state
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test("joining room B from a Funnel-hosted terminal clears OPENCODE_TOGETHER_PUBLIC_URL so /invite uses B's address", async () => {
  await using serverB = host((req) => {
    const path = new URL(req.url).pathname
    if (path === `/auth/connect/${code}`) return Response.json({ token: "fixture-b" })
    if (path === `/api/session/${sessionID}`) return Response.json({ data: { id: sessionID } })
    return new Response(null, { status: 404 })
  })
  const prevPublicUrl = process.env.OPENCODE_TOGETHER_PUBLIC_URL
  process.env.OPENCODE_TOGETHER_PUBLIC_URL = "https://room-a.example.ts.net"
  let childEnv: Record<string, string | undefined> | undefined
  let childArgs: string[] = []
  try {
    const result = await openRoom(
      { async suspend() {}, async resume() {} },
      { origin: serverB.url.origin, code, sessionID },
      {
        spawn: (cmd, { env }) => {
          childArgs = [...cmd]
          childEnv = env
          return { exited: Promise.resolve(0), signalCode: null }
        },
      },
    )
    expect(result).toBe("ok")
    expect(childEnv?.OPENCODE_TOGETHER_PUBLIC_URL).toBeUndefined()

    const copied: string[] = []
    await runInvite(
      {
        client: {
          server: {
            async info() {
              return { urls: ["http://192.168.1.30:4096"] } as never
            },
            async pair() {
              return { code, expires_in: 300 } as never
            },
          },
        },
        renderer: {
          copyToClipboardOSC52(text: string) {
            copied.push(text)
            return true
          },
        },
        ui: {
          dialog: {
            async confirm() {
              return true
            },
            async alert() {},
            set() {},
          },
          router: { current: () => ({ type: "session", sessionID }) },
          toast: { show() {} },
        },
      },
      { argv: childArgs, env: childEnv },
    )
    expect(parseInvite(copied[0] ?? "")).toEqual({
      origin: "http://192.168.1.30:4096",
      code,
      sessionID,
    })
  } finally {
    if (prevPublicUrl === undefined) delete process.env.OPENCODE_TOGETHER_PUBLIC_URL
    else process.env.OPENCODE_TOGETHER_PUBLIC_URL = prevPublicUrl
  }
})

test.each([
  { label: "host with unset name", namespace: "host", envName: undefined, expected: "Host" },
  { label: "host with empty name", namespace: "host", envName: "", expected: "Host" },
  { label: "host with whitespace name", namespace: "host", envName: "   ", expected: "Host" },
  { label: "host with configured name", namespace: "host", envName: "Alice", expected: "Alice" },
  { label: "guest without namespace and unset name", namespace: undefined, envName: undefined, expected: undefined },
  { label: "guest with other namespace and unset name", namespace: "guest", envName: undefined, expected: undefined },
  { label: "guest without namespace and configured name", namespace: undefined, envName: "Bob", expected: "Bob" },
  { label: "guest with other namespace and configured name", namespace: "guest", envName: "Bob", expected: "Bob" },
])("openRoom labels the hosted child Host for $label", async ({ namespace, envName, expected }) => {
  await using server = host((req) => {
    const path = new URL(req.url).pathname
    if (path === `/auth/connect/${code}`) return Response.json({ token: "fixture" })
    if (path === `/api/session/${sessionID}`) return Response.json({ data: { id: sessionID } })
    return new Response(null, { status: 404 })
  })
  const prevName = process.env.OPENCODE_TOGETHER_NAME
  let childName: string | undefined
  let childLabel: string | undefined
  try {
    if (envName === undefined) delete process.env.OPENCODE_TOGETHER_NAME
    else process.env.OPENCODE_TOGETHER_NAME = envName

    const result = await openRoom(
      { async suspend() {}, async resume() {} },
      { origin: server.url.origin, code, sessionID },
      {
        namespace,
        spawn: (_cmd, { env }) => {
          childName = env.OPENCODE_TOGETHER_NAME
          childLabel = env.OPENCODE_TOGETHER_HOST_LABEL
          return { exited: Promise.resolve(0), signalCode: null }
        },
      },
    )
    expect(result).toBe("ok")
    expect(childName).toBe(envName)
    expect(childLabel).toBe(expected === "Host" ? "Host" : undefined)
    expect(process.env.OPENCODE_TOGETHER_NAME).toBe(envName)
  } finally {
    if (prevName === undefined) delete process.env.OPENCODE_TOGETHER_NAME
    else process.env.OPENCODE_TOGETHER_NAME = prevName
  }
})

test("a guest room opened from an unnamed hosted room does not carry the Host label, and keeps a configured name", async () => {
  await using server = host((req) => {
    const path = new URL(req.url).pathname
    if (path === "/auth/connect/" + code) return Response.json({ token: "fixture" })
    if (path === "/api/session/" + sessionID) return Response.json({ data: { id: sessionID } })
    return new Response(null, { status: 404 })
  })
  const prevName = process.env.OPENCODE_TOGETHER_NAME
  const prevLabel = process.env.OPENCODE_TOGETHER_HOST_LABEL
  try {
    for (const configured of [undefined, "Alice"]) {
      if (configured === undefined) delete process.env.OPENCODE_TOGETHER_NAME
      else process.env.OPENCODE_TOGETHER_NAME = configured
      // The hosted terminal of an unnamed host runs with the generated label.
      process.env.OPENCODE_TOGETHER_HOST_LABEL = "Host"
      let child: Record<string, string | undefined> = {}
      const result = await openRoom(
        { async suspend() {}, async resume() {} },
        { origin: server.url.origin, code, sessionID },
        {
          spawn: (_cmd, { env }) => {
            child = { name: env.OPENCODE_TOGETHER_NAME, label: env.OPENCODE_TOGETHER_HOST_LABEL }
            return { exited: Promise.resolve(0), signalCode: null }
          },
        },
      )
      expect(result).toBe("ok")
      expect(child).toEqual({ name: configured, label: undefined })
    }
  } finally {
    if (prevName === undefined) delete process.env.OPENCODE_TOGETHER_NAME
    else process.env.OPENCODE_TOGETHER_NAME = prevName
    if (prevLabel === undefined) delete process.env.OPENCODE_TOGETHER_HOST_LABEL
    else process.env.OPENCODE_TOGETHER_HOST_LABEL = prevLabel
  }
})
