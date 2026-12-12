import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import type { PassThrough } from "node:stream"
import { type VmBackend, vmBackend } from "./index.ts"

export type Host = {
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

export function quote(arg: string) {
  if (arg.includes("\0")) throw new Error("Invalid remote argument")
  return `'${arg.replaceAll("'", "'\\''")}'`
}

export function remoteCommand(workDir: string) {
  if (!workDir.startsWith("/")) throw new Error("Invalid SSH path")
  return `python3 -IBu -c ${quote(supervisor)} ${quote(workDir)}`
}

function connect(options: Host, logs?: PassThrough) {
  return connectSSH(options, remoteCommand(options.workDir), logs)
}

export function connectSSH(
  { host, user, keyPath, knownHostsPath, port = 22 }: Host,
  command: string,
  logs?: PassThrough,
) {
  const child = spawn("ssh", [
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
    command,
  ])
  let mismatch = false
  const diagnostics = createInterface({ input: child.stderr })
  const drained = once(diagnostics, "close")
  diagnostics.on("line", (line) => {
    if (line === "Bot guest booted") logs?.write(line)
    if (/host key verification failed|host identification has changed/i.test(line)) mismatch = true
  })
  child.stdin.on("error", () => child.kill("SIGKILL"))
  const exited = once(child, "exit").catch(() => [-1])
  const result = exited.then(async ([code]) => {
    if (code === -1) return "SSH unavailable"
    if (code === 0) return ""
    if (code === 42) return "remote host has no KVM"
    if (code === 43) return "remote VM image unavailable"
    if (code === 44) return "VM exited during boot"
    if (code === 45) return "Guest disconnected"
    if (code === 46) return "remote work directory not writable"
    if (code === 47) return "SSH connection lost"
    if (code === 255) {
      await drained
      return mismatch ? "host key mismatch" : "remote host unreachable"
    }
    return "Remote VM failed"
  })
  return { child, result }
}

export function sshOptions(host: Host) {
  const options = { ...host }
  const { knownHostsPath } = options
  if (!knownHostsPath.startsWith("/") || /["\\%$\r\n]/.test(knownHostsPath)) throw new Error("Invalid SSH path")

  return options
}

export function sshBackend(host: Host): VmBackend {
  const options = sshOptions(host)
  const backend = vmBackend(
    "ssh",
    async () => ({ ok: true }),
    async (spec, logs, signal) => {
      if (spec.network !== "off" || spec.env.LANG !== "C") throw new Error("Unsupported guest policy")
      const { child, result } = connect(options, logs)
      const { stdout: input, stdin: output } = child
      const kill = () => child.kill("SIGKILL")
      signal.addEventListener("abort", kill, { once: true })
      output.write(`${JSON.stringify(spec)}\n`)
      const heartbeat = setInterval(() => output.write("\0"), 5000)
      result.then(() => clearInterval(heartbeat))
      async function close() {
        clearInterval(heartbeat)
        output.end()
        const timer = setTimeout(kill, 3000)
        try {
          if (!(await result)) logs.write("Guest stopped cleanly")
        } finally {
          clearTimeout(timer)
        }
      }

      let ready = ""
      for await (const chunk of input.iterator({ destroyOnReturn: false })) {
        ready += chunk.toString()
        if (ready === "ready\n") return { input, output, close }
        if (!"ready\n".startsWith(ready)) {
          kill()
          throw new Error("Invalid guest response")
        }
      }
      throw new Error((await result) || "Guest disconnected")
    },
  )
  return {
    ...backend,
    async probe({ timeoutMs }) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
        throw new Error("Invalid timeout")
      const { child, result } = connect(options)
      child.stdin.end()
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
      try {
        const reason = await result
        if (child.killed) throw new Error("VM timeout")
        return reason ? { ok: false, reason } : { ok: true }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
