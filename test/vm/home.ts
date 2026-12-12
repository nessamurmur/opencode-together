import { botSpec, localBackend } from "../../src/vm/index.ts"
import { collect } from "./contract.ts"

const backend = localBackend()
const [bot, script] = process.argv.slice(2)
const vm = await backend.create(botSpec(bot), { timeoutMs: 30_000 })
const opts = { timeoutMs: 5000 }
try {
  const stdin = await Bun.stdin.text()
  const result = await collect(backend.exec(vm, ["sh", "-c", script], { ...opts, stdin }))
  if (result.code !== 0) throw new Error(result.stderr || "Guest command failed")
  process.stdout.write(result.stdout)
} finally {
  await backend.stop(vm, opts)
}
