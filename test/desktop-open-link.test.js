import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { Ipc } from "@opencode/plugin/gui/main"
import { Schema } from "effect"
import { inviteLink } from "../src/invite-link.ts"

const bundle = await Bun.file(new URL("../src/desktop.cjs", import.meta.url)).text()
const fragment = (origin = "https://pair.example.com") =>
  inviteLink({ origin, sessionID: "ses_room", code: "A".repeat(22) }).split("#")[1]
const launch = (text) => `opencode://together/join/${createHash("sha256").update(text).digest("hex")}`

function desktop({
  app = new EventEmitter(),
  start = Date.now(),
  argv = [],
  text = fragment(),
  response = 1,
  reply = { token: "guest" },
} = {}) {
  const calls = { reads: 0, dialogs: [], errors: [], requests: [], changes: [] }
  const clipboard = {
    async readText() {
      calls.reads++
      return text
    },
  }
  const dialog = {
    async showMessageBox(_, question) {
      calls.dialogs.push(question)
      return { response }
    },
    showErrorBox(...args) {
      calls.errors.push(args.join(" "))
    },
  }
  const module = {}
  runInNewContext(bundle, {
    module,
    URL,
    AbortSignal,
    process: { argv, uptime: () => (Date.now() - start) / 1000 },
    require(name) {
      if (name === "electron") return { app, clipboard, dialog }
      if (name === "@opencode/plugin/gui") return { Ipc }
      if (name === "effect") return { Schema }
      return require(name)
    },
    async fetch(url, options) {
      calls.requests.push({ url, options })
      return { ok: true, json: async () => reply }
    },
  })
  let ipc
  const stop = module.exports.default.main({
    id: "together",
    signal: new AbortController().signal,
    windows: { focused: () => ({ id: 7, isDestroyed: () => false }) },
    provide(_, handlers) {
      ipc = handlers
      return { changed: (window) => calls.changes.push(window) }
    },
  })
  return { app, calls, ipc, stop }
}

test("ordinary startup, other app links and events after teardown leave the clipboard alone", () => {
  const { app, calls, stop } = desktop({ argv: ["opencode", "opencode://session/ses_other"] })
  app.emit("open-url", {}, `${launch(fragment())}?extra`)
  app.emit("second-instance", {}, ["opencode://together/join"])
  stop()
  app.emit("open-url", {}, launch(fragment()))
  app.emit("second-instance", {}, [launch(fragment())])
  expect(calls.reads).toBe(0)
})

test("a cold launch confirms the destination and hands the guest session only to that window", async () => {
  const { calls, ipc } = desktop({ argv: ["opencode", launch(fragment())] })
  await Bun.sleep(0)
  expect(calls.dialogs[0].message).toContain("https://pair.example.com:443")
  expect(calls.dialogs[0].detail).toContain("ses_room")
  expect(calls.requests[0].url).toBe(`https://pair.example.com:443/auth/connect/${"A".repeat(22)}`)
  expect(calls.requests[0].options.redirect).toBe("error")
  expect(calls.changes).toEqual([7])
  expect(ipc.state(8)).toBeNull()
  expect(ipc.state(7)).toEqual({ url: "https://pair.example.com:443", password: "guest", sessionID: "ses_room" })
  ipc.received(undefined, { window: 7 })
  expect(ipc.state(7)).toBeNull()
})

test("a warm LAN invite warns before joining and cancel does not spend the code", async () => {
  const text = fragment("http://192.168.1.2:4096")
  const { app, calls } = desktop({ text, response: 0 })
  app.emit("second-instance", {}, ["opencode", launch(text)])
  await Bun.sleep(0)
  expect(calls.dialogs[0].detail).toContain("trusted LAN")
  expect(calls.dialogs[0].defaultId).toBe(0)
  expect(calls.requests).toBeEmpty()
})

test("open-url rejects a replaced clipboard, a damaged invite and unsafe HTTP before any request", async () => {
  for (const text of [
    fragment("https://other.example.com"),
    fragment().slice(0, -1),
    fragment("http://example.com"),
    fragment("http://192.0.2.2"),
  ]) {
    const { app, calls } = desktop({ text })
    app.emit("open-url", {}, launch(text.includes("other.") ? fragment() : text))
    await Bun.sleep(0)
    expect(calls.dialogs).toBeEmpty()
    expect(calls.requests).toBeEmpty()
    expect(calls.errors).toHaveLength(1)
    expect(calls.errors[0]).not.toContain("A".repeat(22))
  }
})

