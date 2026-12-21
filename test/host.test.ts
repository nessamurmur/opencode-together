import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin/tui"
import { createRoot } from "solid-js"
import { funnelLabel } from "../src/funnel.ts"
import { networks, startHost, warning } from "../src/host.ts"
import { inviteLink, parseInvite } from "../src/invite-link.ts"
import {
  HOST_SELF_JOIN_NOTE,
  type HostChoice,
  type HostDeps,
  type HostedRoom,
  type HostMenuOption,
  hostMenuOptions,
  registerHost,
} from "../src/tui/host.tsx"
import { COPY_REQUESTED, COPY_UNAVAILABLE, INVITE_LINK_END, INVITE_LINK_START } from "../src/tui/invite.ts"
import { type HostedInviteResult, type InviteContext, runInvite } from "../src/tui/invite-command.ts"
import { openRoom, type SpawnRoom } from "../src/tui/join.ts"

test("carrier-grade NAT alone does not identify a tailnet", () => {
  const v4 = { address: "100.64.0.1", family: "IPv4", internal: false }
  const v6 = { address: "fd7a:115c:a1e0::1", family: "IPv6", internal: false }
  expect(networks({ mobile: [v4] })).toEqual([{ kind: "This machine only", address: "127.0.0.1" }])
  expect(networks({ utun: [v4, v6] })[0]).toEqual({ kind: "Tailnet", address: v4.address })
})

test("a public address or wildcard cannot start a host", async () => {
  for (const address of ["0.0.0.0", "::", "203.0.113.1"]) {
    await expect(startHost(address, process.cwd())).rejects.toThrow("Network unavailable")
  }
})

async function hostFrom(...urls: string[]) {
  let run!: () => Promise<void>
  const events: string[] = []
  const ctx = {
    client: { server: { info: () => ({ urls }) } },
    keymap: {
      layer(factory: () => { commands: { run: typeof run }[] }) {
        run = factory().commands[0].run
      },
    },
    ui: {
      dialog: {
        select() {
          events.push("picker")
          return { kind: "LAN", address: "192.168.1.1" }
        },
        confirm({ message }: { message: string }) {
          events.push(message)
          return false
        },
        alert: () => events.push("invite"),
      },
      toast: { show: ({ message }: { message: string }) => events.push(message) },
    },
    renderer: { copyToClipboardOSC52: () => events.push("copy") },
  } as unknown as Plugin.Context
  await createRoot(async (dispose) => {
    registerHost(ctx)
    await run()
    dispose()
  })
  return events
}

test("a remote session cannot choose a local directory to host", async () => {
  expect(await hostFrom("http://100.64.0.1:4096")).toEqual(["Open a local session to host a room."])
})

const loopback = "http://127.0.0.1:4096"
const proxy = "https://example.com"
test.each([
  ["only loopback", ["--server", proxy], [loopback]],
  ["mixed URLs", [`--server=${proxy}`], [loopback, proxy]],
  ["no URLs", ["--server", proxy], []],
] as const)("a remote session advertising %s refuses before the picker", async (_, args, urls) => {
  const argv = process.argv
  try {
    process.argv = [...argv, ...args]
    expect(await hostFrom(...urls)).toEqual(["Open a local session to host a room."])
  } finally {
    process.argv = argv
  }
})

test("declining the LAN warning returns without hosting or copying anything", async () => {
  expect(await hostFrom(loopback)).toEqual([
    "picker",
    expect.stringMatching(/trusted LAN.*unencrypted.*full server access/),
  ])
})

test.each([
  { funnel: false, networkKind: "Tailnet", expectedDesc: "Tailnet link", hasFunnelOff: false },
  { funnel: false, networkKind: "LAN", expectedDesc: "LAN link", hasFunnelOff: false },
  { funnel: false, networkKind: "This machine only", expectedDesc: "This machine only", hasFunnelOff: false },
  { funnel: true, networkKind: "Funnel", expectedDesc: "Public Funnel link", hasFunnelOff: true },
] as const)(
  "host menu puts guest invite first and separates host self-join ($networkKind, funnel=$funnel)",
  ({ funnel, networkKind, expectedDesc, hasFunnelOff }) => {
    const options = hostMenuOptions({ funnel, networkKind })
    expect(options[0]).toEqual({
      title: "New guest invite",
      description: expectedDesc,
      category: "Guests",
      value: "invite",
    })
    const enter = options.find((item) => item.value === "enter")
    const joinOther = options.find((item) => item.value === "join")
    expect(enter?.description).toBe(HOST_SELF_JOIN_NOTE)
    expect(joinOther?.description).toBe(HOST_SELF_JOIN_NOTE)
    expect(enter?.category).not.toBe(options[0].category)
    expect(joinOther?.category).not.toBe(options[0].category)
    expect(options.some((item) => item.value === "off")).toBe(hasFunnelOff)
    expect(options.at(-1)?.value).toBe("stop")
  },
)

