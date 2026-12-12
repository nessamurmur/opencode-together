import { constants, open, readdir } from "node:fs/promises"
import { join } from "node:path"
import { botSpec, type Vm, type VmBackend } from "../vm/index.ts"

export type HandCall =
  | { name: "vm_bash"; command: string }
  | { name: "vm_read"; path: string }
  | { name: "vm_write"; path: string; content: string }
  | { name: "vm_patch"; path: string; oldText: string; newText: string }

const opts = { timeoutMs: 30_000 }
const maxBytes = 8 << 20

async function snapshot(directory: string) {
  const files: Record<string, Buffer> = Object.create(null)
  let bytes = 0
  let entries = 0
  async function visit(dir: string, prefix: string) {
    // Anchor each lookup to the open directory even if the checkout changes during the copy.
    await using parent = await open(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const base = `/proc/self/fd/${parent.fd}`
    for (const item of await readdir(base, { withFileTypes: true })) {
      const { name } = item
      if (name === ".git" || name === "node_modules" || name.startsWith(".env")) continue
      if (!item.isDirectory() && !item.isFile()) continue
      if (++entries > 1024) throw new Error("Project exceeds 1024 entries")
      const path = join(base, name)
      if (item.isDirectory()) {
        await visit(path, `${prefix}${name}/`)
        continue
      }
      await using file = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1) continue
      bytes += info.size
      if (bytes > maxBytes) throw new Error("Project exceeds 8 MiB")
      files[prefix + name] = await file.readFile()
    }
  }
  await visit(directory, "")
  const archive = await new Bun.Archive(files).bytes()
  if (archive.length > maxBytes) throw new Error("Project archive exceeds 8 MiB")
  return archive
}

function components(path: string) {
  const parts = path.split("/").filter((p) => p && p !== ".")
  if (!path || path.startsWith("/") || /[\\:]/.test(path) || path.includes("\0") || parts.includes(".."))
    throw new Error("Expected a relative project path")
  return parts
}

const guard = `
[ ! -L /project ] || exit 1
path=.
for part; do
  path="$path/$part"
  if [ -L "$path" ]; then echo 'Refusing symbolic link' >&2; exit 1; fi
done
if [ -f "$path" ]; then [ "$(stat -c %h "$path")" = 1 ] || exit 1; fi
`

async function run(backend: VmBackend, vm: Vm, call: HandCall, parts: string[]) {
  async function shell(command: string, stdin?: string) {
    let output = ""
    for await (const event of backend.exec(vm, ["sh", "-c", command, "sh", ...parts], { ...opts, stdin })) {
      if ("code" in event) {
        if (output.length > maxBytes) throw new Error("Guest output exceeds the limit")
        if (call.name === "vm_bash") return `Exit code ${event.code}\n${output}`
        if (event.code !== 0) throw new Error(output || "Guest file operation failed")
        return output
      }
      if (output.length <= maxBytes) output += "stdout" in event ? event.stdout : event.stderr
    }
    throw new Error("Missing guest exit code")
  }

  if (call.name === "vm_bash") return shell(call.command)
  if (call.name === "vm_read") {
    return shell(`${guard}
      if [ -d "$path" ]; then exec ls -1A "$path"; fi
      [ -f "$path" ] && exec cat "$path"`)
  }
  let content: string
  if (call.name === "vm_write") {
    content = call.content
  } else {
    const { oldText, newText } = call
    const original = await shell(`${guard}[ -f "$path" ] && exec cat "$path"`)
    const offset = original.indexOf(oldText)
    if (!oldText || offset < 0 || offset !== original.lastIndexOf(oldText))
      throw new Error("Expected exactly one match for oldText")
    content = original.replace(oldText, () => newText)
  }
  await shell(
    `${guard}
    [ ! -e "$path" ] || [ -f "$path" ] || exit 1
    mkdir -p "\${path%/*}" && cat > "$path"`,
    content,
  )
  return `Wrote ${call.path}`
}

type BotState = { tail: Promise<void>; checkout?: { vmId: string; directory: string } }

export function botHands(backend: VmBackend) {
  const bots = new Map<string, BotState>()
  return async (botId: string, directory: string, call: HandCall) => {
    const parts = call.name === "vm_bash" ? [] : components(call.path)
    const state: BotState = bots.get(botId) ?? { tail: Promise.resolve() }
    bots.set(botId, state)
    const result = state.tail.then(async () => {
      const vm = await backend.create(botSpec(botId), opts)
      if (state.checkout?.vmId !== vm.id) {
        await backend.put(vm, await snapshot(directory), opts)
        const install = "[ -x /bin/sh ] || { /busybox mkdir -p /bin && /busybox --install -s /bin; }"
        for await (const event of backend.exec(vm, ["sh", "-c", install], opts))
          if ("code" in event && event.code !== 0) throw new Error("Could not install guest commands")
        state.checkout = { vmId: vm.id, directory }
      }
      if (directory !== state.checkout.directory) throw new Error("This bot is working in another project")
      return run(backend, vm, call, parts)
    })
    state.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
}
