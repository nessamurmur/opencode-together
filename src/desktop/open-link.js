import { INVITE_PAGE, parseInvite } from "../invite-link.ts"
import { classify } from "../tui/address.ts"
import { LAN_WARNING, REFUSED } from "../tui/invite.ts"

function invitations(id) {
  const { Ipc } = require("@opencode/plugin/gui")
  const { Schema } = require("effect")
  const guest = Schema.Struct({ url: Schema.String, password: Schema.String, sessionID: Schema.String })
  return Ipc.define({ id: `${id}.invite`, state: Schema.NullOr(guest), methods: { received: {} } })
}

function main(ctx) {
  const { app, clipboard, dialog } = require("electron")
  const { createHash } = require("node:crypto")
  let pending
  const provider = ctx.provide(invitations(ctx.id), {
    state: (window) => (window === pending?.window ? pending.guest : null),
    received(_, caller) {
      if (caller.window !== pending?.window) return
      pending = undefined
      provider.changed(caller.window)
    },
  })

  const pattern = /^opencode:\/\/together\/join\/([a-f0-9]{64})$/
  const key = Symbol.for("opencode-together.invites")
  const firstLoad = !app[key]
  if (firstLoad) app[key] = new Map()
  const seen = app[key]
  let busy = false
  async function open(url) {
    const digest = pattern.exec(url)?.[1]
    if (!digest || busy || pending) return
    const now = Date.now()
    for (const [id, expiry] of seen) if (expiry <= now) seen.delete(id)
    if (seen.has(digest)) return
    busy = true
    try {
      const fragment = await clipboard.readText()
      const invite = parseInvite(INVITE_PAGE + fragment)
      if (!invite || createHash("sha256").update(fragment).digest("hex") !== digest)
        return dialog.showErrorBox("Invite not found", "Return to the invite and choose Copy and open Desktop again.")
      const { origin, code, sessionID } = invite
      const network = classify(origin)
      if (network === "public" || network === "unknown") return dialog.showErrorBox("Cannot join", REFUSED)
      const window = ctx.windows.focused() ?? ctx.windows.list()[0]
      if (!window) return
      seen.set(digest, now + 300_000)
      const { response } = await dialog.showMessageBox(window, {
        type: "question",
        message: `Join ${origin}?`,
        detail: [
          sessionID,
          "Only join a host you trust. You get full server access.",
          network === "private" && LAN_WARNING,
        ]
          .filter(Boolean)
          .join("\n\n"),
        buttons: ["Cancel", "Join room"],
        cancelId: 0,
        defaultId: 0,
      })
      if (response !== 1 || ctx.signal.aborted || window.isDestroyed()) return
      const reply = await fetch(`${origin}/auth/connect/${code}`, {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10000)]),
      })
      const password = reply.ok && (await reply.json()).token
      if (typeof password !== "string" || !password || window.isDestroyed()) throw new Error()
      pending = { window: window.id, guest: { url: origin, password, sessionID } }
      provider.changed(window.id)
    } catch {
      if (!ctx.signal.aborted) dialog.showErrorBox("Could not join", "Check your connection and ask for a new invite.")
    } finally {
      busy = false
    }
  }
  const args = (_, argv) => argv.forEach(open)
  const link = (_, url) => open(url)
  app.on("second-instance", args)
  app.on("open-url", link)
  if (firstLoad) {
    const { launchLink } = require("./launch-handoff.js")
    const url = launchLink(app, pattern)
    if (url) void open(url)
  }
  return () => {
    app.off("second-instance", args)
    app.off("open-url", link)
  }
}

function listen(ctx) {
  const { Server } = require("@opencode/plugin/gui")
  const { createSignal, createEffect } = require("solid-js")
  const inbox = ctx.main(invitations(ctx.id))
  const [entries, setEntries] = createSignal([])
  const [target, setTarget] = createSignal()
  ctx.add(Server, () => ({ ready: true, entries: entries() }))
  createEffect(() => {
    const guest = inbox.state()
    if (!guest) return
    const { url, password, sessionID } = guest
    const id = encodeURIComponent(url)
    const entry = { id, name: url, state: "ready", http: { url, password } }
    setEntries((list) => [...list.filter((item) => item.id !== id), entry])
    setTarget({ server: `${ctx.id}:${id}`, id: sessionID })
    void inbox.received()
  })
  createEffect(() => {
    const session = target()
    if (session && ctx.servers.get(session.server)) ctx.tabs.open(session, { focus: true })
  })
  createEffect(() => {
    const session = target()
    const current = ctx.sessions.current()
    if (!session || current?.id !== session.id || current.server.id !== session.server || !current.location) return
    setTarget(undefined)
    ctx.layout.open("together:room", current)
  })
}

export function withOpenLink(plugin) {
  return {
    main(ctx) {
      const stopHost = plugin.main(ctx)
      const stopListening = main(ctx)
      return () => {
        stopListening()
        return stopHost()
      }
    },
    setup(ctx) {
      plugin.setup(ctx)
      if (ctx.desktop) listen(ctx)
    },
  }
}