function pairingFixture(sessionID = "ses_hosted", status = 200) {
  let seq = 0
  const codes = new Set<string>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.startsWith("/auth/connect/")) {
        const code = path.slice("/auth/connect/".length)
        if (status !== 200 || !codes.delete(code)) return new Response(null, { status: status === 200 ? 401 : status })
        return Response.json({ token: "host-token" })
      }
      if (
        path === `/api/session/${sessionID}` &&
        req.headers.get("authorization") === `Basic ${btoa("opencode:host-token")}`
      )
        return Response.json({ data: { id: sessionID } })
      return new Response(null, { status: 404 })
    },
  })
  const makeLink = (origin = server.url.origin) => {
    const code = `${String(++seq).padStart(4, "0")}${"A".repeat(18)}`
    codes.add(code)
    const line = inviteLink({ origin, code, sessionID })
    if (!line) throw new Error("Invalid fixture link")
    return line
  }
  return { server, makeLink, sessionID }
}

function hostHarness(options: {
  choices: readonly HostChoice[]
  selects: readonly unknown[]
  confirms?: readonly (boolean | undefined)[]
  start: NonNullable<HostDeps["start"]>
  spawn?: SpawnRoom
  copyResult?: boolean
}) {
  let run!: () => Promise<void>
  const selects = [...options.selects]
  const confirms = [...(options.confirms ?? [])]
  const events: string[] = []
  const alerts: { title: string; message: string }[] = []
  const menus: { title: string; options: readonly HostMenuOption[] }[] = []
  const confirmPrompts: { title: string; message: string }[] = []
  const toasts: { message: string; variant?: string }[] = []
  const copied: string[] = []
  const ctx = {
    client: {
      server: {
        info: () => ({ urls: [loopback] }),
        pair: async () => ({ code: "A".repeat(22), expires_in: 300 }),
      },
    },
    keymap: {
      layer(factory: () => { commands: { run: typeof run }[] }) {
        run = factory().commands[0].run
      },
    },
    ui: {
      dialog: {
        async select(input: { title: string; options: readonly HostMenuOption[] }) {
          if (input.title === "Your temporary room") menus.push(input)
          events.push(`select:${input.title}`)
          return selects.shift()
        },
        async confirm(input: { title: string; message: string }) {
          confirmPrompts.push(input)
          events.push(`confirm:${input.title}`)
          return confirms.shift()
        },
        async alert(input: { title: string; message: string }) {
          alerts.push(input)
          events.push(`alert:${input.title}`)
        },
        set() {},
      },
      router: { current: () => ({ type: "session" as const, sessionID: "ses_local" }) },
      toast: {
        show(toast: { message: string; variant?: string }) {
          toasts.push(toast)
          events.push(`toast:${toast.variant ?? "info"}`)
        },
      },
    },
    renderer: {
      copyToClipboardOSC52(text: string) {
        copied.push(text)
        return options.copyResult ?? true
      },
      async suspend() {
        events.push("suspend")
      },
      async resume() {
        events.push("resume")
      },
    },
  } as unknown as Plugin.Context

  let dispose!: () => void
  let notInHostedRoom!: () => boolean
  let inviteHosted!: (insecure?: boolean) => Promise<HostedInviteResult>
  createRoot((stop) => {
    dispose = stop
    const host = registerHost(ctx, {
      choices: () => [...options.choices],
      start: options.start,
      spawn: options.spawn,
    })
    notInHostedRoom = host.notInHostedRoom
    inviteHosted = host.inviteHosted
  })
  const runSlashInvite = (insecure = false) =>
    runInvite(ctx as unknown as InviteContext, { insecure, hostedInvite: inviteHosted, argv: ["opencode"], env: {} })
  return {
    run,
    runSlashInvite,
    dispose,
    notInHostedRoom,
    inviteHosted,
    events,
    alerts,
    menus,
    confirmPrompts,
    toasts,
    copied,
  }
}

