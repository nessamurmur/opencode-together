import { createInterface } from "node:readline"
import { PassThrough, Readable } from "node:stream"
import type { ExecResult, Vm, VmBackend, VmSpec, VmStatus } from "./index.ts"

type Host = {
  host: string
  user: string
  keyPath: string
  knownHostsPath: string
  port?: number
  workDir: string
}

const supervisor = `
import json, os, select, signal, socket, subprocess, sys, tempfile
from pathlib import Path

if not os.access('/dev/kvm', os.R_OK | os.W_OK):
    sys.exit(42)
root = Path(sys.argv[1])
if not root.is_dir():
    sys.exit(43)
root = root.resolve()

def workdir():
    try:
        return tempfile.TemporaryDirectory(dir=root)
    except OSError:
        sys.exit(46)

def asset(path):
    file = root / Path(path).name
    if file.is_symlink() or not file.is_file():
        sys.exit(43)
    return str(file)

binary = asset("firecracker")
if not os.access(binary, os.X_OK):
    sys.exit(43)
line = sys.stdin.buffer.readline()
if not line:
    asset("kernel")
    asset("initrd")
    workdir().cleanup()
    sys.exit(0)
spec = json.loads(line)
config = {
    "machine-config": {"vcpu_count": spec["vcpus"], "mem_size_mib": spec["memMiB"]},
    "boot-source": {"kernel_image_path": asset(spec["image"]), "initrd_path": asset(spec["disk"]),
                    "boot_args": "console=ttyS0 reboot=k panic=1 quiet"},
    "drives": [{"drive_id": str(i), "path_on_host": asset(path), "is_root_device": False, "is_read_only": True}
               for i, path in enumerate(spec["mounts"])],
    "vsock": {"guest_cid": 3, "uds_path": "v"}
}

def expired(*args):
    sys.exit(47)

def receive():
    data = os.read(0, 65536)
    if not data:
        raise EOFError
    signal.alarm(15)
    return data.replace(bytes(1), b"")

def relay(server, vm):
    signal.signal(signal.SIGALRM, expired)
    signal.alarm(15)
    while vm.poll() is None:
        ready, _, _ = select.select([server, 0], [], [], 0.1)
        if 0 in ready:
            receive()
        if server in ready:
            break
    else:
        sys.exit(44)
    guest, _ = server.accept()
    with guest:
        guest.settimeout(2)
        print("ready")
        while True:
            ready, _, _ = select.select([guest, 0], [], [])
            if 0 in ready:
                guest.sendall(receive())
            if guest in ready:
                data = guest.recv(65536)
                if not data:
                    sys.exit(45)
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()

with workdir() as work, socket.socket(socket.AF_UNIX) as server:
    os.chdir(work)
    server.bind("v_52")
    server.listen()
    Path("config").write_text(json.dumps(config))
    vm = subprocess.Popen([binary, "--no-api", "--config-file", "config", "--enable-pci"],
                          stdin=subprocess.DEVNULL, stdout=sys.stderr, stderr=subprocess.DEVNULL, env={"LANG": "C"})
    try:
        relay(server, vm)
    except EOFError:
        pass
    finally:
        signal.alarm(0)
        try:
            vm.wait(timeout=2)
        except subprocess.TimeoutExpired:
            vm.kill()
            vm.wait()
    sys.exit(vm.returncode)
`

function quote(arg: string) {
  if (arg.includes("\0")) throw new Error("Invalid remote argument")
  return `'${arg.replaceAll("'", "'\\''")}'`
}

export function remoteCommand(workDir: string) {
  if (!workDir.startsWith("/")) throw new Error("Invalid SSH path")
  return `python3 -IBu -c ${quote(supervisor)} ${quote(workDir)}`
}

function connect({ host, user, keyPath, knownHostsPath, port = 22, workDir }: Host, spec?: VmSpec) {
  const child = Bun.spawn(
    [
      "ssh",
      "-F",
      "none",
      "-T",
      "-oBatchMode=yes",
      "-oIdentitiesOnly=yes",
      "-oIdentityAgent=none",
      "-oStrictHostKeyChecking=yes",
      "-oGlobalKnownHostsFile=none",
      `-oUserKnownHostsFile="${knownHostsPath}"`,
      "-oUpdateHostKeys=no",
      "-p",
      String(port),
      "-i",
      keyPath,
      "-l",
      user,
      "--",
      host,
      remoteCommand(workDir),
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  )
  const logs = new PassThrough({ objectMode: true })
  const lines = createInterface({ input: Readable.from(child.stdout) })[Symbol.asyncIterator]()
  const exited = child.exited
  const diagnostics = (async () => {
    let mismatch = false
    for await (const line of createInterface({ input: Readable.from(child.stderr) })) {
      if (line === "Bot guest booted") logs.write(line)
      if (/host key verification failed|host identification has changed/i.test(line)) mismatch = true
    }
    return mismatch
  })()
  const result = exited.then(async (code) => {
    if (code === 0) return ""
    if (code === 42) return "remote host has no KVM"
    if (code === 43) return "remote VM image unavailable"
    if (code === 44) return "VM exited during boot"
    if (code === 45) return "Guest disconnected"
    if (code === 46) return "remote work directory not writable"
    if (code === 47) return "SSH connection lost"
    if (code === 255) return (await diagnostics) ? "host key mismatch" : "remote host unreachable"
    return "Remote VM failed"
  })
  const heartbeat = spec ? setInterval(() => child.stdin.write("\0"), 5000) : undefined
  exited.then(() => clearInterval(heartbeat))
  let closing = false
  function end() {
    if (closing) return
    closing = true
    clearInterval(heartbeat)
    child.stdin.end()
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
    exited.then(() => clearTimeout(timer))
  }

  if (spec) child.stdin.write(`${JSON.stringify(spec)}\n`)
  else child.stdin.end()
  return {
    logs,
    exited,
    result,
    kill: () => child.kill("SIGKILL"),
    end,
    async next(cmd?: string[], stdin?: string) {
      if (cmd) child.stdin.write(`${JSON.stringify({ cmd, stdin, lang: "C" })}\n`)
      const line = await lines.next()
      if (line.done) throw new Error((await result) || "Guest disconnected")
      return line.value
    },
  }
}

function check(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new Error("Invalid timeout")
}

async function wait<T>(ms: number, task: Promise<T>, timeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("VM timeout"))
      timeout()
    }, ms)
  })
  try {
    return await Promise.race([task, deadline])
  } finally {
    clearTimeout(timer)
  }
}

