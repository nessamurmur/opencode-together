import { afterAll, expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { networkInterfaces, tmpdir, userInfo } from "node:os"
import { dirname, join } from "node:path"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botSpec } from "../src/vm/index.ts"
import { remoteCommand, sshBackend } from "../src/vm/ssh.ts"
import { contract } from "./vm/contract.ts"

const real = process.env.REQUIRE_SSH_KVM === "1"
const host = Object.values(networkInterfaces())
  .flat()
  .find((ip) => ip?.internal && ip.family === "IPv4")?.address
if (!host) throw new Error("No loopback address")
async function unusedPort() {
  const listener = createServer().listen(0, host)
  await once(listener, "listening")
  const address = listener.address()
  listener.close()
  if (!address || typeof address === "string") throw new Error("No TCP port")
  return address.port
}
const port = await unusedPort()
const dir = await mkdtemp(join(tmpdir(), "vm-ssh-"))
const workDir = real ? dirname(botSpec().image) : join(dir, "bots' $(false)")
const keyPath = join(dir, "client")
const hostKey = join(dir, "host")
const knownHostsPath = join(dir, "known_hosts")
const options = { host, port, user: userInfo().username, keyPath, knownHostsPath, workDir }
const backend = sshBackend(options)
const opts = { timeoutMs: 5000 }

for (const file of [keyPath, hostKey]) {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file])
}
async function pin(key: string) {
  return `[${host}]:${port} ${await readFile(`${key}.pub`, "utf8")}`
}
await writeFile(knownHostsPath, await pin(hostKey))

const config = [
  `ListenAddress ${host}`,
  `Port ${port}`,
  `PidFile ${dir}/pid`,
  `HostKey ${hostKey}`,
  `AuthorizedKeysFile ${keyPath}.pub`,
  "StrictModes no",
  "AuthenticationMethods publickey",
  "DisableForwarding yes",
]
const kvm = join(dir, "kvm")
const calls = join(dir, "calls")
if (!real) {
  await mkdir(workDir)
  for (const file of [kvm, calls, join(workDir, "kernel"), join(workDir, "initrd")]) await writeFile(file, "")
  await writeFile(
    join(dir, "host.py"),
    `
import os
with open("${calls}", "a") as log:
    log.write("called")
command = os.environ["SSH_ORIGINAL_COMMAND"].replace("/dev/kvm", "${kvm}")
os.execl("/bin/sh", "sh", "-c", command)
`,
  )
  config.push(`ForceCommand python3 ${dir}/host.py`)
  const fake = join(workDir, "firecracker")
  await writeFile(
    fake,
    `#!/usr/bin/env python3
import json, os, socket, sys, time
with open(sys.argv[sys.argv.index("--config-file") + 1]) as f:
    config = json.load(f)
for key in ["kernel_image_path", "initrd_path"]:
    assert os.path.isfile(config["boot-source"][key])
with socket.socket(socket.AF_UNIX) as sock:
    sock.connect(config["vsock"]["uds_path"] + "_52")
    print("Bot guest booted", flush=True)
    for line in sock.makefile():
        request = json.loads(line)
        cmd = request["cmd"]
        output = ""
        if cmd[0] == "sleep":
            time.sleep(float(cmd[1]))
        elif cmd[0] == "cat":
            output = request["stdin"]
        elif cmd[0] == "echo":
            output = " ".join(cmd[1:]) + "\\n"
        else:
            assert cmd == ["false"]
        result = dict(code=int(cmd == ["false"]), stdout=output, stderr="")
        sock.sendall((json.dumps(result) + "\\n").encode())
`,
  )
  await chmod(fake, 0o700)
}
const file = join(dir, "config")
await writeFile(file, `${config.join("\n")}\n`)
const server = spawn(Bun.which("sshd") ?? "/usr/sbin/sshd", ["-D", "-e", "-f", file])
afterAll(async () => {
  server.kill()
  await rm(dir, { recursive: true, force: true })
})
const [message] = await once(server.stderr, "data")
if (!message.toString().includes("Server listening")) throw new Error(message.toString())
server.stderr.resume()

await contract(backend, true)

test("SSH refuses changed and unknown host keys before running a command", async () => {
  const wrong = join(dir, "wrong")
  const before = real ? "" : await readFile(calls, "utf8")
  for (const contents of [await pin(keyPath), ""]) {
    await writeFile(wrong, contents)
    const untrusted = sshBackend({ ...options, knownHostsPath: wrong })
    expect(await untrusted.probe(opts)).toEqual({ ok: false, reason: "host key mismatch" })
    await expect(untrusted.create(botSpec(), opts)).rejects.toThrow("host key mismatch")
    expect(await readFile(wrong, "utf8")).toBe(contents)
  }
  if (!real) expect(await readFile(calls, "utf8")).toBe(before)
})

