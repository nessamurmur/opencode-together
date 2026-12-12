import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { runInNewContext } from "node:vm"
import { Ipc } from "@opencode/plugin/gui/main"
import { Schema } from "effect"
import { inviteLink } from "../src/invite-link.ts"

const bundle = await Bun.file(new URL("../src/desktop.cjs", import.meta.url)).text()
const fragment = (origin = "https://pair.example.com") =>
  inviteLink({ origin, sessionID: "ses_room", code: "A".repeat(22) }).split("#")[1]
const launch = (text) => `opencode://together/join/${createHash("sha256").update(text).digest("hex")}`

function desktop({ argv = [], text = fragment(), response = 1, reply = { token: "guest" } } = {}) {
  const app = new EventEmitter()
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
    process: { argv },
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
