import { botSpec, localBackend } from "../../src/vm/index.ts"

const backend = localBackend()
const [bot, script] = process.argv.slice(2)
const vm = await backend.create(botSpec(bot), { timeoutMs: 30_000 })
const opts = { timeoutMs: 5000 }
try {
  const stdin = await Bun.stdin.text()
  for await (const event of backend.exec(vm, ["sh", "-c", script], { ...opts, stdin })) {
    if ("stdout" in event) process.stdout.write(event.stdout)
    else if ("stderr" in event) process.stderr.write(event.stderr)
    else if (event.code !== 0) throw new Error(`Guest exited with ${event.code}`)
  }
} finally {
  await backend.stop(vm, opts)
}
