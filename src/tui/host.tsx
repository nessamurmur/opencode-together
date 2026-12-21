import type { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"
import { FunnelError, funnelLabel, publicWarning } from "../funnel.ts"
import { hostChoices, inviteWarning, startHost, warning } from "../host.ts"
import { parseInvite } from "../invite-link.ts"
import { classify, isTailnet } from "./address.ts"
import { copyFeedback, formatInviteLink, invite } from "./invite.ts"
import type { HostedInviteResult } from "./invite-command.ts"
import { type OpenRoomResult, openRoom, type SpawnRoom } from "./join.ts"

export type HostedRoom = Awaited<ReturnType<typeof startHost>>
export type HostChoice = ReturnType<typeof hostChoices>[number]
export type HostAction = "invite" | "enter" | "join" | "off" | "stop"
export type HostDeps = {
  readonly start?: typeof startHost
  readonly choices?: typeof hostChoices
  readonly spawn?: SpawnRoom
}

type HostedState = {
  readonly room: HostedRoom
  readonly network: HostChoice
  lanConfirmed: boolean
}

export const HOST_SELF_JOIN_NOTE = "For you, the host. Not an invite."

const HOST_ENTER_ERRORS: Record<Exclude<OpenRoomResult, "ok">, string> = {
  expired: "Could not enter your room because the pairing code expired. Run /host to try again.",
  missing: "Could not find your hosted session. Run /host to try again.",
  unreachable: "Could not connect to your hosted room. Run /host to try again.",
  start_failed: "Could not open your hosted room. Check that OpenCode is installed and run /host to try again.",
}

export type HostMenuOption = {
  readonly title: string
  readonly description?: string
  readonly category?: string
  readonly value: HostAction
}

export function hostMenuOptions(state: {
  readonly funnel: boolean
  readonly networkKind: string
}): readonly HostMenuOption[] {
  const network = state.funnel
    ? "Public Funnel link"
    : state.networkKind === "This machine only"
      ? "This machine only"
      : `${state.networkKind} link`
  return [
    {
      title: "New guest invite",
      description: network,
      category: "Guests",
      value: "invite",
    },
    {
      title: "Re-enter room",
      description: HOST_SELF_JOIN_NOTE,
      category: "Host",
      value: "enter",
    },
    {
      title: "Join in another terminal",
      description: HOST_SELF_JOIN_NOTE,
      category: "Host",
      value: "join",
    },
    ...(state.funnel
      ? [{ title: "Turn off Funnel", description: "Keep the room local", category: "Room", value: "off" as const }]
      : []),
    {
      title: "Stop sharing",
      description: "Disconnect and discard session",
      category: "Room",
      value: "stop",
    },
  ]
}

function activeNetworkKind(current: HostedState) {
  if (current.room.funnel) return "Funnel"
  return current.network.kind === funnelLabel ? "This machine only" : current.network.kind
}

async function confirmLan(dialog: Plugin.Context["ui"]["dialog"], current: HostedState, origin?: string) {
  const needsTrust =
    current.network.kind === "LAN" || (origin !== undefined && classify(origin) === "private" && !isTailnet(origin))
  if (!needsTrust || current.lanConfirmed) return true
  if (!(await dialog.confirm({ title: "Trust this LAN?", message: warning }))) return false
  current.lanConfirmed = true
  return true
}

async function guestInvite(
  dialog: Plugin.Context["ui"]["dialog"],
  current: HostedState,
  useFunnel: boolean,
  insecure = false,
) {
  if (useFunnel) return current.room.inviteGuest()
  if (!insecure && !(await confirmLan(dialog, current))) return undefined
  const line = await current.room.pair()
  const parsed = parseInvite(line)
  if (!parsed) throw new Error("Invalid invite")
  if (!insecure && !(await confirmLan(dialog, current, parsed.origin))) return undefined
  return line
}

export function registerHost(ctx: Plugin.Context, deps: HostDeps = {}) {
  const { dialog, toast } = ctx.ui
  const start = deps.start ?? startHost
  const choices = deps.choices ?? hostChoices
  const [hosted, setHosted] = createSignal<HostedState | undefined>()
  const [inHostedRoom, setInHostedRoom] = createSignal(false)
  let busy = false
  let closed = false

  onCleanup(() => {
    closed = true
    hosted()?.room.stop()
  })

  const show = (title: string, message: string) => {
    const notice = dialog.alert({ title, message })
    dialog.set?.({ size: "xlarge" })
    return notice
  }

  const showInvite = (title: string, line: string, entering: boolean) => {
    const copy = copyFeedback(ctx.renderer.copyToClipboardOSC52(line))
    const next = entering
      ? "Close this dialog to enter your room. Run /exit to return here, or /host later for a new guest invite or to stop sharing."
      : "Run /host again to re-enter the room, get another guest invite, or stop sharing."
    return show(title, `${inviteWarning}\n\n${copy}\n\n${formatInviteLink(line)}\n\n${next}`)
  }

  const enterHostedRoom = async (current: HostedState) => {
    if (closed) return
    const link = await current.room
      .pair()
      .then(parseInvite)
      .catch(() => undefined)
    if (!link) return toast.show({ message: HOST_ENTER_ERRORS.unreachable, variant: "error" })
    setInHostedRoom(true)
    try {
      const result = await openRoom(ctx.renderer, link, {
        spawn: deps.spawn,
        namespace: "host",
        env: { OPENCODE_TOGETHER_PUBLIC_URL: current.room.funnel?.origin },
      })
      if (result !== "ok") toast.show({ message: HOST_ENTER_ERRORS[result], variant: "error" })
    } finally {
      setInHostedRoom(false)
    }
  }

  const manageHostedRoom = async (current: HostedState) => {
    const useFunnel = Boolean(current.room.funnel)
    const pick = dialog.select({
      title: "Your temporary room",
      options: hostMenuOptions({ funnel: useFunnel, networkKind: activeNetworkKind(current) }),
    })
    dialog.set?.({ size: "large" })
    const action = await pick
    if (action === "invite") {
      const line = await guestInvite(dialog, current, useFunnel)
      if (line) await showInvite("New guest invite", line, false)
    } else if (action === "enter") {
      await enterHostedRoom(current)
    } else if (action === "off") {
      await current.room.funnel?.stop()
      toast.show({ message: "Funnel is off. The room is local.", variant: "success" })
    } else if (action === "stop") {
      await current.room.stop()
      setHosted(undefined)
      toast.show({ message: "Stopped sharing the room.", variant: "success" })
    } else if (action === "join") {
      const self = parseInvite(await current.room.pair())
      if (!self) return
      const own = invite({ ...self, urls: [self.origin], expiresInSeconds: 300, insecure: true })
      if (own.kind !== "line") return
      ctx.renderer.copyToClipboardOSC52(own.terminal)
      await show(
        "Join in another terminal (host only)",
        `${HOST_SELF_JOIN_NOTE}\n\nRun in another terminal within 5 minutes:\n\n${own.terminal}`,
      )
    }
  }

  const startHostedRoom = async () => {
    const refuse = () => toast.show({ message: "Open a local session to host a room.", variant: "error" })
    if (process.argv.some((arg) => arg === "--server" || arg.startsWith("--server="))) return refuse()
    const { urls } = await ctx.client.server.info()
    if (urls.length && !urls.some((url) => classify(url) === "loopback")) return refuse()
    const network = await dialog.select({
      title: "Host a room",
      options: choices().map((value) => ({
        title: value.kind,
        description: value.kind === funnelLabel ? "Public via Tailscale" : value.address,
        value,
      })),
    })
    if (!network || closed) return
    if (network.kind === "LAN" && !(await dialog.confirm({ title: "Trust this LAN?", message: warning }))) return
    const share = network.kind === funnelLabel
    if (share && !(await dialog.confirm({ title: "Make this server public?", message: publicWarning }))) return
    const room = await start(network.address, process.cwd(), undefined, share)
    if (closed) return room.stop()
    const next: HostedState = { room, network, lanConfirmed: network.kind === "LAN" }
    setHosted(next)
    await showInvite("Room hosted", room.line, true)
    await enterHostedRoom(next)
  }

  const run = async () => {
    if (busy) return
    busy = true
    try {
      const current = hosted()
      if (current) await manageHostedRoom(current)
      else await startHostedRoom()
    } catch (error) {
      const message =
        error instanceof FunnelError ? error.message : "Could not start the room server or create an invite."
      toast.show({ message, variant: "error" })
    } finally {
      busy = false
    }
  }

  const inviteHosted = async (insecure = false): Promise<HostedInviteResult> => {
    const current = hosted()
    if (!current) return { kind: "none" }
    const line = await guestInvite(dialog, current, Boolean(current.room.funnel), insecure)
    if (!line) return { kind: "declined" }
    const parsed = parseInvite(line)
    if (!parsed) throw new Error("Invalid invite")
    return invite({ ...parsed, urls: [parsed.origin], expiresInSeconds: 300, insecure: true })
  }

  const host = { id: "together.host", title: "Host a room", group: "Room", slash: { name: "host" }, run }
  ctx.keymap.layer(() => ({ mode: "global", commands: [{ ...host, palette: true }] }))
  return { notInHostedRoom: () => hosted() !== undefined && !inHostedRoom(), inviteHosted }
}