test("hosting shows the invite, enters the room, keeps it alive on /exit, re-enters, and stops on cleanup", async () => {
  const fixture = pairingFixture()
  const localChoice: HostChoice = { kind: "This machine only", address: "127.0.0.1" }
  let stopped = 0
  const spawns: { command: string[]; password?: string; stateHome?: string; awayDuringSpawn: boolean }[] = []
  let away!: () => boolean
  const fakeSpawn: SpawnRoom = (command, { env }) => {
    spawns.push({
      command: [...command],
      password: env.OPENCODE_PASSWORD,
      stateHome: env.XDG_STATE_HOME,
      awayDuringSpawn: away(),
    })
    return { exited: Promise.resolve(0), signalCode: null }
  }
  const room: HostedRoom = {
    line: fixture.makeLink(),
    inviteGuest: async () => {
      throw new Error("Funnel is off")
    },
    pair: async () => fixture.makeLink(),
    funnel: undefined,
    stop: async () => {
      stopped++
    },
  }
  const harness = hostHarness({
    choices: [localChoice],
    selects: [localChoice, "enter", "join", "stop"],
    start: async () => room,
    spawn: fakeSpawn,
  })
  away = harness.notInHostedRoom

  try {
    expect(harness.notInHostedRoom()).toBe(false)
    await harness.run()
    expect(harness.alerts[0]?.title).toBe("Room hosted")
    expect(harness.alerts[0]?.message).toContain(room.line)
    expect(spawns).toHaveLength(1)
    expect(spawns[0].command).toEqual([
      "opencode",
      "--server",
      fixture.server.url.origin,
      "--session",
      fixture.sessionID,
    ])
    expect(spawns[0].password).toBe("host-token")
    expect(spawns[0].stateHome).toContain("opencode-together")
    expect(spawns[0].awayDuringSpawn).toBe(false)
    expect(harness.events).toEqual(["select:Host a room", "alert:Room hosted", "suspend", "resume"])
    expect(stopped).toBe(0)
    expect(harness.notInHostedRoom()).toBe(true)

    // Re-enter from the /host menu
    await harness.run()
    expect(spawns).toHaveLength(2)
    expect(spawns[1].stateHome).toBe(spawns[0].stateHome)
    expect(spawns[1].awayDuringSpawn).toBe(false)
    expect(harness.menus[0].options[0].value).toBe("invite")
    expect(stopped).toBe(0)
    expect(harness.notInHostedRoom()).toBe(true)

    // Guest /join for the same origin and session uses a separate XDG_STATE_HOME from the host
    let guestStateHome: string | undefined
    const guestLink = fixture.makeLink()
    const parsedGuest = new URL(guestLink).hash.slice(1)
    const guestCode = new URL(parsedGuest).pathname.slice("/auth/connect/".length)
    await openRoom(
      { async suspend() {}, async resume() {} },
      { origin: fixture.server.url.origin, code: guestCode, sessionID: fixture.sessionID },
      {
        spawn: (_cmd, { env }) => {
          guestStateHome = env.XDG_STATE_HOME
          return { exited: Promise.resolve(0), signalCode: null }
        },
      },
    )
    expect(guestStateHome).toContain("opencode-together")
    expect(guestStateHome).not.toBe(spawns[0].stateHome)

    // Self-join in another terminal clearly warns it is not an invite
    await harness.run()
    expect(harness.alerts.at(-1)?.message).toContain(HOST_SELF_JOIN_NOTE)

    // Stop sharing clears the hosted room and away notice
    await harness.run()
    expect(stopped).toBe(1)
    expect(harness.notInHostedRoom()).toBe(false)
  } finally {
    harness.dispose()
    fixture.server.stop(true)
  }
})

test("disposing the host process stops an active room left running after /exit", async () => {
  const fixture = pairingFixture()
  const localChoice: HostChoice = { kind: "This machine only", address: "127.0.0.1" }
  let stopped = 0
  const room: HostedRoom = {
    line: fixture.makeLink(),
    inviteGuest: async () => fixture.makeLink(),
    pair: async () => fixture.makeLink(),
    funnel: undefined,
    stop: async () => {
      stopped++
    },
  }
  const harness = hostHarness({
    choices: [localChoice],
    selects: [localChoice],
    start: async () => room,
    spawn: () => ({ exited: Promise.resolve(0), signalCode: null }),
  })
  try {
    await harness.run()
    expect(stopped).toBe(0)
    harness.dispose()
    expect(stopped).toBe(1)
  } finally {
    fixture.server.stop(true)
  }
})

