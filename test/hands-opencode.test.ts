import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { openBotChat } from "../src/bots/chat.ts"
import { handPermissions } from "../src/bots/hands.ts"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"
import { botSpec, localBackend } from "../src/vm/index.ts"
import { botChatServer } from "./bot-chat-server.ts"
import { buildFake } from "./vm/fake.ts"

if (process.env.REQUIRE_KVM === "1" && !Bun.which("opencode")) throw new Error("OpenCode required")

if (Bun.which("opencode")) {
  test("OpenCode offers only the four registered VM tools to a bot with explicit grants", async () => {
    await using server = botChatServer(1)
    const available = await localBackend().probe({ timeoutMs: 5000 })
    if (!available.ok && process.env.REQUIRE_KVM === "1") throw new Error(available.reason)
    if (available.ok) {
      const cache = join(server.home, ".cache", "opencode-together")
      mkdirSync(cache, { recursive: true })
      symlinkSync(dirname(botSpec().image), join(cache, "vm"))
    } else buildFake(server.home)
    const fixture = join(server.home, ".config", "opencode", "plugins", "hands")
    mkdirSync(fixture)
    const bots = resolve(import.meta.dir, "../src/bots")
    writeFileSync(
      join(fixture, "package.json"),
      JSON.stringify({ name: "hands", type: "module", exports: "./index.ts" }),
    )
    writeFileSync(
      join(fixture, "index.ts"),
      `
      import { Plugin } from "@opencode/plugin"
      import { registerHands } from ${JSON.stringify(join(bots, "hands.ts"))}
      import { botHandlers } from ${JSON.stringify(join(bots, "server.ts"))}
      import { botHands } from ${JSON.stringify(join(bots, "hands-vm.ts"))}
      import { processBackend } from ${JSON.stringify(resolve(import.meta.dir, "vm/fake.ts"))}
      export default Plugin.define({ id: "hands", setup: (ctx) => registerHands(ctx, botHandlers(), ${available.ok ? "undefined" : "botHands(processBackend(process.env.HOME))"}) })
    `,
    )
    const { client, project } = await server.start()
    const { location } = await client.session.create({ location: { directory: project } })
    const rpc = client.rpc(Together)
    const bot = (await retryUnavailable(() =>
      rpc.createBot({ name: "Scout", job: "Test project changes." }, { location }),
    )) as Bot
    const { id: sessionID } = await openBotChat(client, bot, location)
    await client.session.update({ sessionID, permissions: handPermissions })
    writeFileSync(join(project, "value"), "before\n")
    writeFileSync(join(project, "test.sh"), '[ "$(cat value)" = after ] && cat result')
    server.calls.push(
      { name: "vm_read", input: { path: "value" } },
      { name: "vm_patch", input: { path: "value", oldText: "before", newText: "after" } },
      { name: "vm_write", input: { path: "result", content: "tests passed\n" } },
      { name: "vm_bash", input: { command: "sh test.sh" } },
    )
    const text = "Check the project, edit the value and run its tests."
    await client.session.prompt({ sessionID, text })
    await client.experimental.session.wait({ sessionID })
    const request = server.requests.find((r) => r.messages.some((m) => m.role === "user" && m.content === text))
    const tools = request?.tools?.map((t) => t.function.name).sort()
    expect(tools).toEqual(["vm_bash", "vm_patch", "vm_read", "vm_write"])
    console.log("OpenCode with explicit grants:", tools?.join(", "))
    const results = server.requests
      .at(-1)
      ?.messages.filter((m) => m.role === "tool")
      .map((m) => m.content)
    expect(results).toEqual(["before\n", "Wrote value", "Wrote result", "Exit code 0\ntests passed\n"])
    console.log(available.ok ? "Firecracker" : "Fake backend", results?.map((result) => result.trim()).join(", "))
    expect(readFileSync(join(project, "value"), "utf8")).toBe("before\n")
    expect(await Bun.file(join(project, "result")).exists()).toBeFalse()
    console.log("Host value is still before. No result file on host.")
  }, 90000)
}
