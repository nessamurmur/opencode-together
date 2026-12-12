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
        const message = "Disconnect everyone and discard this temporary session."
        if (await dialog.confirm({ title: "Stop sharing?", message })) {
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
          "Send this link privately. It works once within 5 minutes. Guests get full server access and can run commands.\n\n" +
          room.line +
          (copied ? "\n\nCopied if your terminal allows it." : "") +
          "\n\nRun /host again to stop sharing and discard the temporary session.",
      })
      dialog.set({ size: "xlarge" })
      await invite
    } catch {
      toast.show({ message: "Could not start the room server or create an invite.", variant: "error" })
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
