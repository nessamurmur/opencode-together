import { FunnelError, funnelLabel, publicWarning } from "../funnel.ts"
import { hostChoices, inviteWarning, startHost, warning } from "../host.ts"

function hostIpc() {
  const { Ipc } = require("@opencode/plugin/gui")
  const { Schema } = require("effect")
  return Ipc.define({ id: "together.host", methods: { open: { input: Schema.String } } })
}

export function withHost(plugin) {
  return {
    setup(ctx) {
      const { Command } = require("@opencode/plugin/gui")
      ctx.add(Command, {
        id: "host",
        title: "Host a room",
        section: "session",
        get enabled() {
          return !!ctx.sessions.current()?.server.local
        },
        run: () => ctx.main(hostIpc()).open(ctx.sessions.current().directory),
      })
      return plugin.setup(ctx)
    },
    main(ctx) {
      const { clipboard, dialog } = require("electron")
      let room
      let busy = false
      ctx.provide(hostIpc(), {
        async open(directory, caller) {
          if (busy) return
          busy = true
          const window = ctx.windows.get(caller.window)
          const show = async (message, buttons, detail) => {
            const options = { message, buttons, detail, cancelId: buttons.length - 1 }
            return (await dialog.showMessageBox(window, options)).response
          }
          const showInvite = (title, line) => {
            clipboard.writeText(line)
            const again = room.funnel
              ? "Choose Host a room again to join, get a new guest invite, or stop sharing."
              : "Choose Host a room again to join the room or stop sharing."
            return show(title, ["OK"], `${inviteWarning}\n\n${line}\n\n${again}`)
          }
          try {
            if (room) {
              const detail = "Stopping disconnects everyone and discards this temporary session."
              const buttons = ["Copy my pairing link"]
              if (room.funnel) buttons.push("New guest invite", "Turn off Funnel")
              buttons.push("Stop sharing", "Cancel")
              const action = buttons[await show("Your room", buttons, detail)]
              if (action === "New guest invite") await showInvite("Guest invite copied.", await room.inviteGuest())
              if (action === "Turn off Funnel") await room.funnel?.stop()
              if (action === "Copy my pairing link") clipboard.writeText((await room.pair()).split("#")[1])
              if (action === "Stop sharing") {
                await room.stop()
                room = undefined
              }
              return
            }
            const choices = hostChoices()
            const labels = choices.map(({ kind, address }) => (kind === funnelLabel ? kind : `${kind} · ${address}`))
            const access = "Guests get full server access and can run commands."
            const network = choices[await show("Host a room", [...labels, "Cancel"], access)]
            if (!network) return
            if (network.kind === "LAN" && (await show("Trust this LAN?", ["Host on LAN", "Cancel"], warning)) !== 0)
              return
            const share = network.kind === funnelLabel
            if (share && (await show("Make this server public?", ["Enable Funnel", "Cancel"], publicWarning)) !== 0)
              return
            const hosted = await startHost(network.address, directory, ctx.cli.command, share)
            if (caller.signal.aborted) return hosted.stop()
            room = hosted
            await showInvite("Room hosted. Invite copied.", room.line)
          } catch (error) {
            await show(error instanceof FunnelError ? error.message : "Could not host a room.", ["OK"])
          } finally {
            busy = false
          }
        },
      })
      return () => room?.stop()
    },
  }
}
