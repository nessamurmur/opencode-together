import { expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botSpec } from "../../src/vm/index.ts"
import { remoteCommand } from "../../src/vm/ssh.ts"

const word = gs.oneOf(
  gs.sampledFrom([";echo X", "'", "../", "\n", "$(echo X)", "a b", "\0"]),
  gs.text({ codec: "utf-8", maxSize: 24 }),
)

test("the remote shell sees one literal work directory argument", () => {
  hegel.test((tc) => {
    const bot = tc.draw(word, "bot")
    const path = tc.draw(gs.arrays(word, { maxSize: 4 }), "path")
    const dir = ["/bots", ...path, bot].join("/")
    if (dir.includes("\0")) {
      expect(() => remoteCommand(dir)).toThrow("Invalid remote argument")
      return
    }
    const script = `python3() { test "$#" = 4 && printf '%s' "$4"; }; ${remoteCommand(dir)}`
    expect(execFileSync("sh", ["-c", script], { encoding: "utf8" })).toBe(dir)
  })
})

test("Firecracker sees only files inside the remote work directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "assets-"))
  try {
    for (const name of ["kernel", "initrd", "mount"]) await writeFile(join(root, name), "")
    await writeFile(
      join(root, "firecracker"),
      `#!/usr/bin/env python3
import json, os, socket, sys
with open(sys.argv[sys.argv.index("--config-file") + 1]) as f:
    config = json.load(f)
print(os.getcwd())
print(json.dumps(config))
with socket.socket(socket.AF_UNIX) as guest:
    guest.connect(config["vsock"]["uds_path"] + "_52")
    guest.recv(1)
`,
      { mode: 0o700 },
    )
    const command = remoteCommand(root).replace("/dev/kvm", join(root, "kernel"))
    await hegel.testAsync(async (tc) => {
      const prefix = tc.draw(word, "prefix")
      const path = (file: string) => `${prefix}/../${file}`
      const spec = { ...botSpec(), image: path("kernel"), disk: path("initrd"), mounts: [path("mount")] }
      const child = spawn("sh", ["-c", command], { timeout: 3000 })
      let report = ""
      child.stderr.on("data", (chunk) => {
        report += chunk
      })
      child.stdout.once("data", () => child.stdin.end())
      child.stdin.write(`${JSON.stringify(spec)}\n`)
      const [code] = await once(child, "close")
      expect(code).toBe(0)
      const [cwd, config] = report.split("\n")
      expect(cwd.startsWith(`${root}/`)).toBe(true)
      const vm = JSON.parse(config)
      expect(vm["boot-source"].kernel_image_path).toBe(join(root, "kernel"))
      expect(vm["boot-source"].initrd_path).toBe(join(root, "initrd"))
      expect(vm.drives[0].path_on_host).toBe(join(root, "mount"))
      expect(vm.drives[0].is_read_only).toBe(true)
    })
    expect((await readdir(root)).sort()).toEqual(["firecracker", "initrd", "kernel", "mount"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
