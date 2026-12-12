import { expect, test } from "bun:test"
import { botSpec, localBackend, type Probe, vmBackend } from "../src/vm/index.ts"
import { contract, fakeBackend, guest } from "./vm/contract.ts"

await contract(fakeBackend(guest), true)
await contract(localBackend(), process.env.REQUIRE_KVM === "1")

test("the fake runs the supplied handler with the full command and stdin", async () => {
  const backend = fakeBackend((cmd, stdin) => ({ code: 7, stdout: cmd.join(" "), stderr: stdin }))
  const vm = await backend.create(botSpec(), { timeoutMs: 30000 })
  try {
    const stdin = "a\r\nb\n\x1b[31m"
    const result = await backend.exec(vm, ["custom", "arg"], { stdin, timeoutMs: 5000 })
    expect(result).toEqual({ code: 7, stdout: "custom arg", stderr: stdin })
  } finally {
    await backend.destroy(vm, { timeoutMs: 5000 })
  }
})

test("probe and create time out even if the backend never answers", async () => {
  const probe = Promise.withResolvers<Probe>()
  const backend = vmBackend(
    "stalled",
    () => probe.promise,
    async () => ({ send: guest, close: async () => {} }),
  )
  const opts = { timeoutMs: 10 }
  await expect(backend.probe(opts)).rejects.toThrow("VM timeout")
  await expect(backend.create(botSpec(), opts)).rejects.toThrow("VM timeout")
  probe.resolve({ ok: true })
})

test("a guest that finishes booting after the deadline is closed", async () => {
  const boot = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const backend = vmBackend(
    "late",
    async () => ({ ok: true }),
    async () => {
      await boot.promise
      return { send: guest, close: async () => closed.resolve() }
    },
  )
  await expect(backend.create(botSpec(), { timeoutMs: 10 })).rejects.toThrow("VM timeout")
  boot.resolve()
  await closed.promise
})

test("idle logs and repeated cleanup calls each have their own deadline", async () => {
  const closed = Promise.withResolvers<void>()
  const backend = vmBackend(
    "slow",
    async () => ({ ok: true }),
    async () => ({ send: guest, close: () => closed.promise }),
  )
  const opts = { timeoutMs: 10 }
  const vm = await backend.create(botSpec(), opts)
  try {
    await expect(Array.fromAsync(backend.logs(vm, opts))).rejects.toThrow("VM timeout")
    await expect(backend.stop(vm, opts)).rejects.toThrow("VM timeout")
    await expect(backend.destroy(vm, opts)).rejects.toThrow("VM timeout")
  } finally {
    closed.resolve()
    await backend.destroy(vm, opts)
  }
})

test("an invalid command timeout leaves the guest ready", async () => {
  const backend = fakeBackend(guest)
  const opts = { timeoutMs: 5000 }
  const vm = await backend.create(botSpec(), opts)
  try {
    await expect(backend.exec(vm, ["cat"], { timeoutMs: 0 })).rejects.toThrow("Invalid timeout")
    expect(await backend.status(vm, opts)).toBe("ready")
  } finally {
    await backend.destroy(vm, opts)
  }
})
