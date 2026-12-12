import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botSpec, fakeBackend, localBackend } from "../../src/vm/index.ts"
import { guest } from "../../test/vm/contract.ts"

for (const backend of [fakeBackend(guest), localBackend()]) {
  const probe = await backend.probe()
  if (!probe.ok) {
    test.skip(`${backend.kind} exec: ${probe.reason}`, () => {})
    continue
  }
  test(`${backend.kind} returns the exit code and exact output of each command`, async () => {
    const vm = await backend.create(botSpec())
    try {
      await hegel.testAsync(async (tc) => {
        const stdin = tc.draw(gs.text({ codec: "utf-8", maxSize: 256 }), "stdin")
        const command = tc.draw(gs.sampledFrom(["cat", "false"]), "command")
        const result = await vm.exec([command], { stdin, timeoutMs: 5000 })
        expect(result).toEqual(
          command === "cat" ? { code: 0, stdout: stdin, stderr: "" } : { code: 1, stdout: "", stderr: "" },
        )
        expect(vm.status()).toBe("ready")
      })
    } finally {
      await vm.destroy()
    }
  }, 60000)
}
