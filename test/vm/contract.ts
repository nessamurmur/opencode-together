import { expect, test } from "bun:test"
import { botSpec, runRoutine, type VmBackend } from "../../src/vm/index.ts"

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

  test(`${kind} counts feedback in its own VM without logging observations`, async () => {
    const spec = botSpec()
    const vm = await backend.create(JSON.parse(JSON.stringify(spec)))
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
      const stdin = "Résumé missing\nExport is blank\nRésumé missing\n"
      const echo = vm.exec(["cat"], { ...opts, stdin })
      expect(vm.status()).toBe("running")
      await expect(vm.exec(["cat"], opts)).rejects.toThrow("unavailable")
      expect(await echo).toEqual({ code: 0, stderr: "", stdout: stdin })
      expect(vm.status()).toBe("ready")
      expect((await vm.exec(["false"], opts)).code).not.toBe(0)
      if (kind === "firecracker") {
        const kernel = await vm.exec(["uname", "-r"], opts)
        expect(kernel.stdout).toStartWith("6.1.188")
        console.log("Guest kernel", kernel.stdout.trim())
        const env = await vm.exec(["env"], opts)
        expect(env.stdout.trim()).toBe("LANG=C")
      }
      const mixed = "\r\nExport failed\r\nExport failed\n"
      expect(await runRoutine(vm, mixed)).toBe("2 × Export failed")
      const controls = "\u001b[31mExport\u001b[0m\u0000 \u202efailed\nExport failed"
      expect(await runRoutine(vm, controls)).toBe("2 × Export failed")
      const result = await runRoutine(vm, stdin)
      expect(result).toBe("2 × Résumé missing\n1 × Export is blank")
      if (kind === "firecracker") console.log(`Feedback routine\n${result}`)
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
    expect(logs.join("\n")).not.toContain("Résumé")
    if (kind === "firecracker") {
      expect(logs).toContain("Bot guest booted")
      expect(logs).toContain("Guest stopped cleanly")
    }
  }, 40000)

  test(`${kind} refuses oversized input and caps returned output`, async () => {
    const vm = await backend.create(botSpec())
    try {
      await expect(runRoutine(vm, "é".repeat(32769))).rejects.toThrow("Invalid command")
      await expect(runRoutine(vm, "\r\n".repeat(32769))).rejects.toThrow("Invalid command")
      const stdin = "x".repeat(65536)
      expect((await vm.exec(["cat"], { stdin, timeoutMs: 5000 })).stdout).toEqual(stdin)
      await expect(runRoutine(vm, stdin)).rejects.toThrow("output limit")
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
