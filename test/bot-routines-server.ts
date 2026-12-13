import { Plugin, Rpc } from "@opencode/plugin"
import { botMethods } from "../src/bots/rpc.ts"
import { setupBots } from "../src/bots/server.ts"

export default Plugin.define({
  id: "together",
  async setup(ctx) {
    await ctx.rpc.register(
      Rpc.define({ id: "together", methods: botMethods, events: {} }),
      await setupBots(ctx, async () => {
        throw new Error("No room")
      }),
    )
  },
})
