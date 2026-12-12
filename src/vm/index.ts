import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { access, constants, mkdtemp, rm } from "node:fs/promises"
import { request } from "node:http"
import { createServer, type Socket } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { PassThrough } from "node:stream"
import { stripVTControlCharacters } from "node:util"

export type VmSpec = {
  image: string
  disk: string
  vcpus: number
  memMiB: number
  mounts: readonly string[]
  network: "off"
  env: { LANG: "C" }
}
export type Probe = { ok: true } | { ok: false; reason: string }
export type VmStatus = "creating" | "booting" | "ready" | "running" | "stopped" | { failed: string }
export type ExecResult = { code: number; stdout: string; stderr: string }
export type Vm = {
  readonly id: string
  status(): VmStatus
  exec(cmd: string[], opts: { timeoutMs: number; stdin?: string }): Promise<ExecResult>
  logs(): AsyncIterable<string>
  stop(): Promise<void>
  destroy(): Promise<void>
}
export type VmBackend = {
  readonly kind: string
  probe(): Promise<Probe>
  create(spec: VmSpec): Promise<Vm>
}

const cache = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "opencode-together", "vm")
export function botSpec(): VmSpec {
  return {
    image: join(cache(), "kernel"),
    disk: join(cache(), "initrd"),
    vcpus: 1,
    memMiB: 256,
    mounts: [],
    network: "off",
    env: { LANG: "C" },
  }
}

const count = 'length && !n["s"$0]++ { row[++size]=$0 } END { for (i=1; i<=size; i++) print n["s"row[i]] " × " row[i] }'

const plain = (text: string) => stripVTControlCharacters(text).replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, "")

export async function runRoutine(vm: Vm, input: string) {
  if (Buffer.byteLength(input) > 65536) throw new Error("Invalid command")
  const result = await vm.exec(["awk", count], { stdin: plain(input), timeoutMs: 5000 })
  if (result.code !== 0) throw new Error("Could not count observations")
  return plain(result.stdout).replace(/\n$/, "")
}

async function deadline<T>(p: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("VM timeout")), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

