import { networks, startHost, warning } from "../host.ts"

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
          const show = async (message, buttons, detail) => {
            const { response } = await dialog.showMessageBox(ctx.windows.get(caller.window), {
              message,
              detail,
              buttons,
              cancelId: buttons.length - 1,
            })
            return response
          }
          try {
            if (room) {
              const message = "Disconnect everyone and discard this temporary session?"
              if ((await show(message, ["Stop sharing", "Cancel"])) === 0) {
                await room.stop()
                room = undefined
              }
              return
            }
            const choices = networks()
            const labels = choices.map(({ kind, address }) => `${kind} · ${address}`)
            const response = await show(
              "Host a room",
              [...labels, "Cancel"],
              "Guests get full server access and can run commands.",
            )
            const network = choices[response]
            if (!network) return
            if (network.kind === "LAN" && (await show("Trust this LAN?", ["Host on LAN", "Cancel"], warning)) !== 0)
              return
            const hosted = await startHost(network.address, directory, ctx.cli.command)
            if (caller.signal.aborted) return hosted.stop()
            room = hosted
            clipboard.writeText(room.line)
            await show(
              "Room hosted. Invite copied.",
              ["OK"],
              `Send this line privately. Your guest has 5 minutes to paste it in bash or sh with curl, jq and OpenCode. It works once.\n\n${room.line}\n\nChoose Host a room again to stop sharing and discard the temporary session.`,
            )
          } catch {
            await show("Could not host a room.", ["OK"])
          } finally {
            busy = false
          }
        },
      })
      return () => room?.stop()
    },
  }
}
