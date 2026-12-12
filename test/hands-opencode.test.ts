import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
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
    const available = await localBackend().probe({ timeoutMs: 5000 })
    if (!available.ok && process.env.REQUIRE_KVM === "1") throw new Error(available.reason)
    const calls = [
      { name: "vm_read", args: { path: "value" } },
      { name: "vm_patch", args: { path: "value", oldText: "before", newText: "after" } },
      { name: "vm_write", args: { path: "result", content: "tests passed\n" } },
      { name: "vm_bash", args: { command: "./test.sh" } },
    ]
    await using server = botChatServer(
      1,
      (request) =>
        request.tools?.some((tool) => tool.function.name === "vm_bash") ? (calls.shift() ?? "Done.") : "No tools.",
      available.ok ? "bot-memory-server.ts" : "hands-fake-server.ts",
    )
    if (available.ok) {
      const cache = join(server.home, ".cache", "opencode-together")
      mkdirSync(cache, { recursive: true })
      symlinkSync(dirname(botSpec().image), join(cache, "vm"))
    } else buildFake(server.home)
    const { client, project } = await server.start()
    const { location } = await client.session.create({ location: { directory: project } })
    const rpc = client.rpc(Together)
    const bot = (await retryUnavailable(() =>
      rpc.createBot({ name: "Scout", job: "Test project changes." }, { location }),
    )) as Bot
    const { id: sessionID } = await openBotChat(client, bot, location)
    await client.session.update({ sessionID, permissions: handPermissions })
    writeFileSync(join(project, "value"), "before\n")
    writeFileSync(join(project, "test.sh"), '#!/bin/sh\n[ "$(cat value)" = after ] && cat result', { mode: 0o755 })
    const text = "Check the project, edit the value and run its tests."
    await client.session.prompt({ sessionID, text })
    await client.experimental.session.wait({ sessionID })
    const turns = server.requests.filter((r) => r.messages.some((m) => m.role === "user" && m.content === text))
    expect(turns.length).toBeGreaterThan(0)
    for (const turn of turns) {
      expect(turn.tools?.map((tool) => tool.function.name).sort()).toEqual([
        "vm_bash",
        "vm_patch",
        "vm_read",
        "vm_write",
      ])
    }
    console.log(
      "OpenCode with explicit grants:",
      turns[0].tools
        ?.map((tool) => tool.function.name)
        .sort()
        .join(", "),
    )
    const results = turns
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