type Send = (cmd: string[], stdin: string) => Promise<ExecResult>
function machine(send: Send, close: () => Promise<void>, logs = new PassThrough({ objectMode: true })): Vm {
  let state: VmStatus = "ready"
  let stopping: Promise<void> | undefined
  function stop() {
    state = "stopped"
    stopping ??= close().finally(() => logs.end())
    return stopping
  }
  logs.write("Guest agent ready")
  return {
    id: crypto.randomUUID(),
    status: () => state,
    logs: () => logs,
    stop,
    destroy: stop,
    async exec(cmd, { timeoutMs, stdin = "" }) {
      if (state !== "ready") throw new Error("VM unavailable")
      if (!cmd.length || Buffer.byteLength(stdin) > 65536 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
        throw new Error("Invalid command")
      state = "running"
      logs.write("Running command")
      try {
        const result = await deadline(send(cmd, stdin), timeoutMs)
        if (stopping) throw new Error("VM stopped")
        logs.write(`Guest exit code ${result.code}`)
        state = "ready"
        return result
      } catch (error) {
        if (!stopping) {
          await stop()
          state = { failed: error instanceof Error ? error.message : "Guest failed" }
        }
        throw error
      }
    },
  }
}

export function fakeBackend(): VmBackend {
  return {
    kind: "fake",
    probe: async () => ({ ok: true }),
    create: async () =>
      machine(
        async ([app, arg], stdin) => {
          let stdout = stdin
          if (app === "awk" && arg === count) {
            const rows = new Map<string, number>()
            for (const line of stdin.split("\n")) if (line) rows.set(line, (rows.get(line) ?? 0) + 1)
            stdout = Array.from(rows, ([line, n]) => `${n} × ${line}\n`).join("")
          } else if (app === "sleep") await Bun.sleep(Number(arg) * 1000)
          else if (app !== "cat") return { code: 1, stderr: "", stdout: "" }
          if (Buffer.byteLength(stdout) > 65536) throw new Error("output limit")
          return { code: 0, stderr: "", stdout }
        },
        async () => {},
      ),
  }
}

async function firecracker(spec: VmSpec, api: string, socket: string) {
  const put = async (path: string, body: object) => {
    const call = request({ socketPath: api, path: `/${path}`, method: "PUT", signal: AbortSignal.timeout(3000) })
    const result = once(call, "response")
    call.end(JSON.stringify(body))
    const [response] = await result
    response.resume()
    if (response.statusCode !== 204) throw new Error(`Firecracker ${path} failed (${response.statusCode})`)
  }
  await put("machine-config", { vcpu_count: spec.vcpus, mem_size_mib: spec.memMiB })
  await put("boot-source", {
    kernel_image_path: spec.image,
    initrd_path: spec.disk,
    boot_args: "console=ttyS0 reboot=k panic=1 quiet",
  })
  for (const [i, image] of spec.mounts.entries()) {
    await put(`drives/${i}`, { drive_id: String(i), path_on_host: image, is_root_device: false, is_read_only: true })
  }
  await put("vsock", { guest_cid: 3, uds_path: socket })
  await put("actions", { action_type: "InstanceStart" })
}

function reply(line: string): ExecResult {
  const data = JSON.parse(line) as Partial<ExecResult> & { error?: string }
  if (data?.error === "output limit") throw new Error("output limit")
  if (
    typeof data?.code !== "number" ||
    !Number.isInteger(data.code) ||
    typeof data.stdout !== "string" ||
    typeof data.stderr !== "string" ||
    Buffer.byteLength(data.stdout) > 65536 ||
    Buffer.byteLength(data.stderr) > 65536
  )
    throw new Error("Invalid guest response")
  return { code: data.code, stdout: data.stdout, stderr: data.stderr }
}

export function localBackend(): VmBackend {
  const bin = join(cache(), "firecracker")
  return {
    kind: "firecracker",
    async probe() {
      if (process.platform !== "linux" || process.arch !== "x64") return { ok: false, reason: "Requires x86-64 Linux" }
      try {
        await access("/dev/kvm", constants.R_OK | constants.W_OK)
      } catch {
        return { ok: false, reason: "no KVM" }
      }
      const spec = botSpec()
      try {
        await Promise.all([access(bin, constants.X_OK), access(spec.image), access(spec.disk)])
        return { ok: true }
      } catch {
        return { ok: false, reason: "Run python3 scripts/vm-image.py" }
      }
    },
    async create(spec) {
      const available = await this.probe()
      if (!available.ok) throw new Error(available.reason)
      if (spec.network !== "off" || spec.env.LANG !== "C") throw new Error("Unsupported guest policy")
      const dir = await mkdtemp(join(tmpdir(), "bot-"))
      const api = join(dir, "api")
      const vsock = join(dir, "v")
      const server = createServer()
      const proc = spawn(bin, ["--api-sock", api, "--enable-pci"], {
        env: { LANG: "C" },
        stdio: ["ignore", "pipe", "ignore"],
      })
      const logs = new PassThrough({ objectMode: true })
      createInterface({ input: proc.stdout }).on("line", (line) => {
        if (line === "Bot guest booted") logs.write(line)
      })
      const exited = once(proc, "close")
        .then(([code]) => code)
        .catch(() => -1)
      let socket: Socket | undefined
      async function close() {
        server.close()
        socket?.end()
        if (!socket) proc.kill("SIGKILL")
        const code = await deadline(exited, 2000).catch(() => {
          proc.kill("SIGKILL")
          return exited
        })
        if (code === 0) logs.write("Guest stopped cleanly")
        await rm(dir, { recursive: true, force: true })
      }
      async function boot() {
        server.listen(`${vsock}_52`)
        await once(server, "listening")
        const guest = once(server, "connection")
        for (let n = 0; n < 100 && !existsSync(api); n++) await Bun.sleep(20)
        await firecracker(spec, api, vsock)
        return (await guest)[0] as Socket
      }
      try {
        const stopped = exited.then(() => Promise.reject(new Error("VM exited during boot")))
        socket = await deadline(Promise.race([boot(), stopped]), 20000)
        socket.setEncoding("utf8")
        socket.on("error", () => socket?.destroy())
        const guest = socket
        return machine(
          async (cmd, stdin) => {
            guest.write(`${JSON.stringify({ cmd, stdin, lang: spec.env.LANG })}\n`)
            let line = ""
            for await (const data of guest.iterator({ destroyOnReturn: false })) {
              line += data
              if (line.length > 1048576) throw new Error("Invalid guest response")
              if (line.endsWith("\n")) return reply(line)
            }
            throw new Error("Guest disconnected")
          },
          close,
          logs,
        )
      } catch (error) {
        await close()
        throw error
      }
    },
  }
}

if (import.meta.main) {
  const backend = localBackend()
  const probe = await backend.probe()
  if (!probe.ok) {
    console.error(probe.reason)
    process.exit(1)
  }
  const input = await Bun.stdin.slice(0, 65537).text()
  const vm = await backend.create(botSpec())
  const trace = (async () => {
    for await (const line of vm.logs()) console.error(line)
  })()
  try {
    console.log(await runRoutine(vm, input))
  } finally {
    await vm.destroy()
    await trace
  }
}