test("overlapping app events redeem once and a missing credential never reaches the window", async () => {
  const { app, calls, ipc } = desktop({ reply: {} })
  app.emit("open-url", {}, launch(fragment()))
  app.emit("second-instance", {}, [launch(fragment())])
  await Bun.sleep(0)
  expect(calls.requests).toHaveLength(1)
  expect(calls.errors[0]).toContain("new invite")
  expect(ipc.state(7)).toBeNull()
})

function earlyLaunch({ age = 2000, previous = false, duplicate = false, route = "at launch" } = {}) {
  const app = new EventEmitter()
  const root = mkdtempSync(join(tmpdir(), "together-launch-"))
  const start = Date.now() - age
  const stamp = new Date(start).toISOString().replace(/[-:]/g, "").split(".")[0]
  const directory = join(root, "logs", stamp)
  mkdirSync(directory, { recursive: true })
  app.getPath = () => root
  const file = join(directory, "main.log")
  const header = "[2026-01-01 12:00:00.000] [info]  (main) "
  const starting = (time) =>
    `${header}app starting {\n  version: '2.5.1',\n  marks: {\n    entry: ${time},\n    ready: ${time}\n  }\n}\n`
  app.once("open-url", (_, url) => {
    const urls = duplicate ? `'${url}',\n    '${url}'` : `'${url}'`
    const field = route === "via open-url" ? `url: '${url}'` : `urls: [\n    ${urls}\n  ]`
    const record = `${header}   deep link received ${route} {\n  ${field}\n}\n[2026-01-01 12:00:00.001] [warn]  (main) warning\n`
    writeFileSync(file, previous ? starting(start - 1) + record + starting(start) : starting(start) + record)
  })
  app.emit("open-url", {}, launch(fragment()))
  return {
    app,
    start,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true })
    },
  }
}

test("an open-url before plugin startup joins once with empty argv", async () => {
  using launchEvent = earlyLaunch()
  const { app, calls, ipc, stop } = desktop(launchEvent)
  await Bun.sleep(0)
  expect(calls.dialogs).toHaveLength(1)
  expect(ipc.state(7)?.sessionID).toBe("ses_room")
  ipc.received(undefined, { window: 7 })
  app.emit("second-instance", {}, [launch(fragment())])
  app.emit("open-url", {}, launch(fragment()))
  await Bun.sleep(0)
  expect(calls.requests).toHaveLength(1)
  expect(calls.dialogs).toHaveLength(1)
  stop()
  const reloaded = desktop(launchEvent)
  await Bun.sleep(0)
  expect(reloaded.calls.reads).toBe(0)
})

test("a launch digest cannot open a replacement invite", async () => {
  using event = earlyLaunch()
  const { calls } = desktop({ ...event, text: fragment("https://other.example.com") })
  await Bun.sleep(0)
  expect(calls.errors[0]).toContain("Invite not found")
  expect(calls.dialogs).toBeEmpty()
  expect(calls.requests).toBeEmpty()
})

test("expired, prior-process and unrelated records leave the clipboard alone", async () => {
  for (const options of [{ age: 61000 }, { previous: true }, { route: "in another message" }]) {
    using event = earlyLaunch(options)
    const { calls } = desktop(event)
    await Bun.sleep(0)
    expect(calls.reads).toBe(0)
  }
})

test("the startup deadline also applies to argv, but live invitations still work", async () => {
  const url = launch(fragment())
  const { calls, app } = desktop({ start: Date.now() - 61000, argv: [url] })
  expect(calls.reads).toBe(0)
  app.emit("open-url", {}, url)
  await Bun.sleep(0)
  expect(calls.dialogs).toHaveLength(1)
})

test("a duplicate after cancellation cannot reopen the confirmation", async () => {
  using event = earlyLaunch({ route: "via open-url" })
  const { app, calls } = desktop({ ...event, response: 0 })
  await Bun.sleep(0)
  expect(calls.dialogs).toHaveLength(1)
  app.emit("open-url", {}, launch(fragment()))
  await Bun.sleep(0)
  expect(calls.dialogs).toHaveLength(1)
  expect(calls.requests).toBeEmpty()
})

test("duplicate URLs in one launch batch show one dialog and redeem once", async () => {
  using event = earlyLaunch({ duplicate: true })
  const { calls } = desktop(event)
  await Bun.sleep(0)
  expect(calls.dialogs).toHaveLength(1)
  expect(calls.requests).toHaveLength(1)
})
