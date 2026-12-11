// Check 5: from a Desktop GUI plugin, reach the room RPC on a server other than Desktop's own.
// The plugin lists the test server itself, then joins its room and says hello through
// ctx.servers.get(id).client.rpc(...). URL and password are placeholders filled in at test time.
const { Plugin, Server } = require("@opencode/plugin/gui")

const REMOTE = { url: "__URL__", password: "__PASSWORD__" }
const any = { type: "object" }
const Room = {
  id: "together",
  methods: { join: { input: any, output: any }, say: { input: any, output: any }, snapshot: { input: any, output: any } },
  events: { presence: { schema: any }, chat: { schema: any }, beat: { schema: any } },
}

exports.default = Plugin.define({
  setup(ctx) {
    ctx.add(Server, () => ({
      ready: true,
      entries: [{ id: "room-host", name: "Room host", label: "spike", state: "ready", http: REMOTE }],
    }))
    let done = false
    const timer = setInterval(async () => {
      if (done) return
      const ids = ctx.servers.list()
      const id = ids.find((x) => x.endsWith(":room-host"))
      const server = id && ctx.servers.get(id)
      console.log("[together-spike] servers:", JSON.stringify(ids), "picked:", id, "connected:", server?.connected)
      if (!server) return
      done = true
      try {
        const room = server.client.rpc(Room)
        room.events.on("chat", (e) => console.log("[together-spike] heard", e.data.icon, e.data.name + ":", e.data.text))
        const location = { location: { directory: "__DIR__" } }
        const me = await room.join({ name: "Desktop" }, location)
        await room.say({ memberID: me.memberID, secret: me.secret, text: "hello from Desktop" }, location)
        console.log("[together-spike] joined as", me.icon, me.name, me.color)
        ctx.toast.show({ title: "together spike", message: `joined ${server.name} as ${me.icon} ${me.name}` })
      } catch (e) {
        console.log("[together-spike] rpc failed:", String(e?.message ?? e))
        ctx.toast.show({ title: "together spike", message: `rpc failed: ${e?.message ?? e}`, variant: "error" })
      }
    }, 1000)
    return () => clearInterval(timer)
  },
})
