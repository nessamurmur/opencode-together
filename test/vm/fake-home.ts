import { mock, spyOn } from "bun:test"
import { spawn } from "node:child_process"
import * as fs from "node:fs/promises"

spyOn(fs, "access").mockResolvedValue(undefined)
const launch = spawn
mock.module("node:child_process", () => ({
  spawn(command: string, args: string[]) {
    return launch("sh", ["-c", 'echo waiting >&3; read -r go; exec "$@"', "sh", command, ...args], {
      env: { LANG: "C" },
      stdio: ["inherit", "pipe", "inherit", 1],
    })
  },
}))

const { botSpec, localBackend } = await import("../../src/vm/index.ts")
await localBackend().create(botSpec("a"), { timeoutMs: 30_000 })
