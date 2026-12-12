import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { copyFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { vmBackend } from "../../src/vm/index.ts"

export function buildFake(dir: string) {
  for (const source of ["scripts/guest/archive.go", "scripts/guest/agent.go", "test/vm/guest.go"]) {
    copyFileSync(source, join(dir, basename(source)))
  }
  execFileSync("go", ["build", "-o", "fake", "guest.go", "archive.go", "agent.go"], { cwd: dir })
}

export function processBackend(dir: string) {
  return vmBackend(
    "fake",
    async () => ({ ok: true }),
    async () => {
      const cwd = await mkdtemp(join(dir, "vm-"))
      const proc = spawn(join(dir, "fake"), { cwd, stdio: ["pipe", "pipe", "inherit"] })
      const stopped = once(proc, "close")
      return {
        input: proc.stdout,
        output: proc.stdin,
        async close() {
          proc.stdin.end()
          await stopped
          await rm(cwd, { recursive: true, force: true })
        },
      }
    },
  )
}