test("pairing or spawn failure shows an error and leaves the host usable", async () => {
  const fixture = pairingFixture("ses_hosted", 401)
  const localChoice: HostChoice = { kind: "This machine only", address: "127.0.0.1" }
  let pairFails = true
  let stopped = 0
  const room: HostedRoom = {
    line: fixture.makeLink(),
    inviteGuest: async () => fixture.makeLink(),
    pair: async () => {
      if (pairFails) throw new Error("pair failed")
      return fixture.makeLink()
    },
    funnel: undefined,
    stop: async () => {
      stopped++
    },
  }
  const harness = hostHarness({
    choices: [localChoice],
    selects: [localChoice, "enter", "stop"],
    start: async () => room,
    spawn: () => ({ exited: Promise.resolve(1), signalCode: null }),
  })
  try {
    // 1) pair() rejects on initial entry: host is not stuck, room stays alive, away notice is shown
    await harness.run()
    expect(harness.toasts[0]?.variant).toBe("error")
    expect(harness.events).not.toContain("suspend")
    expect(harness.notInHostedRoom()).toBe(true)
    expect(stopped).toBe(0)

    // 2) Re-enter when pairing HTTP fails (401): error toast shown, still usable
    pairFails = false
    await harness.run()
    expect(harness.toasts[1]?.variant).toBe("error")
    expect(harness.notInHostedRoom()).toBe(true)

    // 3) Host can still open /host and stop sharing
    await harness.run()
    expect(stopped).toBe(1)
    expect(harness.notInHostedRoom()).toBe(false)
  } finally {
    harness.dispose()
    fixture.server.stop(true)
  }
})

test("guest invite works for LAN without double-prompting, and enforces LAN trust if unconfirmed", async () => {
  const fixture = pairingFixture()
  const lanChoice: HostChoice = { kind: "LAN", address: "192.168.1.20" }
  const tailnetChoice: HostChoice = { kind: "Tailnet", address: "100.64.0.5" }
  let pairCount = 0
  const lanRoom: HostedRoom = {
    line: fixture.makeLink("http://192.168.1.20:4096"),
    inviteGuest: async () => {
      throw new Error("Funnel is off")
    },
    pair: async () => {
      pairCount++
      // Use loopback for spawn entry, LAN for guest invite check
      return pairCount === 1 ? fixture.makeLink() : fixture.makeLink("http://192.168.1.20:4096")
    },
    funnel: undefined,
    stop: async () => {},
  }
  const lanHarness = hostHarness({
    choices: [lanChoice],
    selects: [lanChoice, "invite"],
    confirms: [true],
    start: async () => lanRoom,
    spawn: () => ({ exited: Promise.resolve(0), signalCode: null }),
  })
  try {
    await lanHarness.run()
    expect(lanHarness.confirmPrompts).toEqual([{ title: "Trust this LAN?", message: warning }])
    await lanHarness.run()
    // Already confirmed LAN during /host, so re-sharing a LAN guest invite does not prompt again.
    expect(lanHarness.confirmPrompts).toHaveLength(1)
    expect(lanHarness.alerts.at(-1)?.title).toBe("New guest invite")
    expect(lanHarness.alerts.at(-1)?.message).toContain("http://192.168.1.20:4096")
  } finally {
    lanHarness.dispose()
  }

  // Unconfirmed plain-HTTP LAN invite must be guarded by the same LAN trust confirmation.
  let unconfirmedPairs = 0
  const sneakyLanRoom: HostedRoom = {
    line: fixture.makeLink("http://100.64.0.5:4096"),
    inviteGuest: async () => {
      throw new Error("Funnel is off")
    },
    pair: async () => {
      unconfirmedPairs++
      return unconfirmedPairs === 1 ? fixture.makeLink() : fixture.makeLink("http://192.168.1.20:4096")
    },
    funnel: undefined,
    stop: async () => {},
  }
  const guardHarness = hostHarness({
    choices: [tailnetChoice],
    selects: [tailnetChoice, "invite", "invite"],
    confirms: [false, true],
    start: async () => sneakyLanRoom,
    spawn: () => ({ exited: Promise.resolve(0), signalCode: null }),
  })
  try {
    await guardHarness.run()
    const copiedBefore = guardHarness.copied.length
    // Declining LAN trust hands out nothing and copies nothing.
    await guardHarness.run()
    expect(guardHarness.confirmPrompts).toEqual([{ title: "Trust this LAN?", message: warning }])
    expect(guardHarness.copied.length).toBe(copiedBefore)
    expect(guardHarness.alerts.at(-1)?.title).toBe("Room hosted")
    // Confirming LAN trust hands out the LAN guest invite.
    await guardHarness.run()
    expect(guardHarness.alerts.at(-1)?.title).toBe("New guest invite")
    expect(guardHarness.alerts.at(-1)?.message).toContain("http://192.168.1.20:4096")
  } finally {
    guardHarness.dispose()
    fixture.server.stop(true)
  }
})

