import { afterAll, expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { botSpec, type ExecEvent, type Vm, type VmBackend, vmBackend } from "../../src/vm/index.ts"

export function fakeBackend() {
  const dir = mkdtempSync(join(tmpdir(), "guest-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  for (const source of ["scripts/guest/archive.go", "scripts/guest/agent.go", "test/vm/guest.go"]) {
    copyFileSync(source, join(dir, basename(source)))
  }
  execFileSync("go", ["build", "-o", "fake", "guest.go", "archive.go", "agent.go"], { cwd: dir })
  return vmBackend(
    "fake",
    async () => ({ ok: true }),
    async () => {
      const cwd = await mkdtemp(join(dir, "vm-"))
      const proc = spawn(join(dir, "fake"), { cwd, stdio: ["pipe", "pipe", "inherit"] })
      const stopped = once(proc, "close")
      return {
        input: proc.stdout,
        output: proc.stdin,
        async close() {
          proc.stdin.end()
          await stopped
          await rm(cwd, { recursive: true, force: true })
        },
      }
    },
  )
}

export async function collect(stream: AsyncIterable<ExecEvent>) {
  let stdout = ""
  let stderr = ""
  let code: number | undefined
  for await (const event of stream) {
    if (code !== undefined) throw new Error("Output after exit")
    if ("stdout" in event) stdout += event.stdout
    else if ("stderr" in event) stderr += event.stderr
    else code = event.code
  }
  if (code === undefined) throw new Error("Missing exit code")
  return { stdout, stderr, code }
}

function roundTrip<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value))
  expect(copy).toStrictEqual(value)
  return copy
}

