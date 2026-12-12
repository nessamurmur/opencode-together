import type { Plugin } from "@opencode/plugin/tui"
import { onCleanup } from "solid-js"
import { FunnelError, funnelLabel, publicWarning } from "../funnel.ts"
import { hostChoices, inviteWarning, startHost, warning } from "../host.ts"
import { parseInvite } from "../invite-link.ts"
import { classify } from "./address.ts"
import { invite } from "./invite.ts"

export function registerHost(ctx: Plugin.Context) {
  const { dialog, toast } = ctx.ui
  let room: Awaited<ReturnType<typeof startHost>> | undefined
  let busy = false
  let closed = false
  onCleanup(() => {
    closed = true
    room?.stop()
  })

  const show = (title: string, message: string) => {
    const notice = dialog.alert({ title, message })
    dialog.set({ size: "xlarge" })
    return notice
  }
  const showInvite = (title: string, line: string) => {
    const copied = ctx.renderer.copyToClipboardOSC52(line) ? "Copied if your terminal allows it. " : ""
    const again = room?.funnel
      ? "Run /host again to join, get a new guest invite, or stop sharing."
      : "Run /host again to join or stop sharing."
    return show(title, `${inviteWarning}\n\n${line}\n\n${copied}${again}`)
  }
  const run = async () => {
    if (busy) return
    busy = true
    try {
      if (room) {
        const action = await dialog.select({
          title: "Your temporary room",
          options: [
            { title: "Join in another terminal", value: "join" },
            ...(room.funnel
              ? [
                  { title: "New guest invite", value: "invite" },
                  { title: "Turn off Funnel", description: "Keep the room local", value: "off" },
                ]
              : []),
            { title: "Stop sharing", description: "Disconnect and discard session", value: "stop" },
          ],
        })
        if (action === "invite") {
          await showInvite("New guest invite", await room.inviteGuest())
        } else if (action === "off") {
          await room.funnel?.stop()
          toast.show({ message: "Funnel is off. The room is local.", variant: "success" })
        } else if (action === "stop") {
          await room.stop()
          room = undefined
          toast.show({ message: "Stopped sharing the room.", variant: "success" })
        } else if (action === "join") {
          const self = parseInvite(await room.pair())
          if (!self) return
          const own = invite({ ...self, urls: [self.origin], expiresInSeconds: 300, insecure: true })
          if (own.kind !== "line") return
          ctx.renderer.copyToClipboardOSC52(own.terminal)
          await show("Run in another terminal within 5 minutes", own.terminal)
        }
        return
      }
      const refuse = () => toast.show({ message: "Open a local session to host a room.", variant: "error" })
      if (process.argv.some((arg) => arg === "--server" || arg.startsWith("--server="))) return refuse()
      const { urls } = await ctx.client.server.info()
      if (urls.length && !urls.some((url) => classify(url) === "loopback")) return refuse()
      const network = await dialog.select({
        title: "Host a room",
        options: hostChoices().map((value) => ({
          title: value.kind,
          description: value.kind === funnelLabel ? "Public via Tailscale" : value.address,
          value,
        })),
      })
      if (!network || closed) return
      if (network.kind === "LAN" && !(await dialog.confirm({ title: "Trust this LAN?", message: warning }))) return
      const share = network.kind === funnelLabel
      if (share && !(await dialog.confirm({ title: "Make this server public?", message: publicWarning }))) return
      room = await startHost(network.address, process.cwd(), undefined, share)
      if (closed) return room.stop()
      await showInvite("Room hosted", room.line)
    } catch (error) {
      const message =
        error instanceof FunnelError ? error.message : "Could not start the room server or create an invite."
      toast.show({ message, variant: "error" })
    } finally {
      busy = false
    }
  }
  const host = { id: "together.host", title: "Host a room", group: "Room", slash: { name: "host" }, run }
  ctx.keymap.layer(() => ({ mode: "global", commands: [{ ...host, palette: true }] }))
}
