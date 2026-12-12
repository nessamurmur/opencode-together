import { Plugin, Rpc } from "@opencode/plugin"
import { withMemory } from "../src/bots/memory-tools.ts"
import { botMethods } from "../src/bots/rpc.ts"
import { botHandlers } from "../src/bots/server.ts"

export default Plugin.define({
  id: "together",
  async setup(ctx) {
    await ctx.rpc.register(
      Rpc.define({ id: "together", methods: botMethods, events: {} }),
      await withMemory(ctx, botHandlers()),
    )
  },
})
