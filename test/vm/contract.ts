import { expect, test } from "bun:test"
import { botSpec, type ExecResult, type VmBackend } from "../../src/vm/index.ts"

export async function guest([command, arg]: string[], stdin: string): Promise<ExecResult> {
  if (command === "cat") return { code: 0, stdout: stdin, stderr: "" }
  if (command === "false") return { code: 1, stdout: "", stderr: "" }
  if (command === "sleep") {
    await Bun.sleep(Number(arg) * 1000)
    return { code: 0, stdout: "", stderr: "" }
  }
  throw new Error(`Unexpected command ${command}`)
}

export async function contract(backend: VmBackend, required = false) {
  const { kind } = backend
  const probe = await backend.probe()
  if (!probe.ok) {
    if (required) throw new Error(`${kind}: ${probe.reason}`)
    test.skip(`${kind}: ${probe.reason}`, () => {})
    test(`${kind} refuses to create a guest when unavailable`, async () => {
      await expect(backend.create(botSpec())).rejects.toThrow(probe.reason)
    })
    return
  }

  test(`${kind} runs commands without logging stdin and stops idempotently`, async () => {
    const vm = await backend.create(botSpec())
    const logs: string[] = []
    const trace = (async () => {
      for await (const line of vm.logs()) {
        logs.push(line)
        if (kind === "firecracker") console.log(line)
      }
    })()
    try {
      expect(vm.id).toBeTruthy()
      expect(vm.status()).toBe("ready")
      const opts = { timeoutMs: 5000 }
      const stdin = "Hello from stdin\n"
      const echo = vm.exec(["cat"], { ...opts, stdin })
      expect(vm.status()).toBe("running")
      await expect(vm.exec(["cat"], opts)).rejects.toThrow("unavailable")
      const result = await echo
      expect(result).toEqual({ code: 0, stderr: "", stdout: stdin })
      expect(vm.status()).toBe("ready")
      expect(await vm.exec(["false"], opts)).toEqual({ code: 1, stdout: "", stderr: "" })
      if (kind === "firecracker") {
        console.log("Guest cat:", result.stdout.trim())
        const kernel = await vm.exec(["uname", "-r"], opts)
        expect(kernel.code).toBe(0)
        expect(kernel.stdout.trim()).toMatch(/^6\.1\.188[\w.+-]*$/)
        console.log("Guest kernel", kernel.stdout.trim())
        const env = await vm.exec(["env"], opts)
        expect(env.stdout.trim()).toBe("LANG=C")
      }
      await vm.stop()
      await vm.stop()
      expect(vm.status()).toBe("stopped")
      await expect(vm.exec(["cat"], opts)).rejects.toThrow("unavailable")
    } finally {
      await Promise.all([vm.destroy(), vm.destroy()])
      await trace
    }
    expect(logs).toContain("Guest agent ready")
    expect(logs).toContain("Guest exit code 0")
    expect(logs.join("\n")).not.toContain("Hello from stdin")
    if (kind === "firecracker") {
      expect(logs).toContain("Bot guest booted")
      expect(logs).toContain("Guest stopped cleanly")
    }
  }, 40000)

  test(`${kind} caps output at 64 KiB per stream`, async () => {
    const vm = await backend.create(botSpec())
    try {
      const stdin = "é".repeat(32768)
      const cat = (input: string) => vm.exec(["cat"], { stdin: input, timeoutMs: 5000 })
      expect((await cat(stdin)).stdout).toBe(stdin)
      await expect(cat(`${stdin}x`)).rejects.toThrow("output limit")
      expect(vm.status()).toEqual({ failed: "output limit" })
    } finally {
      await vm.destroy()
      expect(vm.status()).toBe("stopped")
    }
  }, 40000)

  test(`${kind} times out a stalled command and releases the guest`, async () => {
    const vm = await backend.create(botSpec())
    try {
      await expect(vm.exec(["sleep", "1"], { timeoutMs: 10 })).rejects.toThrow("VM timeout")
      expect(vm.status()).toEqual({ failed: "VM timeout" })
    } finally {
      await vm.destroy()
      await vm.stop()
      expect(vm.status()).toBe("stopped")
    }
  }, 40000)
}
