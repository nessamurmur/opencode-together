import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin, Rpc } from "@opencode/plugin"
import { registerHands } from "../src/bots/hands.ts"
import { botHands } from "../src/bots/hands-vm.ts"
import { botMethods } from "../src/bots/rpc.ts"
import { botHandlers, setupBots } from "../src/bots/server.ts"
import { processBackend } from "./vm/fake.ts"

export default Plugin.define({
  id: "together",
  async setup(ctx) {
    const fake = await Bun.file(join(homedir(), "fake")).exists()
    const handlers = fake ? botHandlers() : await setupBots(ctx)
    if (fake) await registerHands(ctx, handlers, botHands(processBackend(homedir())))
    await ctx.rpc.register(Rpc.define({ id: "together", methods: botMethods, events: {} }), handlers)
  },
})