function reply(line: string): ExecResult {
  if (line.length > 1048576) throw new Error("Invalid guest response")
  const { code, stdout, stderr, error } = JSON.parse(line)
  if (error === "output limit") throw new Error(error)
  if (!Number.isInteger(code) || typeof stdout !== "string" || typeof stderr !== "string")
    throw new Error("Invalid guest response")
  if (Buffer.byteLength(stdout) > 65536 || Buffer.byteLength(stderr) > 65536) throw new Error("output limit")
  return { code, stdout, stderr }
}

type Machine = { state: VmStatus; ssh: ReturnType<typeof connect> }

export function sshBackend(host: Host): VmBackend {
  const options = { ...host }
  const { knownHostsPath } = options
  if (!knownHostsPath.startsWith("/") || /["\\%$\r\n]/.test(knownHostsPath)) throw new Error("Invalid SSH path")
  const machines = new Map<string, Machine>()

  async function stop({ id }: Vm, { timeoutMs }: { timeoutMs: number }) {
    check(timeoutMs)
    const vm = machines.get(id)
    if (!vm) return
    vm.state = "stopped"
    vm.ssh.end()
    await wait(timeoutMs, vm.ssh.exited, vm.ssh.kill)
  }

  return {
    kind: "ssh",
    async probe({ timeoutMs }) {
      check(timeoutMs)
      const ssh = connect(options)
      const reason = await wait(timeoutMs, ssh.result, ssh.kill)
      return reason ? { ok: false, reason } : { ok: true }
    },
    async create(spec, { timeoutMs }) {
      check(timeoutMs)
      if (spec.network !== "off" || spec.env.LANG !== "C") throw new Error("Unsupported guest policy")
      const ssh = connect(options, spec)
      if ((await wait(timeoutMs, ssh.next(), ssh.kill)) !== "ready") {
        ssh.kill()
        throw new Error("Invalid guest response")
      }
      const id = crypto.randomUUID()
      const vm: Machine = { state: "ready", ssh }
      machines.set(id, vm)
      ssh.logs.write("Guest agent ready")
      ssh.result.then((reason) => {
        if (vm.state === "ready") vm.state = { failed: reason || "Guest disconnected" }
        if (!reason) ssh.logs.write("Guest stopped cleanly")
        ssh.logs.end()
      })
      return { id }
    },
    async status({ id }, { timeoutMs }) {
      check(timeoutMs)
      return machines.get(id)?.state ?? "stopped"
    },
    async *logs({ id }, { timeoutMs }) {
      check(timeoutMs)
      const logs = machines.get(id)?.ssh.logs
      if (!logs) throw new Error("VM unavailable")
      const timer = setTimeout(() => logs.destroy(new Error("VM timeout")), timeoutMs)
      try {
        yield* logs
      } finally {
        clearTimeout(timer)
      }
    },
    async exec({ id }, cmd, { timeoutMs, stdin = "" }) {
      check(timeoutMs)
      const vm = machines.get(id)
      if (vm?.state !== "ready") throw new Error("VM unavailable")
      if (!cmd.length) throw new Error("Invalid command")
      vm.state = "running"
      vm.ssh.logs.write("Running command")
      try {
        const result = reply(await wait(timeoutMs, vm.ssh.next(cmd, stdin), vm.ssh.end))
        if (vm.state !== "running") throw new Error("VM stopped")
        vm.ssh.logs.write(`Guest exit code ${result.code}`)
        vm.state = "ready"
        return result
      } catch (error) {
        if (vm.state === "running") {
          vm.state = { failed: error instanceof Error ? error.message : "Guest failed" }
          vm.ssh.end()
        }
        throw error
      }
    },
    stop,
    async destroy(vm, opts) {
      await stop(vm, opts)
      machines.delete(vm.id)
    },
  }
}
