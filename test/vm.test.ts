import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { botSpec, localBackend, type Probe, vmBackend } from "../src/vm/index.ts"
import { collect, contract, fakeBackend } from "./vm/contract.ts"

const fake = fakeBackend()
await contract(fake, true)
await contract(localBackend(), process.env.REQUIRE_KVM === "1")

test("a command and stdin survive split and coalesced guest replies", async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  output.on("data", (data) => {
    const { cmd, stdin } = JSON.parse(data)
    const line = JSON.stringify({ stdout: cmd.join(" ") })
    input.write(line.slice(0, 5))
    input.write(`${line.slice(5)}\n${JSON.stringify({ stderr: stdin })}\n{"code":7}\n`)
  })
  const backend = vmBackend(
    "split",
    async () => ({ ok: true }),
    async () => ({ input, output, close: async () => {} }),
  )
  const vm = await backend.create(botSpec(), { timeoutMs: 30000 })
  try {
    const stdin = "a\r\nb\n\x1b[31m"
    const result = await collect(backend.exec(vm, ["custom", "arg"], { stdin, timeoutMs: 5000 }))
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
    async () => ({ input: new PassThrough(), output: new PassThrough(), close: async () => {} }),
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
      return { input: new PassThrough(), output: new PassThrough(), close: async () => closed.resolve() }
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
    async () => ({ input: new PassThrough(), output: new PassThrough(), close: () => closed.promise }),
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
  const backend = fake
  const opts = { timeoutMs: 5000 }
  const vm = await backend.create(botSpec(), opts)
  try {
    await expect(collect(backend.exec(vm, ["cat"], { timeoutMs: 0 }))).rejects.toThrow("Invalid timeout")
    expect(await backend.status(vm, opts)).toBe("ready")
  } finally {
    await backend.destroy(vm, opts)
  }
})

test("an unfinished stream fails the VM instead of giving its next command stale lines", async () => {
  const opts = { timeoutMs: 5000 }
  const vm = await fake.create(botSpec(), opts)
  try {
    for await (const event of fake.exec(vm, ["cat"], { ...opts, stdin: "one\ntwo\n" })) {
      expect(event).toEqual({ stdout: "one\n" })
      break
    }
    expect(await fake.status(vm, opts)).toEqual({ failed: "Command stream closed" })
    await expect(fake.get(vm, opts)).rejects.toThrow("unavailable")
  } finally {
    await fake.destroy(vm, opts)
  }
})
