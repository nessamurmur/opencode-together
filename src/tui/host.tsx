import type { Plugin } from "@opencode/plugin/tui"
import { onCleanup } from "solid-js"
import { networks, startHost, warning } from "../host.ts"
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
  const run = async () => {
    if (busy) return
    busy = true
    try {
      if (room) {
        const action = await dialog.select({
          title: "Your temporary room",
          options: [
            { title: "Join in another terminal", value: "join" },
            { title: "Stop sharing", description: "Disconnect everyone and discard this session", value: "stop" },
          ],
        })
        if (action === "stop") {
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
      const { urls } = await ctx.client.server.info()
      if (urls.length && !urls.some((url) => classify(url) === "loopback"))
        return toast.show({ message: "Open a local session to host a room.", variant: "error" })
      const network = await dialog.select({
        title: "Host a room",
        options: networks().map((value) => ({ title: value.kind, description: value.address, value })),
      })
      if (!network || closed) return
      if (network.kind === "LAN" && !(await dialog.confirm({ title: "Trust this LAN?", message: warning }))) return
      room = await startHost(network.address, process.cwd())
      if (closed) return room.stop()
      const copied = ctx.renderer.copyToClipboardOSC52(room.line) ? "Copied if your terminal allows it. " : ""
      const access =
        "Send this link privately. It works once within 5 minutes. Guests get full server access and can run commands."
      await show("Room hosted", `${access}\n\n${room.line}\n\n${copied}Run /host again to join or stop sharing.`)
    } catch {
      toast.show({ message: "Could not start the room server or create an invite.", variant: "error" })
    } finally {
      busy = false
    }
  }
  const host = { id: "together.host", title: "Host a room", group: "Room", slash: { name: "host" }, run }
  ctx.keymap.layer(() => ({ mode: "global", commands: [{ ...host, palette: true }] }))
}