export async function contract(backend: VmBackend, required = false) {
  const { kind } = backend
  const opts = { timeoutMs: 5000 }
  const shell = (script: string) => ["sh", "-c", script, kind === "firecracker" ? "/busybox" : "env"]
  const create = async () => roundTrip(await backend.create(roundTrip(botSpec()), { timeoutMs: 30000 }))
  const exec = (vm: Vm, cmd: string[], options: { timeoutMs: number; stdin?: string } = opts) =>
    collect(backend.exec(vm, cmd, options))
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
      const sleeping = exec(vm, ["sleep", "1"], opts)
      await Promise.race([running.promise, sleeping, trace])
      expect(await status(vm)).toBe("running")
      await expect(exec(vm, ["cat"], opts)).rejects.toThrow("unavailable")
      await expect(backend.get(vm, opts)).rejects.toThrow("unavailable")
      expect((await sleeping).code).toBe(0)
      const result = await exec(vm, ["cat"], { ...opts, stdin })
      expect(result).toEqual({ code: 0, stderr: "", stdout: stdin })
      expect(await status(vm)).toBe("ready")
      expect(await exec(vm, ["false"], opts)).toEqual({ code: 1, stdout: "", stderr: "" })
      if (kind === "firecracker") {
        console.log("Guest cat:", result.stdout.trim())
        const kernel = await exec(vm, ["uname", "-r"], opts)
        expect(kernel.code).toBe(0)
        expect(kernel.stdout.trim()).toMatch(/^6\.1\.188[\w.+-]*$/)
        console.log("Guest kernel", kernel.stdout.trim())
        const env = await exec(vm, ["env"], opts)
        expect(env.stdout.trim()).toBe("LANG=C")
      }
      await backend.stop(vm, opts)
      await backend.stop(vm, opts)
      expect(await status(vm)).toBe("stopped")
      await expect(exec(vm, ["cat"], opts)).rejects.toThrow("unavailable")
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

  test(`${kind} edits a project, streams over 64 KiB and returns the changed tar`, async () => {
    const vm = await create()
    try {
      const binary = Uint8Array.from({ length: 70000 }, (_, i) => i % 256)
      const archive = new Bun.Archive({ "src/message": "before", data: binary })
      await backend.put(vm, await archive.bytes(), opts)
      const script =
        'read -r text < src/message; echo "$text after" > src/message; echo first; echo problem >&2; exit 7'
      const output = await Array.fromAsync(backend.exec(vm, ["sh", "-c", script], opts))
      expect(output).toHaveLength(3)
      expect(output).toContainEqual({ stdout: "first\n" })
      expect(output).toContainEqual({ stderr: "problem\n" })
      expect(output.at(-1)).toEqual({ code: 7 })

      const line = "é".repeat(32769)
      const stdin = `one\n\n${line}\nlast`
      expect(await Array.fromAsync(backend.exec(vm, ["cat"], { ...opts, stdin }))).toEqual([
        { stdout: "one\n" },
        { stdout: "\n" },
        { stdout: `${line}\n` },
        { stdout: "last" },
        { code: 0 },
      ])
      const errors = backend.exec(vm, shell('"$0" cat >&2'), { ...opts, stdin })
      expect(await collect(errors)).toEqual({ stderr: stdin, stdout: "", code: 0 })
      expect((await exec(vm, ["touch", "-d", "@1700000000", "src/message"])).code).toBe(0)
      const files = await new Bun.Archive(await backend.get(vm, opts)).files()
      expect(files.get("src/message")?.lastModified).toBe(1700000000000)
      expect(await files.get("src/message")?.text()).toBe("before after\n")
      expect(await files.get("data")?.bytes()).toEqual(binary)
      expect(await status(vm)).toBe("ready")
    } finally {
      await backend.destroy(vm, opts)
    }
  }, 40000)

  test(`${kind} keeps the previous project when a tar ends between files`, async () => {
    const vm = await create()
    try {
      await backend.put(vm, await new Bun.Archive({ kept: "original" }).bytes(), opts)
      const tar = await new Bun.Archive({ first: new Uint8Array(1024), second: "x" }).bytes()
      const first = tar.slice(0, 512 + 1024)
      await expect(backend.put(vm, first, opts)).rejects.toThrow("Invalid project archive")
      const oneMarker = Buffer.concat([first, Buffer.alloc(512)])
      await expect(backend.put(vm, oneMarker, opts)).rejects.toThrow("Invalid project archive")
      expect((await exec(vm, ["cat", "kept"])).stdout).toBe("original")
    } finally {
      await backend.destroy(vm, opts)
    }
  }, 40000)

  test(`${kind} refuses links on export and replaces them on the next put`, async () => {
    const vm = await create()
    try {
      expect((await exec(vm, ["ln", "-s", "../outside", "link"])).code).toBe(0)
      await expect(backend.get(vm, opts)).rejects.toThrow("Invalid project archive")
      await backend.put(vm, await new Bun.Archive({ "link/file": "safe" }).bytes(), opts)
      expect((await exec(vm, ["cat", "link/file"])).stdout).toBe("safe")
    } finally {
      await backend.destroy(vm, opts)
    }
  }, 40000)

  test(`${kind} delivers a line while the command is running`, async () => {
    const vm = await create()
    try {
      const command = shell('echo early; "$0" sleep 1; printf late >&2')
      const stream = backend.exec(vm, command, opts)[Symbol.asyncIterator]()
      expect((await stream.next()).value).toEqual({ stdout: "early\n" })
      expect(await status(vm)).toBe("running")
      expect((await stream.next()).value).toEqual({ stderr: "late" })
      expect((await stream.next()).value).toEqual({ code: 0 })
      expect(await status(vm)).toBe("ready")
    } finally {
      await backend.destroy(vm, opts)
    }
  }, 40000)

  test(`${kind} times out a stalled command and releases the guest`, async () => {
    const vm = await create()
    try {
      await expect(exec(vm, ["sleep", "1"], { timeoutMs: 100 })).rejects.toThrow("VM timeout")
      expect(await status(vm, "running")).toEqual({ failed: "VM timeout" })
    } finally {
      await backend.destroy(vm, opts)
      await backend.stop(vm, opts)
      expect(await status(vm)).toBe("stopped")
    }
  }, 40000)
}