test("SSH reports an unreachable host", async () => {
  const unavailable = sshBackend({ ...options, port: await unusedPort() })
  expect(await unavailable.probe(opts)).toEqual({ ok: false, reason: "remote host unreachable" })
})

test("probe and create reject a read-only work directory", async () => {
  const { mode } = await stat(workDir)
  await chmod(workDir, 0o500)
  try {
    const reason = "remote work directory not writable"
    expect(await backend.probe(opts)).toEqual({ ok: false, reason })
    await expect(backend.create(botSpec(), opts)).rejects.toThrow(reason)
  } finally {
    await chmod(workDir, mode)
  }
})

test("the remote host reaps a silent session while an idle SSH VM stays usable", async () => {
  function firecrackerPids() {
    return execFileSync("pgrep", ["-u", options.user, "-f", "/firecracker --no-api"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map(Number)
  }
  const idle = await backend.create(botSpec(), { timeoutMs: 30000 })
  const before = await readdir(workDir)
  const silent = spawn(
    "ssh",
    [
      "-F",
      "none",
      "-T",
      "-oBatchMode=yes",
      "-oStrictHostKeyChecking=yes",
      `-oUserKnownHostsFile=${knownHostsPath}`,
      "-p",
      String(port),
      "-i",
      keyPath,
      "-l",
      options.user,
      options.host,
      remoteCommand(workDir),
    ],
    { timeout: 30000 },
  )
  try {
    const exited = once(silent, "exit")
    silent.stderr.resume()
    const running = firecrackerPids()
    silent.stdin.write(`${JSON.stringify(botSpec())}\n`)
    const [ready] = await Promise.race([once(silent.stdout, "data"), exited])
    expect(ready.toString().trim()).toBe("ready")
    silent.stdin.write(`${JSON.stringify({ cmd: ["sleep", "60"] })}\n`)
    const work = (await readdir(workDir)).find((name) => !before.includes(name))
    if (!work) throw new Error("Missing VM directory")
    const started = firecrackerPids().filter((pid) => !running.includes(pid))
    expect(started).toHaveLength(1)
    const [pid] = started
    process.kill(pid, 0)
    expect((await exited)[0]).toBe(47)
    expect(() => process.kill(pid, 0)).toThrow()
    expect((await readdir(workDir)).sort()).toEqual(before.sort())
    expect((await backend.exec(idle, ["cat"], { ...opts, stdin: "still here" })).stdout).toBe("still here")
  } finally {
    silent.kill()
    await backend.destroy(idle, opts)
  }
}, 70000)

if (!real) {
  test("SSH refuses a mount that links outside the work directory", async () => {
    const link = join(workDir, "disk")
    await symlink(calls, link)
    try {
      await expect(backend.create({ ...botSpec(), mounts: ["../disk"] }, opts)).rejects.toThrow(
        "remote VM image unavailable",
      )
    } finally {
      await rm(link)
    }
  })

  test("SSH reports a missing KVM device", async () => {
    await rm(kvm)
    try {
      expect(await backend.probe(opts)).toEqual({ ok: false, reason: "remote host has no KVM" })
      await expect(backend.create(botSpec(), opts)).rejects.toThrow("remote host has no KVM")
    } finally {
      await writeFile(kvm, "")
    }
  })
}

test("SSH passes arguments literally and removes the VM directory after stop", async () => {
  const before = await readdir(workDir)
  const vm = await backend.create(botSpec(), { timeoutMs: 30000 })
  const trace = Array.fromAsync(backend.logs(vm, opts))
  try {
    if (real) {
      expect((await backend.exec(vm, ["uname", "-r"], opts)).stdout.trim()).toMatch(/^6\.1\.188[\w.+-]*$/)
      expect((await backend.exec(vm, ["env"], opts)).stdout.trim()).toBe("LANG=C")
    }
    await hegel.testAsync(async (tc) => {
      const args = tc.draw(gs.arrays(gs.text({ codec: "utf-8", maxSize: 32 }), { maxSize: 5 }), "args")
      const values = ["' $(false); echo injected", ...args.map((arg) => arg.replaceAll("\0", ""))]
      const result = await backend.exec(vm, ["echo", ...values], opts)
      expect(result.stdout).toBe(`${values.join(" ")}\n`)
    })
  } finally {
    await backend.destroy(vm, opts)
  }
  const logs = await trace
  expect(logs).toContain("Bot guest booted")
  expect(logs).toContain("Guest stopped cleanly")
  expect((await readdir(workDir)).sort()).toEqual(before.sort())
}, 40000)
