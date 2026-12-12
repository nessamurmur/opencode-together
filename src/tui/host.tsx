import type { Plugin } from "@opencode/plugin/tui"
import { onCleanup } from "solid-js"
import { networks, startHost, warning } from "../host.ts"

export function registerHost(ctx: Plugin.Context) {
  const { dialog, toast } = ctx.ui
  let stop: (() => Promise<void>) | undefined
  let busy = false
  let closed = false
  onCleanup(() => {
    closed = true
    stop?.()
  })

  const run = async () => {
    if (busy) return
    busy = true
    try {
      if (stop) {
        if (
          await dialog.confirm({
            title: "Stop sharing?",
            message: "Disconnect everyone and discard this temporary session.",
          })
        ) {
          await stop()
          stop = undefined
          toast.show({ message: "Stopped sharing the room.", variant: "success" })
        }
        return
      }
      const network = await dialog.select({
        title: "Host a room",
        options: networks().map((value) => ({ title: value.kind, description: value.address, value })),
      })
      if (!network || closed) return
      if (network.kind === "LAN" && !(await dialog.confirm({ title: "Trust this LAN?", message: warning }))) return
      const route = ctx.ui.router.current()
      const location = route.type === "session" ? ctx.data.session.get(route.sessionID)?.location : undefined
      const room = await startHost(network.address, location?.directory ?? process.cwd())
      if (closed) return room.stop()
      stop = room.stop
      const copied = ctx.renderer.copyToClipboardOSC52(room.line)
      const invite = dialog.alert({
        title: "Room hosted",
        message:
          "Send this line privately. Your guest has 5 minutes to paste it in bash or sh with curl, jq and OpenCode. It works once. Guests get full server access and can run commands.\n\n" +
          room.line +
          (copied ? "\n\nCopied if your terminal allows it." : "") +
          "\n\nRun /host again to stop sharing and discard the temporary session.",
      })
      dialog.set({ size: "xlarge" })
      await invite
    } catch {
      toast.show({ message: "Could not host a room. Check that OpenCode is on your PATH.", variant: "error" })
    } finally {
      busy = false
    }
  }
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "together.host", title: "Host a room", group: "Room", slash: { name: "host" }, palette: true, run },
    ],
  }))
}
