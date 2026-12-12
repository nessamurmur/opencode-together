import { once } from "node:events"
import { access, mkdtemp, rm } from "node:fs/promises"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import type { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"
import { botSpec, type VmBackend, type VmSpec, vmBackend } from "./index.ts"

export function vfkitArgs(spec: VmSpec, dir: string): string[] {
  if (spec.botId !== undefined) throw new Error("vfkit does not support persistent bot homes")
  if (spec.network !== "off" || spec.env.LANG !== "C") throw new Error("Unsupported guest policy")
  for (const path of [dir, spec.image, spec.disk, ...spec.mounts]) {
    if (!isAbsolute(path) || resolve(path) !== path || path.includes("\0") || /[,"\r\n]/.test(path)) {
      throw new Error("Invalid vfkit path")
    }
  }
  return [
    "--cpus",
    String(spec.vcpus),
    "--memory",
    String(spec.memMiB),
    "--bootloader",
    `linux,kernel=${spec.image},initrd=${spec.disk},cmdline="panic=1 quiet"`,
    "--restful-uri",
    `unix://${pathToFileURL(join(dir, "api")).pathname}`,
    "--device",
    `virtio-vsock,port=52,socketURL=${join(dir, "v")}`,
    ...spec.mounts.flatMap((path) => ["--device", `virtio-blk,path=${path},readonly`]),
  ]
}

const stateURL = "http://unix/vm/state"

async function waitForBoot(unix: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted()
    try {
      const response = await fetch(stateURL, { unix, signal, redirect: "error" })
      if (!response.ok) throw new Error(`vfkit state failed (${response.status})`)
      const reply = await response.json()
      if (!reply || typeof reply !== "object" || !("state" in reply)) throw new Error("Invalid vfkit state")
      const { state } = reply
      if (state === "VirtualMachineStateRunning") return
      if (state !== "VirtualMachineStateStarting" && state !== "VirtualMachineStateStopped") {
        throw new Error("vfkit failed to start")
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED" && error.code !== "ECONNRESET") throw error
    }
    await Bun.sleep(25)
  }
}

async function launch(spec: VmSpec, logs: PassThrough, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "bot-"))
  const unix = join(dir, "api")
  const boot = new AbortController()
  const earlyExit = new Error("vfkit exited during boot")
  const connected = Promise.withResolvers<Socket>()
  let guest: Socket | undefined
  const server = createServer((socket) => {
    guest = socket
    socket.on("error", () => socket.destroy())
    connected.resolve(socket)
  })
  server.maxConnections = 1
  let proc: Bun.Subprocess | undefined
  try {
    const args = vfkitArgs(spec, dir)
    server.listen(join(dir, "v"))
    await once(server, "listening")
    signal.throwIfAborted()
    const child = Bun.spawn(["vfkit", ...args], {
      env: { LANG: "C", PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore"],
      signal,
      killSignal: "SIGKILL",
    })
    proc = child
    const [socket] = await Promise.race([
      Promise.all([connected.promise, waitForBoot(unix, boot.signal)]),
      child.exited.then(() => {
        throw earlyExit
      }),
    ])
    if (socket.destroyed) throw new Error("Guest disconnected")
    logs.write("Bot guest booted")
    async function close() {
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000)
      try {
        await fetch(stateURL, {
          unix,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: "Stop" }),
          redirect: "error",
          signal: AbortSignal.timeout(1000),
        }).catch(() => {})
        socket.destroy()
        if ((await child.exited) === 0) logs.write("Guest stopped cleanly")
      } finally {
        clearTimeout(timer)
        await rm(dir, { recursive: true, force: true })
      }
    }
    return { input: socket, output: socket, close }
  } catch (error) {
    guest?.destroy()
    proc?.kill("SIGKILL")
    await proc?.exited
    await rm(dir, { recursive: true, force: true })
    if (error === earlyExit && !guest) return
    throw error
  } finally {
    boot.abort()
    server.close()
  }
}

export function vfkitBackend(): VmBackend {
  return vmBackend(
    "vfkit",
    async () => {
      if (process.platform !== "darwin" || process.arch !== "arm64")
        return { ok: false, reason: "Requires Apple silicon" }
      if (!Bun.which("vfkit", { PATH: process.env.PATH })) return { ok: false, reason: "Install vfkit on PATH" }
      const spec = botSpec()
      try {
        await Promise.all([access(spec.image), access(spec.disk)])
        return { ok: true }
      } catch {
        return { ok: false, reason: "Missing arm64 kernel or initrd" }
      }
    },
    async (spec, logs, signal) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted()
        const guest = await launch(spec, logs, signal)
        if (guest) return guest
      }
      throw new Error("vfkit exited before the guest connected")
    },
  )
}
