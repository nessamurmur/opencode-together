import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin/tui"
import { type InviteLink, parseInvite } from "../invite-link.ts"
import { classify } from "./address.ts"
import { LAN_WARNING } from "./invite.ts"

type JoinContext = {
  renderer: Pick<Plugin.Context["renderer"], "suspend" | "resume">
  ui: {
    dialog: Pick<Plugin.Context["ui"]["dialog"], "confirm">
    toast: Plugin.Context["ui"]["toast"]
  }
}

const CHECK_HOST = "Check the server address with the host and ask for a new invite."
const MISSING = "Ask the host for a new invite to an open session."
const START_FAILED = "Check that OpenCode is installed and ask the host for a new invite."

async function join(ctx: JoinContext, { origin, code, sessionID }: InviteLink) {
  const address = classify(origin)
  if (address === "public" || address === "unknown") return "Ask the host for a tailnet, trusted LAN, or HTTPS invite."

  const confirmed = await ctx.ui.dialog.confirm({
    title: "Join this room?",
    message: `Only join if you trust ${origin}.${address === "private" ? `\n\n${LAN_WARNING}` : ""}`,
    label: { confirm: "Join" },
  })
  if (!confirmed) return

  const signal = AbortSignal.timeout(15_000)
  const pairing = await fetch(`${origin}/auth/connect/${code}`, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal,
  })
  if (pairing.status === 401 || pairing.status === 403)
    return "This invite expired or was already used, so ask the host for a new one."
  if (!pairing.ok) return CHECK_HOST
  const { token } = (await pairing.json()) as { token?: unknown }
  if (typeof token !== "string" || !token.trim() || token.includes("\0")) return CHECK_HOST

  // OpenCode can create a new session when --session names a missing one.
  const session = await fetch(`${origin}/api/session/${sessionID}`, {
    headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` },
    redirect: "error",
    signal,
  })
  if (session.status === 404) return MISSING
  if (!session.ok) return CHECK_HOST
  const { data } = (await session.json()) as { data?: { id?: unknown } }
  if (data?.id !== sessionID) return MISSING

  // Each TUI rewrites prompt history and stashed drafts from its own in-memory copy.
  const state = process.env.XDG_STATE_HOME || resolve(homedir(), ".local", "state")
  const room = createHash("sha256").update(`${origin}/${sessionID}`).digest("hex")
  try {
    await ctx.renderer.suspend()
    const child = Bun.spawn(["opencode", "--server", origin, "--session", sessionID], {
      env: {
        ...process.env,
        XDG_STATE_HOME: resolve(state, "opencode-together", room),
        OPENCODE_PASSWORD: token,
      },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    })
    if ((await child.exited) !== 0 && child.signalCode !== "SIGINT") return START_FAILED
  } catch {
    return START_FAILED
  } finally {
    await ctx.renderer.resume()
  }
}

const joining = new WeakSet<JoinContext["renderer"]>()

export function joinCommand(ctx: JoinContext) {
  return {
    id: "together.join",
    title: "Join a room",
    description: "Use /join <link> to open a teammate's session",
    group: "Room",
    palette: true,
    slash: { name: "join", arguments: true },
    async run(input?: string) {
      if (joining.has(ctx.renderer)) return
      joining.add(ctx.renderer)
      try {
        const invite = parseInvite(input?.trim() ?? "")
        const message = invite
          ? await join(ctx, invite).catch(() => CHECK_HOST)
          : "Paste the complete invite link after /join."
        if (message) ctx.ui.toast.show({ message, variant: "error" })
      } finally {
        joining.delete(ctx.renderer)
      }
    },
  } as const
}
