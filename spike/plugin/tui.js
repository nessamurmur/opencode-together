// TUI part: join the room as a member, show roster and chat as toasts, and send chat with `/say <text>`.
// Check 2 probe: with $TOGETHER_SPIKE_LOG set, also log what the prompt holds and where the caret is,
// read from an undocumented renderer field.
import { appendFileSync } from "node:fs"
import { userInfo } from "node:os"
import { Plugin } from "@opencode/plugin/tui"
import { Room } from "./rpc.js"

export default Plugin.define({
  id: "together",
  setup(ctx) {
    const log = (entry) => process.env.TOGETHER_SPIKE_LOG && appendFileSync(process.env.TOGETHER_SPIKE_LOG, JSON.stringify({ ...entry, at: Date.now() }) + "\n")
    const room = ctx.client.rpc(Room)
    const where = () => (ctx.location ? { location: ctx.location } : undefined)
    const name = process.env.TOGETHER_NAME ?? userInfo().username
    let me

    const offPresence = room.events.on("presence", (e) => {
      const roster = e.data.members.map((m) => `${m.icon} ${m.name}`).join("  ")
      log({ roster })
      ctx.ui.toast.show({ title: "In the room", message: roster, duration: 6000 })
    })
    const offChat = room.events.on("chat", (e) => {
      log({ chat: `${e.data.icon} ${e.data.name}: ${e.data.text}` })
      ctx.ui.toast.show({ title: `${e.data.icon} ${e.data.name}`, message: e.data.text, duration: 10000 })
    })

    // The plugin loads lazily per directory on the server, so the first calls can fail until it is up.
    ;(async () => {
      for (let i = 0; i < 40 && !me; i++) {
        me = await room.join({ name }, where()).catch(() => undefined)
        if (!me) await new Promise((r) => setTimeout(r, 250))
      }
      log({ joined: me ? `${me.icon} ${me.name} ${me.color}` : "failed" })
    })()

    const say = {
      id: "together.say",
      title: "Say something to the room",
      group: "Room",
      palette: true,
      slash: { name: "say", arguments: true },
      run: async (text) => {
        if (!me || !text?.trim()) return
        await room.say({ memberID: me.memberID, secret: me.secret, text: text.trim() }, where())
      },
    }
    const stopSlot = ctx.ui.slot({
      append: "app",
      render() {
        ctx.keymap.layer(() => ({ mode: "global", commands: [say] }))
        return null
      },
    })

    let last = ""
    const timer = process.env.TOGETHER_SPIKE_LOG
      ? setInterval(() => {
          const editor = ctx.renderer.currentFocusedEditor
          const seen = editor ? { text: editor.plainText, cursorOffset: editor.cursorOffset } : { editor: null }
          const line = JSON.stringify(seen)
          if (line !== last) log(seen)
          last = line
        }, 250)
      : undefined

    return () => {
      clearInterval(timer)
      offPresence()
      offChat()
      stopSlot()
    }
  },
})
