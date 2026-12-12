import { afterAll, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { botSpec, localBackend } from "../src/vm/index.ts"
import { collect, contract } from "./vm/contract.ts"

const dir = await mkdtemp(join(tmpdir(), "vfkit-"))
const { platform, arch } = process
const { PATH, XDG_CACHE_HOME } = process.env
afterAll(async () => {
  Object.assign(process, { platform, arch })
  process.env.PATH = PATH
  if (XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = XDG_CACHE_HOME
  await rm(dir, { recursive: true, force: true })
})

for (const source of ["scripts/guest/archive.go", "scripts/guest/agent.go", "test/vm/vfkit.go"]) {
  await copyFile(source, join(dir, basename(source)))
}
execFileSync("go", ["build", "-o", "vfkit", "vfkit.go", "archive.go", "agent.go"], { cwd: dir })
Object.assign(process, { platform: "darwin", arch: "arm64" })
process.env.PATH = `${dir}:${PATH}`
process.env.XDG_CACHE_HOME = dir
const spec = botSpec()
await mkdir(dirname(spec.image), { recursive: true })
await writeFile(spec.image, "")
await writeFile(spec.disk, "")

const opts = { timeoutMs: 5000 }
const backend = localBackend()
await contract(backend, true)

test("Intel Macs report Requires Apple silicon before launch", async () => {
  Object.assign(process, { arch: "x64" })
  try {
    const intel = localBackend()
    expect(intel.kind).toBe("vfkit")
    expect(await intel.probe(opts)).toEqual({ ok: false, reason: "Requires Apple silicon" })
    await expect(intel.create(spec, opts)).rejects.toThrow("Requires Apple silicon")
  } finally {
    Object.assign(process, { arch: "arm64" })
  }
})

test("vfkit refuses persistent homes before launching a disposable VM", async () => {
  await rm(join(dir, "trace"), { force: true })
  for (const id of ["saved", ""]) {
    const create = backend.create(botSpec(id), opts)
    try {
      await expect(create).rejects.toThrow("vfkit does not support persistent bot homes")
      expect(existsSync(join(dir, "trace"))).toBe(false)
    } finally {
      const vm = await create.catch(() => undefined)
      if (vm) await backend.destroy(vm, opts)
    }
  }
})

async function trace(file = "trace") {
  const [argv, ...states] = (await readFile(join(dir, file), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const api = new URL(argv[argv.indexOf("--restful-uri") + 1])
  return { argv, states, sockets: dirname(decodeURIComponent(api.pathname)) }
}

test("vfkit runs cat on one boot when the vsock listener opens late", async () => {
  const file = join(dir, "mode")
  await writeFile(file, "late-vsock")
  try {
    const deadline = performance.now() + 1000
    const vm = await backend.create(spec, { timeoutMs: 1000 })
    try {
      const timeoutMs = Math.floor(deadline - performance.now())
      expect(await collect(backend.exec(vm, ["cat"], { timeoutMs, stdin: "ready" }))).toEqual({
        code: 0,
        stdout: "ready",
        stderr: "",
      })
      expect(performance.now()).toBeLessThan(deadline)
    } finally {
      await backend.destroy(vm, opts)
    }
    const pids = (await readFile(join(dir, "launches"), "utf8")).trim().split("\n").map(Number)
    expect(pids).toHaveLength(1)
    expect(() => process.kill(pids[0], 0)).toThrow(/ESRCH/)
    expect(existsSync((await trace()).sockets)).toBe(false)
  } finally {
    await rm(file)
  }
})

test("vfkit recovers if the guest exits before the vsock listener opens", async () => {
  const file = join(dir, "mode")
  await writeFile(file, "exit-once")
  try {
    const vm = await backend.create(spec, opts)
    try {
      const first = await trace("missed")
      expect(first.states.at(-1)).toBe("VirtualMachineStateRunning")
      expect(existsSync(first.sockets)).toBe(false)
      expect((await trace()).sockets).not.toBe(first.sockets)
      expect(await collect(backend.exec(vm, ["cat"], { ...opts, stdin: "ready" }))).toEqual({
        code: 0,
        stdout: "ready",
        stderr: "",
      })
    } finally {
      await backend.destroy(vm, opts)
    }
  } finally {
    await rm(file, { force: true })
  }
})

test("vfkit boots with a read-only disk, reports running and receives Stop", async () => {
  const mount = join(dir, "a disk")
  const vm = await backend.create({ ...spec, mounts: [mount], vcpus: 2, memMiB: 512 }, opts)
  try {
    const { argv, states } = await trace()
    expect(argv[argv.indexOf("--cpus") + 1]).toBe("2")
    expect(argv[argv.indexOf("--memory") + 1]).toBe("512")
    expect(argv[argv.indexOf("--bootloader") + 1]).toStartWith(`linux,kernel=${spec.image},initrd=${spec.disk},`)
    expect(argv).toContain(`virtio-blk,path=${mount},readonly`)
    expect(states).toEqual(["VirtualMachineStateStarting", "VirtualMachineStateRunning"])
  } finally {
    await backend.destroy(vm, opts)
  }
  const { states, sockets } = await trace()
  expect(states.at(-1)).toBe("Stop")
  expect(existsSync(sockets)).toBe(false)
})

test("a vfkit process that ignores Stop cannot hold the VM open", async () => {
  const file = join(dir, "mode")
  await writeFile(file, "ignore-stop")
  try {
    const vm = await backend.create(spec, opts)
    await backend.destroy(vm, opts)
    const { sockets, states } = await trace()
    expect(states.at(-1)).toBe("Stop")
    expect(existsSync(sockets)).toBe(false)
  } finally {
    await rm(file)
  }
})

for (const mode of ["exit", "error", "no-agent"]) {
  test(`vfkit cleans up a failed boot (${mode})`, async () => {
    const file = join(dir, "mode")
    await writeFile(file, mode)
    try {
      const create = backend.create(spec, { timeoutMs: mode === "no-agent" ? 500 : 3000 })
      await expect(create).rejects.toThrow(mode === "no-agent" ? "VM timeout" : /vfkit/)
      const { sockets } = await trace()
      const limit = AbortSignal.timeout(2000)
      while (existsSync(sockets)) {
        limit.throwIfAborted()
        await Bun.sleep(10)
      }
    } finally {
      await rm(file)
    }
  })
}
