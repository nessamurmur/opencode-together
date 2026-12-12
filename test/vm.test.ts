import { expect, test } from "bun:test"
import { botSpec, fakeBackend, localBackend } from "../src/vm/index.ts"
import { contract, guest } from "./vm/contract.ts"

await contract(fakeBackend(guest), true)
await contract(localBackend(), process.env.REQUIRE_KVM === "1")

test("the fake runs the supplied handler with the full command and stdin", async () => {
  const backend = fakeBackend((cmd, stdin) => ({ code: 7, stdout: cmd.join(" "), stderr: stdin }))
  const vm = await backend.create(botSpec())
  try {
    const stdin = "a\r\nb\n\x1b[31m"
    const result = await vm.exec(["custom", "arg"], { stdin, timeoutMs: 5000 })
    expect(result).toEqual({ code: 7, stdout: "custom arg", stderr: stdin })
  } finally {
    await vm.destroy()
  }
})
