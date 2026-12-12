import type { Plugin } from "@opencode/plugin"
import * as Schema from "effect/Schema"
import { localBackend } from "../vm/index.ts"
import { botHands, type HandCall } from "./hands-vm.ts"
import type { BotList } from "./rpc.ts"

const key = Symbol.for("opencode-together/hands@1")
const shared = globalThis as typeof globalThis & { [key]?: ReturnType<typeof botHands> }

shared[key] ??= botHands(localBackend())
const local = shared[key]

export const handPermissions = [
  { action: "*", resource: "*", effect: "deny" },
  ...["vm_bash", "vm_read", "vm_write", "vm_patch"].map((action) => ({
    action,
    resource: "*",
    effect: "allow" as const,
  })),
] as const

export async function registerHands(
  ctx: Plugin.Context,
  handlers: { listBots(input: object): Promise<BotList> },
  run = local,
) {
  async function execute({ sessionID, agent }: { sessionID: string; agent: string }, call: HandCall) {
    const session = await ctx.session.get({ sessionID })
    const id = session.metadata?.botID
    if (
      typeof id !== "string" ||
      sessionID !== `ses_bot_${id}` ||
      agent !== `together-${id}` ||
      session.agent !== agent ||
      session.location.directory !== ctx.location.directory ||
      !(await handlers.listBots({})).bots.some((bot) => bot.id === id)
    )
      throw new Error("Open this bot in its own chat.")
    return { content: await run(id, session.location.directory, call) }
  }

  await ctx.tool.transform((tools) => {
    const path = Schema.String
    tools.add({
      name: "vm_bash",
      description: "Run a BusyBox sh command in your VM's project copy. Only $HOME persists after shutdown.",
      input: Schema.Struct({ command: Schema.String }),
      options: { permission: "vm_bash", codemode: { pinned: true } },
      execute: ({ command }, context) => execute(context, { name: "vm_bash", command }),
    })
    tools.add({
      name: "vm_read",
      description: "Read a text file or list a directory in your VM. Use a project-relative path or . for the root.",
      input: Schema.Struct({ path }),
      options: { permission: "vm_read", codemode: { pinned: true } },
      execute: ({ path }, context) => execute(context, { name: "vm_read", path }),
    })
    tools.add({
      name: "vm_write",
      description: "Create or overwrite a text file in your VM at a project-relative path.",
      input: Schema.Struct({ path, content: Schema.String }),
      options: { permission: "vm_write", codemode: { pinned: true } },
      execute: ({ path, content }, context) => execute(context, { name: "vm_write", path, content }),
    })
    tools.add({
      name: "vm_patch",
      description: "Replace one unique occurrence of oldText with newText in a project-relative UTF-8 file in your VM.",
      input: Schema.Struct({ path, oldText: Schema.String, newText: Schema.String }),
      options: { permission: "vm_patch", codemode: { pinned: true } },
      execute: ({ path, oldText, newText }, context) => execute(context, { name: "vm_patch", path, oldText, newText }),
    })
  })
}