test("/invite from the host's local session reuses the hosted LAN network and falls back after stop", async () => {
  const fixture = pairingFixture()
  const lanChoice: HostChoice = { kind: "LAN", address: "192.168.1.20" }
  const lanOrigin = "http://192.168.1.20:4096"
  let pairCount = 0
  const lanRoom: HostedRoom = {
    line: fixture.makeLink(lanOrigin),
    inviteGuest: async () => {
      throw new Error("Funnel is off")
    },
    pair: async () => {
      pairCount++
      return pairCount === 1 ? fixture.makeLink() : fixture.makeLink(lanOrigin)
    },
    funnel: undefined,
    stop: async () => {},
  }
  const spawnedEnv: (string | undefined)[] = []
  const harness = hostHarness({
    choices: [lanChoice],
    selects: [lanChoice, "stop"],
    confirms: [true],
    start: async () => lanRoom,
    spawn: (_cmd, { env }) => {
      spawnedEnv.push(env.OPENCODE_TOGETHER_PUBLIC_URL)
      return { exited: Promise.resolve(0), signalCode: null }
    },
  })
  try {
    await harness.run()
    expect(spawnedEnv).toEqual([undefined])
    // Back on the local loopback session after /exit: /invite must invite into the hosted LAN room.
    await harness.runSlashInvite()
    expect(harness.confirmPrompts).toHaveLength(1)
    expect(harness.alerts.at(-1)?.title).toBe("Invite a teammate")
    expect(harness.alerts.at(-1)?.message).not.toContain("only on this machine")
    expect(parseInvite(harness.copied.at(-1) ?? "")).toEqual({
      origin: lanOrigin,
      code: expect.any(String),
      sessionID: fixture.sessionID,
    })

    // After Stop sharing, /invite falls back to the local session's loopback server.
    await harness.run()
    await harness.runSlashInvite()
    expect(parseInvite(harness.copied.at(-1) ?? "")).toEqual({
      origin: loopback,
      code: "A".repeat(22),
      sessionID: "ses_local",
    })
    expect(harness.alerts.at(-1)?.message).toContain("only on this machine")
  } finally {
    harness.dispose()
    fixture.server.stop(true)
  }
})

