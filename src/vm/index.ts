import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { access, constants, link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { request } from "node:http"
import { createServer, type Socket } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { PassThrough, type Readable, type Writable } from "node:stream"
import { promisify } from "node:util"

export type VmSpec = {
  botId?: string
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
export type ExecEvent = { stdout: string } | { stderr: string } | { code: number }
export type Vm = { readonly id: string }
type Timeout = { timeoutMs: number }
export type VmBackend = {
  readonly kind: string
  probe(opts: Timeout): Promise<Probe>
  create(spec: VmSpec, opts: Timeout): Promise<Vm>
  status(vm: Vm, opts: Timeout): Promise<VmStatus>
  exec(vm: Vm, cmd: string[], opts: Timeout & { stdin?: string }): AsyncIterable<ExecEvent>
  put(vm: Vm, archive: Uint8Array, opts: Timeout): Promise<void>
  get(vm: Vm, opts: Timeout): Promise<Uint8Array>
  logs(vm: Vm, opts: Timeout): AsyncIterable<string>
  stop(vm: Vm, opts: Timeout): Promise<void>
  destroy(vm: Vm, opts: Timeout): Promise<void>
}

const cache = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "opencode-together", "vm")
export function botSpec(botId?: string): VmSpec {
  return {
    ...(botId === undefined ? {} : { botId }),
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

const maxTar = 8 << 20
const maxFrame = 12 << 20
type GuestRequest = { cmd: string[]; stdin: string } | { put: string } | { get: true }

type Guest = {
  input: Readable
  output: Writable
  close(): Promise<void>
}

type Machine = Vm & {
  guest: Guest
  state: VmStatus
  logs: PassThrough
  stopping?: Promise<void>
  botId?: string
  idle?: ReturnType<typeof setTimeout>
}

export function vmBackend(
  kind: string,
  probe: () => Promise<Probe>,
  start: (spec: VmSpec, logs: PassThrough, signal: AbortSignal) => Promise<Guest>,
): VmBackend {
  const machines = new Map<string, Machine>()
  const bots = new Map<string, Promise<Machine>>()

  function close(machine: Machine) {
    clearTimeout(machine.idle)
    machine.stopping ??= machine.guest.close().finally(() => {
      if (machine.botId !== undefined) bots.delete(machine.botId)
      machine.logs.end()
    })
    return machine.stopping
  }

  function resetIdle(machine: Machine) {
    if (machine.botId === undefined || machine.state !== "ready") return
    clearTimeout(machine.idle)
    machine.idle = setTimeout(() => {
      machine.state = "stopped"
      close(machine).then(
        () => machines.delete(machine.id),
        () => {
          machine.state = { failed: "VM shutdown failed" }
        },
      )
    }, 300_000)
  }

  async function boot(spec: VmSpec, signal: AbortSignal) {
    const available = await probe()
    if (!available.ok) throw new Error(available.reason)
    signal.throwIfAborted()
    const logs = new PassThrough({ objectMode: true })
    const guest = await start(spec, logs, signal)
    if (signal.aborted) {
      await guest.close()
      signal.throwIfAborted()
    }
    guest.input.setEncoding("utf8")
    const id = crypto.randomUUID()
    const machine: Machine = { id, botId: spec.botId, guest, logs, state: "ready" }
    machines.set(id, machine)
    logs.write("Guest agent ready")
    return machine
  }

  function create(spec: VmSpec, { timeoutMs }: Timeout) {
    const { botId } = spec
    return deadline(timeoutMs, async (signal) => {
      if (botId === undefined) return { id: (await boot(spec, signal)).id }
      for (;;) {
        let pending = bots.get(botId)
        if (!pending) {
          pending = boot(spec, signal)
          bots.set(botId, pending)
          const forget = () => {
            if (bots.get(botId) === pending) bots.delete(botId)
          }
          signal.addEventListener("abort", forget, { once: true })
          pending.catch(forget)
        }
        const machine = await pending
        signal.throwIfAborted()
        if (!machine.stopping) {
          resetIdle(machine)
          return { id: machine.id }
        }
        await machine.stopping
        signal.throwIfAborted()
      }
    })
  }

  function stop({ id }: Vm, { timeoutMs }: Timeout) {
    return deadline(timeoutMs, () => {
      const machine = machines.get(id)
      if (!machine) return
      machine.state = "stopped"
      return close(machine)
    })
  }
  async function* exchange({ id }: Vm, message: GuestRequest, { timeoutMs }: Timeout) {
    const machine = machines.get(id)
    if (machine?.state !== "ready") throw new Error("VM unavailable")
    checkTimeout(timeoutMs)
    clearTimeout(machine.idle)
    machine.state = "running"
    const { input, output } = machine.guest
    function fail(reason: string) {
      if (machine?.state !== "running") return
      machine.state = { failed: reason }
      close(machine).catch(() => {})
    }
    const timer = setTimeout(() => {
      fail("VM timeout")
      input.destroy(new Error("VM timeout"))
    }, timeoutMs)
    try {
      if ("cmd" in message) machine.logs.write("Running command")
      output.write(`${JSON.stringify(message)}\n`)
      let pending = ""
      for await (const chunk of input.iterator({ destroyOnReturn: false })) {
        const lines: string[] = chunk.split("\n")
        lines[0] = pending + lines[0]
        pending = lines.pop() ?? ""
        if (pending.length > maxFrame) throw new Error("Invalid guest response")
        for (const line of lines) {
          if (machine.stopping) throw new Error("VM stopped")
          if (line.length > maxFrame) throw new Error("Invalid guest response")
          const reply = JSON.parse(line)
          if (Object.keys(reply).length !== 1) throw new Error("Invalid guest response")
          const { stdout, stderr, code, tar, error } = reply
          if ("cmd" in message) {
            if (typeof stdout === "string") yield { stdout }
            else if (typeof stderr === "string") yield { stderr }
            else if (typeof code === "number" && Number.isInteger(code)) {
              machine.logs.write(`Guest exit code ${code}`)
              machine.state = "ready"
              return code
            } else throw new Error("Invalid guest response")
          } else {
            if (error === "Invalid project archive") {
              machine.state = "ready"
              throw new Error(error)
            }
            if ("get" in message ? typeof tar !== "string" : tar !== null) throw new Error("Invalid guest response")
            const archive = Buffer.from(tar ?? "", "base64")
            if (archive.length > maxTar) throw new Error("Invalid project archive")
            machine.state = "ready"
            return archive
          }
        }
      }
      throw new Error("Guest disconnected")
    } catch (error) {
      fail(error instanceof Error ? error.message : "Guest failed")
      throw error
    } finally {
      clearTimeout(timer)
      fail("Command stream closed")
      resetIdle(machine)
    }
  }
  return {
    kind,
    probe: ({ timeoutMs }) => deadline(timeoutMs, probe),
    create,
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
    async *exec(vm, cmd, { timeoutMs, stdin = "" }) {
      if (!cmd.length) throw new Error("Invalid command")
      const result = yield* exchange(vm, { cmd, stdin }, { timeoutMs })
      if (typeof result !== "number") throw new Error("Invalid guest response")
      yield { code: result }
    },
    async put(vm, archive, opts) {
      if (archive.length > maxTar) throw new Error("Invalid project archive")
      await exchange(vm, { put: Buffer.from(archive).toString("base64") }, opts).next()
    },
    async get(vm, opts) {
      const { value } = await exchange(vm, { get: true }, opts).next()
      if (!Buffer.isBuffer(value)) throw new Error("Invalid guest response")
      return value
    },
  }
}

async function homeDisk(botId: string, signal: AbortSignal) {
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  const dir = join(data, "opencode-together", "vm")
  const key = createHash("sha256").update(botId).digest("hex")
  const image = join(dir, `${key}.ext4`)
  if (existsSync(image)) return image
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(dir, ".home-"))
  try {
    const file = join(stage, "disk")
    await writeFile(file, "", { mode: 0o600 })
    await promisify(execFile)("mkfs.ext4", ["-q", "-F", "-m", "0", file, "64M"], { signal })
    try {
      await link(file, image)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    }
    return image
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function firecracker(spec: VmSpec, api: string, socket: string, home?: string) {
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
    boot_args: `console=ttyS0 reboot=k panic=1 quiet${home ? " bot_home=1" : ""}`,
  })
  if (home) {
    await put("drives/home", {
      drive_id: "home",
      path_on_host: home,
      is_root_device: false,
      is_read_only: false,
      cache_type: "Writeback",
    })
  }
  for (const [i, image] of spec.mounts.entries()) {
    await put(`drives/${i}`, { drive_id: String(i), path_on_host: image, is_root_device: false, is_read_only: true })
  }
  await put("vsock", { guest_cid: 3, uds_path: socket })
  await put("actions", { action_type: "InstanceStart" })
}

export function localBackend(): VmBackend {
  if (process.platform === "darwin") return require("./vfkit.ts").vfkitBackend()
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
      const home = spec.botId === undefined ? undefined : await homeDisk(spec.botId, signal)
      signal.throwIfAborted()
      const dir = await mkdtemp(join(tmpdir(), "bot-"))
      const api = join(dir, "api")
      const vsock = join(dir, "v")
      const server = createServer()
      const args = ["--api-sock", api, "--enable-pci"]
      if (home) {
        args.unshift("flock", "-w", "1", "-F", home, bin)
        args.unshift("--pdeathsig", "KILL", "sh", "-c", '[ "$PPID" = "$0" ] && exec "$@"', String(process.pid))
      }
      const proc = spawn(home ? "setpriv" : bin, args, {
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
        await (await import("./egress.ts")).listenForEgress(spec, vsock, exited)
        server.listen(`${vsock}_${home ? 53 : 52}`)
        await once(server, "listening")
        const guest = once(server, "connection")
        for (let n = 0; n < 100 && !existsSync(api); n++) await Bun.sleep(20)
        await firecracker(spec, api, vsock, home)
        return (await guest)[0] as Socket
      }
      try {
        signal.throwIfAborted()
        signal.addEventListener("abort", () => proc.kill("SIGKILL"), { once: true })
        const stopped = exited.then(() => Promise.reject(new Error("VM exited during boot")))
        socket = await deadline(20000, () => Promise.race([boot(), stopped]))
        socket.on("error", () => socket?.destroy())
        return { input: socket, output: socket, close }
      } catch (error) {
        await close()
        throw error
      }
    },
  )
}
