import { isUtf8 } from "node:buffer"
import { constants, lstat, open, readdir } from "node:fs/promises"
import { join } from "node:path"
import { botSpec, type Vm, type VmBackend } from "../vm/index.ts"

export type HandCall =
  | { name: "vm_bash"; command: string }
  | { name: "vm_read"; path: string }
  | { name: "vm_write"; path: string; content: string }
  | { name: "vm_patch"; path: string; oldText: string; newText: string }

const opts = { timeoutMs: 30_000 }
const maxBytes = 8 << 20
const maxRead = 1 << 20
const unsupportedPath = /[\\:]/

// Bun.Archive writes every buffer as 0644. Keep each file with its own header, including any long-path record.
async function tarEntry(name: string, content: Buffer, mode: number) {
  const tar = Buffer.from(await new Bun.Archive({ [name]: content }).bytes())
  const padded = (size: number) => Math.ceil(size / 512) * 512
  let start = 0
  if (tar.toString("ascii", 156, 157) === "x") start = 512 + padded(Number.parseInt(tar.toString("ascii", 124, 136), 8))
  const header = tar.subarray(start, start + 512)
  header.write(`${(0o600 | (mode & 0o111)).toString(8).padStart(7, "0")}\0`, 100)
  header.fill(32, 148, 156)
  const sum = header.reduce((n, byte) => n + byte, 0)
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148)
  return tar.subarray(0, start + 512 + padded(content.length))
}

async function snapshot(directory: string) {
  const files: Buffer[] = []
  let bytes = 1024
  let entries = 0
  let skipped = false
  async function visit(dir: string, prefix: string) {
    // Anchor each lookup to the open directory even if the checkout changes during the copy.
    await using parent = await open(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const base = `/proc/self/fd/${parent.fd}`
    for (const name of await readdir(base, { encoding: "buffer" })) {
      if (!isUtf8(name)) {
        skipped = true
        continue
      }
      const nameStr = name.toString("utf8")
      if (nameStr === ".git" || nameStr === "node_modules" || nameStr.startsWith(".env")) continue
      if (unsupportedPath.test(nameStr)) {
        skipped = true
        continue
      }
      const path = join(base, nameStr)
      const info = await lstat(path)
      if (!info.isDirectory() && !info.isFile()) continue
      if (++entries > 1024) throw new Error("Project exceeds 1024 entries")
      if (info.isDirectory()) {
        await visit(path, `${prefix}${nameStr}/`)
        continue
      }
      if (info.nlink !== 1) continue
      if (bytes + info.size > maxBytes) throw new Error("Project exceeds 8 MiB")
      await using file = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const entry = await tarEntry(prefix + nameStr, await file.readFile(), info.mode)
      bytes += entry.length
      if (bytes > maxBytes) throw new Error("Project archive exceeds 8 MiB")
      files.push(entry)
    }
  }
  await visit(directory, "")
  return { archive: Buffer.concat([...files, Buffer.alloc(1024)]), skipped }
}

function components(path: string) {
  const parts = path.split("/").filter((p) => p && p !== ".")
  if (!path || path.startsWith("/") || unsupportedPath.test(path) || path.includes("\0") || parts.includes(".."))
    throw new Error("Expected a relative project path")
  return parts
}

function escapeName(name: string) {
  return name
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\0/g, "\\0")
}

function formatListing(parts: string[], encoded: string) {
  const data = Buffer.from(encoded, "base64").toString("utf8")
  const entries = data.split("\0").filter(Boolean)
  const expect = parts.length === 0 ? "./" : `./${parts.join("/")}/`
  const names = entries.map((entry) => (entry.startsWith(expect) ? entry.slice(expect.length) : entry)).sort()
  return names.map(escapeName).join("\n")
}

// The guest agent starts each shell in "project" relative to its own working directory.
const guard = `
root=/proc/$PPID/cwd/project
[ ! -L "$root" ] && [ "$root" -ef . ] || exit 1
path=.
for part; do
  path="$path/$part"
  if [ -L "$path" ]; then echo 'Refusing symbolic link' >&2; exit 1; fi
done
if [ -f "$path" ]; then [ "$(stat -c %h "$path")" = 1 ] || exit 1; fi
`

