import { expect, jest, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botSpec, localBackend, vmBackend } from "../src/vm/index.ts"
import { collect } from "./vm/contract.ts"

const opts = { timeoutMs: 30_000 }

test("concurrent first use boots once, activity resets idle and reuse waits for shutdown", async () => {
  const closed = Promise.withResolvers<void>()
  const running = Promise.withResolvers<void>()
  const input = new PassThrough()
  const output = new PassThrough()
  output.on("data", () => running.resolve())
  let starts = 0
  const backend = vmBackend(
    "delayed",
    async () => ({ ok: true }),
    async () => {
      starts++
      return { input, output, close: () => closed.promise }
    },
  )
  const use = () => backend.create(botSpec("a"), opts)
  expect(starts).toBe(0)
  jest.useFakeTimers()
  try {
    const [vm, same] = await Promise.all([use(), use()])
    expect(starts).toBe(1)
    expect(same).toEqual(vm)
    jest.advanceTimersByTime(299_999)
    const command = collect(backend.exec(vm, ["true"], opts))
    await running.promise
    jest.advanceTimersByTime(2)
    expect(await backend.status(vm, opts)).toBe("running")
    input.write('{"code":0}\n')
    expect((await command).code).toBe(0)
    jest.advanceTimersByTime(299_999)
    expect(await backend.status(vm, opts)).toBe("ready")
    jest.advanceTimersByTime(1)
    expect(await backend.status(vm, opts)).toBe("stopped")
    const next = use()
    await backend.status(vm, opts)
    expect(starts).toBe(1)
    closed.resolve()
    const fresh = await next
    expect(fresh.id).not.toBe(vm.id)
    expect(starts).toBe(2)
    await backend.destroy(fresh, opts)
  } finally {
    closed.resolve()
    jest.useRealTimers()
  }
})

test("failed first use leaves the bot free to retry", async () => {
  let failed = false
  const backend = vmBackend(
    "retry",
    async () => ({ ok: true }),
    async () => {
      if (!failed) {
        failed = true
        throw new Error("Boot failed")
      }
      return { input: new PassThrough(), output: new PassThrough(), close: async () => {} }
    },
  )
  const use = () => backend.create(botSpec("retry"), opts)
  await expect(use()).rejects.toThrow("Boot failed")
  const vm = await use()
  expect(await backend.status(vm, opts)).toBe("ready")
  await backend.destroy(vm, opts)
})

if (process.platform === "linux" && process.arch === "x64") {
  for (const phase of ["launch", "a quiet command"]) {
    test(`a host crash during ${phase} frees the same bot disk`, async () => {
      const data = await mkdtemp(join(tmpdir(), "launcher-"))
      const dir = join(data, "opencode-together", "vm")
      const disk = join(dir, `${createHash("sha256").update("a").digest("hex")}.ext4`)
      try {
        await mkdir(dir, { recursive: true })
        await writeFile(disk, "saved")
        await writeFile(join(dir, "firecracker"), "#!/bin/sh\necho running >&3\nexec sleep 5\n", { mode: 0o700 })
        const host = Bun.spawn([process.execPath, "test/vm/fake-home.ts"], {
          env: { ...process.env, XDG_DATA_HOME: data, XDG_CACHE_HOME: data, TMPDIR: data },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "inherit",
        })
        const reader = host.stdout.getReader()
        const next = async () => new TextDecoder().decode((await reader.read()).value)
        try {
          expect(await next()).toBe("waiting\n")
          if (phase === "a quiet command") {
            host.stdin.write("go\n")
            await host.stdin.flush()
            expect(await next()).toBe("running\n")
            expect(Bun.spawnSync(["flock", "-n", disk, "true"]).exitCode).toBe(1)
          }
        } finally {
          host.kill("SIGKILL")
          await host.exited
          host.stdin.end()
        }
        expect(host.signalCode).toBe("SIGKILL")
        if (phase === "launch") expect(await next()).toBe("")
        const restart = Bun.spawnSync(["flock", "-w", "1", disk, "cat", disk])
        expect(restart.exitCode).toBe(0)
        expect(restart.stdout.toString()).toBe("saved")
      } finally {
        await rm(data, { recursive: true, force: true })
      }
    })
  }
}

const probe = await localBackend().probe(opts)
if (!probe.ok && process.env.REQUIRE_KVM === "1") throw new Error(probe.reason)
if (probe.ok) {
  function start(data: string, id: string, script: string, stdin = "") {
    return Bun.spawn([process.execPath, "test/vm/home.ts", id, script], {
      env: { ...process.env, XDG_DATA_HOME: data, TMPDIR: data },
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "inherit",
    })
  }
  async function boot(data: string, id: string, script: string, stdin = "") {
    const proc = start(data, id, script, stdin)
    const output = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    return output
  }

  test("a host crash during a quiet command releases the bot disk", async () => {
    const data = await mkdtemp(join(tmpdir(), "crash-"))
    try {
      const host = start(data, "a", 'echo saved > "$HOME/note" && echo ready && /busybox sleep 30')
      try {
        const { value } = await host.stdout.getReader().read()
        expect(new TextDecoder().decode(value)).toBe("ready\n")
      } finally {
        host.kill("SIGKILL")
        await host.exited
      }
      expect(host.signalCode).toBe("SIGKILL")
      expect(await boot(data, "a", '/busybox cat "$HOME/note"')).toBe("saved\n")
    } finally {
      await rm(data, { recursive: true, force: true })
    }
  }, 80_000)

  test("Firecracker keeps separate homes across guest and server restarts", async () => {
    await hegel.testAsync(
      async (tc) => {
        const note = `saved\n${tc.draw(gs.text({ codec: "utf-8", maxSize: 256 }), "note")}`
        const data = await mkdtemp(join(tmpdir(), "homes-"))
        try {
          await boot(data, "a", '/busybox cat > "$HOME/note" && echo temporary > scratch', note)
          await boot(data, "b", 'test ! -e "$HOME/note" && echo private > "$HOME/note"')
          const result = await boot(data, "a", 'test ! -e scratch && /busybox cat "$HOME/note"')
          expect(result).toBe(note)
        } finally {
          await rm(data, { recursive: true, force: true })
        }
      },
      { testCases: 4 },
    )
  }, 120_000)
} else {
  test.skip(`Firecracker home: ${probe.reason}`, () => {})
}
