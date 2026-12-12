import { expect, test } from "bun:test"
import { botSpec, type ExecResult, type Vm, type VmBackend, vmBackend } from "../../src/vm/index.ts"

export async function guest([command, arg]: string[], stdin: string): Promise<ExecResult> {
  if (command === "cat") return { code: 0, stdout: stdin, stderr: "" }
  if (command === "false") return { code: 1, stdout: "", stderr: "" }
  if (command === "sleep") {
    await Bun.sleep(Number(arg) * 1000)
    return { code: 0, stdout: "", stderr: "" }
  }
  throw new Error(`Unexpected command ${command}`)
}

export function fakeBackend(send: (cmd: string[], stdin: string) => ExecResult | Promise<ExecResult>) {
  return vmBackend(
    "fake",
    async () => ({ ok: true }),
    async () => ({ send, close: async () => {} }),
  )
}

function roundTrip<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value))
  expect(copy).toStrictEqual(value)
  return copy
}

export async function contract(backend: VmBackend, required = false) {
  const { kind } = backend
  const opts = { timeoutMs: 5000 }
  const create = async () => roundTrip(await backend.create(roundTrip(botSpec()), { timeoutMs: 30000 }))
  async function status(vm: Vm, pending?: "running") {
    const limit = AbortSignal.timeout(opts.timeoutMs)
    let state = await backend.status(vm, opts)
    while (state === pending) {
      limit.throwIfAborted()
      await Bun.sleep(5)
      state = await backend.status(vm, opts)
    }
    return roundTrip(state)
  }
  const probe = await backend.probe(opts)
  if (!probe.ok) {
    if (required) throw new Error(`${kind}: ${probe.reason}`)
    test.skip(`${kind}: ${probe.reason}`, () => {})
    test(`${kind} refuses to create a guest when unavailable`, async () => {
      await expect(create()).rejects.toThrow(probe.reason)
    })
    return
  }

  test(`${kind} runs commands with a JSON handle, keeps stdin out of logs and stops idempotently`, async () => {
    const vm = await create()
    const logs: string[] = []
    const running = Promise.withResolvers<void>()
    const trace = (async () => {
      for await (const line of backend.logs(vm, opts)) {
        logs.push(line)
        if (line === "Running command") running.resolve()
        if (kind === "firecracker") console.log(line)
      }
    })()
    try {
      expect(vm.id).toBeTruthy()
      expect(await status(vm)).toBe("ready")
      const stdin = "Hello from stdin\n"
      const sleeping = backend.exec(vm, ["sleep", "1"], opts)
      await Promise.race([running.promise, sleeping, trace])
      expect(await status(vm)).toBe("running")
      await expect(backend.exec(vm, ["cat"], opts)).rejects.toThrow("unavailable")
      expect((await sleeping).code).toBe(0)
      const result = await backend.exec(vm, ["cat"], { ...opts, stdin })
      expect(result).toEqual({ code: 0, stderr: "", stdout: stdin })
      expect(await status(vm)).toBe("ready")
      expect(await backend.exec(vm, ["false"], opts)).toEqual({ code: 1, stdout: "", stderr: "" })
      if (kind === "firecracker") {
        console.log("Guest cat:", result.stdout.trim())
        const kernel = await backend.exec(vm, ["uname", "-r"], opts)
        expect(kernel.code).toBe(0)
        expect(kernel.stdout.trim()).toMatch(/^6\.1\.188[\w.+-]*$/)
        console.log("Guest kernel", kernel.stdout.trim())
        const env = await backend.exec(vm, ["env"], opts)
        expect(env.stdout.trim()).toBe("LANG=C")
      }
      await backend.stop(vm, opts)
      await backend.stop(vm, opts)
      expect(await status(vm)).toBe("stopped")
      await expect(backend.exec(vm, ["cat"], opts)).rejects.toThrow("unavailable")
    } finally {
      await Promise.all([backend.destroy(vm, opts), backend.destroy(vm, opts)])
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
    const vm = await create()
    try {
      const stdin = "é".repeat(32768)
      const cat = (input: string) => backend.exec(vm, ["cat"], { stdin: input, timeoutMs: 5000 })
      expect((await cat(stdin)).stdout).toBe(stdin)
      await expect(cat(`${stdin}x`)).rejects.toThrow("output limit")
      expect(await status(vm)).toEqual({ failed: "output limit" })
    } finally {
      await backend.destroy(vm, opts)
      expect(await status(vm)).toBe("stopped")
    }
  }, 40000)

  test(`${kind} times out a stalled command and releases the guest`, async () => {
    const vm = await create()
    try {
      await expect(backend.exec(vm, ["sleep", "1"], { timeoutMs: 100 })).rejects.toThrow("VM timeout")
      expect(await status(vm, "running")).toEqual({ failed: "VM timeout" })
    } finally {
      await backend.destroy(vm, opts)
      await backend.stop(vm, opts)
      expect(await status(vm)).toBe("stopped")
    }
  }, 40000)
}
