import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin/tui"
import { type InviteLink, parseInvite } from "../invite-link.ts"
import { classify } from "./address.ts"
import { LAN_WARNING } from "./invite.ts"

export type SpawnRoom = (
  command: [string, ...string[]],
  options: {
    env: Record<string, string | undefined>
    stdin: "inherit"
    stdout: "inherit"
    stderr: "inherit"
  },
) => { readonly exited: Promise<number>; readonly signalCode: string | number | null }

export type RoomRenderer = Pick<Plugin.Context["renderer"], "suspend" | "resume">

export type OpenRoomResult = "ok" | "expired" | "missing" | "unreachable" | "start_failed"

type JoinContext = {
  renderer: RoomRenderer
  ui: {
    dialog: Pick<Plugin.Context["ui"]["dialog"], "confirm">
    toast: Plugin.Context["ui"]["toast"]
  }
}

type PairResult =
  | { readonly kind: "ok"; readonly token: string }
  | { readonly kind: "expired" | "missing" | "unreachable" }

const CHECK_HOST = "Check the server address with the host and ask for a new invite."
const MISSING = "Ask the host for a new invite to an open session."
const START_FAILED = "Check that OpenCode is installed and ask the host for a new invite."

const JOIN_ERRORS: Record<Exclude<OpenRoomResult, "ok">, string> = {
  expired: "This invite expired or was already used, so ask the host for a new one.",
  missing: MISSING,
  unreachable: CHECK_HOST,
  start_failed: START_FAILED,
}

async function pairSession({ origin, code, sessionID }: InviteLink): Promise<PairResult> {
  const signal = AbortSignal.timeout(15_000)
  const pairing = await fetch(`${origin}/auth/connect/${code}`, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal,
  })
  if (pairing.status === 401 || pairing.status === 403) return { kind: "expired" }
  if (!pairing.ok) return { kind: "unreachable" }
  const { token } = (await pairing.json()) as { token?: unknown }
  if (typeof token !== "string" || !token.trim() || token.includes("\0")) return { kind: "unreachable" }

  // OpenCode can create a new session when --session names a missing one.
  const session = await fetch(`${origin}/api/session/${sessionID}`, {
    headers: { authorization: `Basic ${btoa(`opencode:${token}`)}` },
    redirect: "error",
    signal,
  })
  if (session.status === 404) return { kind: "missing" }
  if (!session.ok) return { kind: "unreachable" }
  const { data } = (await session.json()) as { data?: { id?: unknown } }
  if (data?.id !== sessionID) return { kind: "missing" }
  return { kind: "ok", token }
}

export async function openRoom(
  renderer: RoomRenderer,
  link: InviteLink,
  options: {
    readonly spawn?: SpawnRoom
    readonly namespace?: string
    readonly env?: Readonly<Record<string, string | undefined>>
  } = {},
): Promise<OpenRoomResult> {
  const spawn = options.spawn ?? ((command, opts) => Bun.spawn(command, opts))
  const paired = await pairSession(link).catch(() => ({ kind: "unreachable" }) as const)
  if (paired.kind !== "ok") return paired.kind

  // Each TUI rewrites prompt history and stashed drafts from its own in-memory copy.
  const state = process.env.XDG_STATE_HOME || resolve(homedir(), ".local", "state")
  const key = options.namespace
    ? `${options.namespace}:${link.origin}/${link.sessionID}`
    : `${link.origin}/${link.sessionID}`
  const room = createHash("sha256").update(key).digest("hex")
  try {
    await renderer.suspend()
    // The generated "Host" label travels in its own variable, so a guest opened from the hosted room
    // does not carry it into someone else's room. A name the user configured still passes through.
    const hosting = options.namespace === "host"
    const hostLabel =
      hosting && !process.env.OPENCODE_TOGETHER_NAME?.trim() ? { OPENCODE_TOGETHER_HOST_LABEL: "Host" } : {}
    const child = spawn(["opencode", "--server", link.origin, "--session", link.sessionID], {
      env: {
        ...process.env,
        ...hostLabel,
        ...(hosting ? {} : { OPENCODE_TOGETHER_HOST_LABEL: undefined }),
        OPENCODE_TOGETHER_PUBLIC_URL: undefined,
        ...options.env,
        XDG_STATE_HOME: resolve(state, "opencode-together", room),
        OPENCODE_PASSWORD: paired.token,
      },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    })
    return (await child.exited) !== 0 && child.signalCode !== "SIGINT" ? "start_failed" : "ok"
  } catch {
    return "start_failed"
  } finally {
    await renderer.resume()
  }
}

async function join(ctx: JoinContext, link: InviteLink) {
  const address = classify(link.origin)
  if (address === "public" || address === "unknown") return "Ask the host for a tailnet, trusted LAN, or HTTPS invite."

  const confirmed = await ctx.ui.dialog.confirm({
    title: "Join this room?",
    message: `Only join if you trust ${link.origin}.${address === "private" ? `\n\n${LAN_WARNING}` : ""}`,
    label: { confirm: "Join" },
  })
  if (!confirmed) return

  const result = await openRoom(ctx.renderer, link)
  return result === "ok" ? undefined : JOIN_ERRORS[result]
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