test("/invite from the host's local session reuses Funnel HTTPS while on and loopback after turning Funnel off", async () => {
  const fixture = pairingFixture()
  const funnelChoice: HostChoice = { kind: funnelLabel, address: "127.0.0.1" }
  const funnelOrigin = "https://host.example.ts.net"
  let funnelOn = true
  const room: HostedRoom = {
    line: fixture.makeLink(`${funnelOrigin}:443`),
    inviteGuest: async () => fixture.makeLink(`${funnelOrigin}:443`),
    pair: async () => fixture.makeLink(),
    get funnel() {
      return funnelOn
        ? {
            origin: funnelOrigin,
            closed: new Promise<void>(() => {}),
            stop: async () => {
              funnelOn = false
            },
          }
        : undefined
    },
    stop: async () => {},
  }
  const spawnedPublicUrls: (string | undefined)[] = []
  const harness = hostHarness({
    choices: [funnelChoice],
    selects: [funnelChoice, "off", "enter"],
    confirms: [true],
    start: async () => room,
    spawn: (_cmd, { env }) => {
      spawnedPublicUrls.push(env.OPENCODE_TOGETHER_PUBLIC_URL)
      return { exited: Promise.resolve(0), signalCode: null }
    },
  })
  try {
    await harness.run()
    expect(spawnedPublicUrls).toEqual([funnelOrigin])
    // While Funnel is on, /invite from local session produces the Funnel HTTPS link.
    await harness.runSlashInvite()
    expect(parseInvite(harness.copied.at(-1) ?? "")?.origin).toBe(`${funnelOrigin}:443`)
    expect(harness.alerts.at(-1)?.message).not.toContain("only on this machine")

    // Turn off Funnel -> /invite from local session produces the room's loopback link.
    await harness.run()
    await harness.runSlashInvite()
    expect(parseInvite(harness.copied.at(-1) ?? "")?.origin).toBe(fixture.server.url.origin)
    expect(harness.alerts.at(-1)?.message).toContain("only on this machine")

    // Re-entering after Funnel is off clears OPENCODE_TOGETHER_PUBLIC_URL in the child process.
    await harness.run()
    expect(spawnedPublicUrls).toEqual([funnelOrigin, undefined])
  } finally {
    harness.dispose()
    fixture.server.stop(true)
  }
})

test("/invite from the host's local session enforces LAN trust when unconfirmed and copies nothing on decline", async () => {
  const fixture = pairingFixture()
  const tailnetChoice: HostChoice = { kind: "Tailnet", address: "100.64.0.5" }
  const lanOrigin = "http://192.168.1.20:4096"
  let pairs = 0
  const room: HostedRoom = {
    line: fixture.makeLink("http://100.64.0.5:4096"),
    inviteGuest: async () => {
      throw new Error("Funnel is off")
    },
    pair: async () => {
      pairs++
      return pairs === 1 ? fixture.makeLink() : fixture.makeLink(lanOrigin)
    },
    funnel: undefined,
    stop: async () => {},
  }
  const harness = hostHarness({
    choices: [tailnetChoice],
    selects: [tailnetChoice],
    confirms: [false, true],
    start: async () => room,
    spawn: () => ({ exited: Promise.resolve(0), signalCode: null }),
  })
  try {
    await harness.run()
    const alertsBefore = harness.alerts.length
    const copiedBefore = harness.copied.length
    // Declining LAN trust produces no alert, copies nothing, and does not fall through to loopback.
    await harness.runSlashInvite()
    expect(harness.confirmPrompts).toEqual([{ title: "Trust this LAN?", message: warning }])
    expect(harness.alerts.length).toBe(alertsBefore)
    expect(harness.copied.length).toBe(copiedBefore)

    // Confirming LAN trust produces the LAN invite link.
    await harness.runSlashInvite()
    expect(harness.alerts.at(-1)?.title).toBe("Invite a teammate")
    expect(parseInvite(harness.copied.at(-1) ?? "")?.origin).toBe(lanOrigin)
  } finally {
    harness.dispose()
    fixture.server.stop(true)
  }
})

