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
export type Vm = { readonly id: string }
type Timeout = { timeoutMs: number }
export type VmBackend = {
  readonly kind: string
  probe(opts: Timeout): Promise<Probe>
  create(spec: VmSpec, opts: Timeout): Promise<Vm>
  status(vm: Vm, opts: Timeout): Promise<VmStatus>
  exec(vm: Vm, cmd: string[], opts: Timeout & { stdin?: string }): Promise<ExecResult>
  logs(vm: Vm, opts: Timeout): AsyncIterable<string>
  stop(vm: Vm, opts: Timeout): Promise<void>
  destroy(vm: Vm, opts: Timeout): Promise<void>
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

function checkTimeout(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new Error("Invalid timeout")
}

async function deadline<T>(ms: number, run: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
  checkTimeout(ms)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("VM timeout")
      reject(error)
      controller.abort(error)
    }, ms)
  })
  try {
    return await Promise.race([run(controller.signal), timeout])
  } finally {
    clearTimeout(timer)
  }
}

type Guest = {
  send(cmd: string[], stdin: string): ExecResult | Promise<ExecResult>
  close(): Promise<void>
}

type Machine = { guest: Guest; state: VmStatus; logs: PassThrough; stopping?: Promise<void> }

function close(machine: Machine) {
  machine.stopping ??= machine.guest.close().finally(() => machine.logs.end())
  return machine.stopping
}

export function vmBackend(
  kind: string,
  probe: () => Promise<Probe>,
  start: (spec: VmSpec, logs: PassThrough, signal: AbortSignal) => Promise<Guest>,
): VmBackend {
  const machines = new Map<string, Machine>()
  function stop({ id }: Vm, { timeoutMs }: Timeout) {
    return deadline(timeoutMs, () => {
      const machine = machines.get(id)
      if (!machine) return
      machine.state = "stopped"
      return close(machine)
    })
  }
  return {
    kind,
    probe: ({ timeoutMs }) => deadline(timeoutMs, probe),
    create: (spec, { timeoutMs }) =>
      deadline(timeoutMs, async (signal) => {
        const available = await probe()
        if (!available.ok) throw new Error(available.reason)
        signal.throwIfAborted()
        const logs = new PassThrough({ objectMode: true })
        const guest = await start(spec, logs, signal)
        if (signal.aborted) {
          await guest.close()
          signal.throwIfAborted()
        }
        const id = crypto.randomUUID()
        machines.set(id, { guest, logs, state: "ready" })
        logs.write("Guest agent ready")
        return { id }
      }),
    status: ({ id }, { timeoutMs }) => deadline<VmStatus>(timeoutMs, () => machines.get(id)?.state ?? "stopped"),
    async *logs({ id }, { timeoutMs }) {
      const logs = machines.get(id)?.logs
      if (!logs) throw new Error("VM unavailable")
      checkTimeout(timeoutMs)
      const timer = setTimeout(() => logs.destroy(new Error("VM timeout")), timeoutMs)
      try {
        yield* logs
      } finally {
        clearTimeout(timer)
      }
    },
    stop,
    async destroy(vm, opts) {
      await stop(vm, opts)
      machines.delete(vm.id)
    },
    async exec({ id }, cmd, { timeoutMs, stdin = "" }) {
      const machine = machines.get(id)
      if (machine?.state !== "ready") throw new Error("VM unavailable")
      if (!cmd.length) throw new Error("Invalid command")
      try {
        const result = await deadline(timeoutMs, () => {
          machine.state = "running"
          machine.logs.write("Running command")
          return machine.guest.send(cmd, stdin)
        })
        if (machine.stopping) throw new Error("VM stopped")
        if (Buffer.byteLength(result.stdout) > 65536 || Buffer.byteLength(result.stderr) > 65536)
          throw new Error("output limit")
        machine.logs.write(`Guest exit code ${result.code}`)
        machine.state = "ready"
        return result
      } catch (error) {
        if (machine.state !== "ready" && !machine.stopping) {
          machine.state = { failed: error instanceof Error ? error.message : "Guest failed" }
          close(machine).catch(() => {})
        }
        throw error
      }
    },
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
  const { code, stdout, stderr, error } = JSON.parse(line)
  if (error === "output limit") throw new Error(error)
  if (!Number.isInteger(code) || typeof stdout !== "string" || typeof stderr !== "string")
    throw new Error("Invalid guest response")
  return { code, stdout, stderr }
}

export function localBackend(): VmBackend {
  const bin = join(cache(), "firecracker")
  return vmBackend(
    "firecracker",
    async () => {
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
    async (spec, logs, signal) => {
      if (spec.network !== "off" || spec.env.LANG !== "C") throw new Error("Unsupported guest policy")
      const dir = await mkdtemp(join(tmpdir(), "bot-"))
      const api = join(dir, "api")
      const vsock = join(dir, "v")
      const server = createServer()
      const proc = spawn(bin, ["--api-sock", api, "--enable-pci"], {
        env: { LANG: "C" },
        stdio: ["ignore", "pipe", "ignore"],
      })
      createInterface({ input: proc.stdout }).on("line", (line) => {
        if (line === "Bot guest booted") logs.write(line)
      })
      const exited = once(proc, "close").catch(() => [-1])
      let socket: Socket | undefined
      async function close() {
        server.close()
        socket?.end()
        if (!socket) proc.kill("SIGKILL")
        const [code] = await deadline(2000, () => exited).catch(() => {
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
        signal.throwIfAborted()
        signal.addEventListener("abort", () => proc.kill("SIGKILL"), { once: true })
        const stopped = exited.then(() => Promise.reject(new Error("VM exited during boot")))
        socket = await deadline(20000, () => Promise.race([boot(), stopped]))
        socket.setEncoding("utf8")
        socket.on("error", () => socket?.destroy())
        const guest = socket
        const send: Guest["send"] = async (cmd, stdin) => {
          guest.write(`${JSON.stringify({ cmd, stdin, lang: spec.env.LANG })}\n`)
          let line = ""
          for await (const data of guest.iterator({ destroyOnReturn: false })) {
            line += data
            if (line.length > 1048576) throw new Error("Invalid guest response")
            if (line.endsWith("\n")) return reply(line)
          }
          throw new Error("Guest disconnected")
        }
        return { send, close }
      } catch (error) {
        await close()
        throw error
      }
    },
  )
}