async function run(backend: VmBackend, vm: Vm, call: HandCall, parts: string[]) {
  async function shell(command: string, stdin?: string, limit = maxBytes) {
    let output = ""
    for await (const event of backend.exec(vm, ["sh", "-c", command, "sh", ...parts], { ...opts, stdin })) {
      if ("code" in event) {
        if (output.length > limit) throw new Error("Guest output exceeds the limit")
        if (call.name === "vm_bash") return `Exit code ${event.code}\n${output}`
        if (event.code !== 0) throw new Error(output || "Guest file operation failed")
        return output
      }
      if (output.length <= limit) output += "stdout" in event ? event.stdout : event.stderr
    }
    throw new Error("Missing guest exit code")
  }

  if (call.name === "vm_bash") return shell(call.command)
  if (call.name === "vm_read") {
    const output = await shell(
      `${guard}
if [ -d "$path" ]; then printf 'dir:'; find "$path" -maxdepth 1 -mindepth 1 -print0 | base64 -w 0; exit 0; fi
[ -f "$path" ] || { echo 'Expected a file or directory' >&2; exit 1; }
size=$(stat -c %s "$path")
[ "$size" -le ${maxRead} ] || { echo "File is \${size} bytes, read limit is ${maxRead}" >&2; exit 1; }
printf 'file:'; exec cat "$path"`,
      undefined,
      maxRead + 5,
    )
    if (output.startsWith("dir:")) return formatListing(parts, output.slice(4))
    if (output.startsWith("file:")) return output.slice(5)
    return output
  }
  let content: string
  if (call.name === "vm_write") {
    content = call.content
  } else {
    const { oldText, newText } = call
    // Carry the original bytes through the guest's text-only JSON stream.
    const maxEncoded = 4 * Math.ceil(maxBytes / 3)
    const encoded = await shell(`${guard}[ -f "$path" ] && exec base64 -w 0 "$path"`, undefined, maxEncoded)
    const bytes = Buffer.from(encoded, "base64")
    if (bytes.length > maxBytes) throw new Error("Guest output exceeds the limit")
    if (!isUtf8(bytes)) throw new Error("Cannot patch a non-UTF-8 file")
    const original = bytes.toString("utf8")
    const offset = original.indexOf(oldText)
    if (!oldText || offset < 0 || offset !== original.lastIndexOf(oldText))
      throw new Error("Expected exactly one match for oldText")
    content = original.replace(oldText, () => newText)
  }
  await shell(
    `${guard}
    [ ! -e "$path" ] || [ -f "$path" ] || exit 1
    umask 077
    mkdir -p "\${path%/*}" && cat > "$path"`,
    content,
  )
  return `Wrote ${call.path}`
}

type BotState = { tail: Promise<void>; checkout?: { vmId: string; directory: string; skipped: boolean } }

export function botHands(backend: VmBackend) {
  const bots = new Map<string, BotState>()
  return async (botId: string, directory: string, call: HandCall) => {
    const parts = call.name === "vm_bash" ? [] : components(call.path)
    const state: BotState = bots.get(botId) ?? { tail: Promise.resolve() }
    bots.set(botId, state)
    const result = state.tail.then(async () => {
      const vm = await backend.create(botSpec(botId), opts)
      if (state.checkout?.vmId !== vm.id) {
        const { archive, skipped } = await snapshot(directory)
        await backend.put(vm, archive, opts)
        const install = "[ -x /bin/sh ] || { /busybox mkdir -p /bin && /busybox --install -s /bin; }"
        for await (const event of backend.exec(vm, ["sh", "-c", install], opts))
          if ("code" in event && event.code !== 0) throw new Error("Could not install guest commands")
        state.checkout = { vmId: vm.id, directory, skipped }
      }
      if (directory !== state.checkout.directory) throw new Error("This bot is working in another project")
      const output = await run(backend, vm, call, parts)
      if (!state.checkout.skipped) return output
      state.checkout.skipped = false
      return `Skipped files or directories with unsupported names when copying the project.\n${output}`
    })
    state.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
}