test("startHost creates the hosted session titled Hosted room and works when the server omits title", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-start-"))
  const logPath = join(dir, "requests.jsonl")
  const fakeCli = join(dir, "fake-opencode")
  const pairCode = "A".repeat(22)
  writeFileSync(
    fakeCli,
    `#!${process.execPath}
import { appendFileSync } from "node:fs"
const expectedAuth = \`Basic \${btoa(\`opencode:\${process.env.OPENCODE_PASSWORD}\`)}\`
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.headers.get("authorization") !== expectedAuth) return new Response(null, { status: 401 })
    const path = new URL(req.url).pathname
    const body = await req.json()
    appendFileSync(${JSON.stringify(logPath)}, \`\${JSON.stringify({ method: req.method, path, body })}\\n\`)
    if (req.method === "POST" && path === "/api/session") return Response.json({ data: { id: "ses_hosted" } })
    if (req.method === "POST" && path === "/api/pair") return Response.json({ code: "${pairCode}" })
    return new Response(null, { status: 404 })
  },
})
process.stdout.write(\`\${JSON.stringify({ url: server.url.origin })}\\n\`)
process.stdin.resume()
process.stdin.once("end", () => {
  server.stop(true)
  process.exit(0)
})
`,
    { mode: 0o700 },
  )
  let room: HostedRoom | undefined
  try {
    room = await startHost("127.0.0.1", dir, [fakeCli])
    const parsed = parseInvite(room.line)
    expect(parsed?.sessionID).toBe("ses_hosted")
    expect(parsed?.code).toBe(pairCode)
    const recorded = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(recorded).toEqual([
      { method: "POST", path: "/api/session", body: { title: "Hosted room" } },
      { method: "POST", path: "/api/pair", body: {} },
    ])
  } finally {
    await room?.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("entering and re-entering a hosted room labels an unnamed host Host unless configured", async () => {
  const fixture = pairingFixture()
  const localChoice: HostChoice = { kind: "This machine only", address: "127.0.0.1" }
  const prevName = process.env.OPENCODE_TOGETHER_NAME
  const names: (string | undefined)[] = []
  const labels: (string | undefined)[] = []
  const room: HostedRoom = {
    line: fixture.makeLink(),
    inviteGuest: async () => fixture.makeLink(),
    pair: async () => fixture.makeLink(),
    funnel: undefined,
    stop: async () => {},
  }
  const harness = hostHarness({
    choices: [localChoice],
    selects: [localChoice, "enter", "enter"],
    start: async () => room,
    spawn: (_cmd, { env }) => {
      names.push(env.OPENCODE_TOGETHER_NAME)
      labels.push(env.OPENCODE_TOGETHER_HOST_LABEL)
      return { exited: Promise.resolve(0), signalCode: null }
    },
  })
  try {
    delete process.env.OPENCODE_TOGETHER_NAME
    await harness.run()
    expect(process.env.OPENCODE_TOGETHER_NAME).toBeUndefined()

    process.env.OPENCODE_TOGETHER_NAME = "   "
    await harness.run()
    expect(process.env.OPENCODE_TOGETHER_NAME).toBe("   ")

    process.env.OPENCODE_TOGETHER_NAME = "Alice"
    await harness.run()
    expect(process.env.OPENCODE_TOGETHER_NAME).toBe("Alice")

    expect(names).toEqual([undefined, "   ", "Alice"])
    expect(labels).toEqual(["Host", "Host", undefined])
  } finally {
    if (prevName === undefined) delete process.env.OPENCODE_TOGETHER_NAME
    else process.env.OPENCODE_TOGETHER_NAME = prevName
    harness.dispose()
    fixture.server.stop(true)
  }
})

test.each([
  { copyResult: true, expectedNote: COPY_REQUESTED },
  { copyResult: false, expectedNote: COPY_UNAVAILABLE },
] as const)(
  "/host dialogs give honest copy feedback and delimit the invite link when OSC 52 returns $copyResult",
  async ({ copyResult, expectedNote }) => {
    const fixture = pairingFixture()
    const localChoice: HostChoice = { kind: "This machine only", address: "127.0.0.1" }
    const initialLine = fixture.makeLink()
    const guestLine = fixture.makeLink()
    let pairCalls = 0
    const room: HostedRoom = {
      line: initialLine,
      inviteGuest: async () => guestLine,
      pair: async () => (++pairCalls === 1 ? fixture.makeLink() : guestLine),
      funnel: undefined,
      stop: async () => {},
    }
    const harness = hostHarness({
      choices: [localChoice],
      selects: [localChoice, "invite"],
      start: async () => room,
      spawn: () => ({ exited: Promise.resolve(0), signalCode: null }),
      copyResult,
    })
    try {
      await harness.run()
      await harness.run()
      expect(harness.alerts.map((alert) => alert.title)).toEqual(["Room hosted", "New guest invite"])
      for (const [index, expectedLine] of [initialLine, guestLine].entries()) {
        const message = harness.alerts[index]?.message ?? ""
        expect(message).toContain(expectedNote)
        expect(message).not.toMatch(/\bcopied\b/i)
        expect(message).not.toContain("on your clipboard")
        const lines = message.split("\n")
        const start = lines.indexOf(INVITE_LINK_START)
        const end = lines.indexOf(INVITE_LINK_END)
        expect(start).toBeGreaterThan(-1)
        expect(end).toBe(start + 2)
        expect(lines[start + 1]).toBe(expectedLine)
        expect(message.indexOf(expectedNote)).toBeLessThan(message.indexOf(INVITE_LINK_START))
      }
    } finally {
      harness.dispose()
      fixture.server.stop(true)
    }
  },
)
