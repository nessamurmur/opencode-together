import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { networkInterfaces } from "node:os"
import { createInterface } from "node:readline"

export const warning =
  "Use only a trusted LAN. Anyone on the network could intercept the unencrypted connection and gain full server access, including the ability to run commands."

type Interface = { family: string; address: string; internal: boolean }

export function networks(interfaces: Record<string, Interface[] | undefined> = networkInterfaces()) {
  const choices = [{ kind: "This machine only", address: "127.0.0.1" }]
  for (const [name, entries] of Object.entries(interfaces)) {
    const tailscale = /^tailscale/i.test(name) || entries?.some((ip) => ip.address.startsWith("fd7a:115c:a1e0:"))
    for (const { address, family, internal } of entries ?? []) {
      if (internal || family !== "IPv4") continue
      const [a, b] = address.split(".").map(Number)
      if (tailscale && a === 100 && b >= 64 && b <= 127) choices.unshift({ kind: "Tailnet", address })
      else if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
        choices.push({ kind: "LAN", address })
    }
  }
  return choices
}

function handoff(url: string, code: string, id: string) {
  if (!code || !/^[\w-]+$/.test(code) || !/^ses[\w-]+$/.test(id)) throw new Error("Invalid invite")
  return [
    `(i='#${url},${code},${id}'; IFS=,; set -- \${i#*#};`,
    'r=$(curl -fsS "$1/auth/connect/$2") && t=$(printf %s "$r" | jq -er .token) &&',
    'OPENCODE_PASSWORD="$t" opencode --server "$1" --session "$3")',
  ].join(" ")
}

export async function startHost(address: string, directory: string, command: readonly string[] = ["opencode"]) {
  if (!networks().some((item) => item.address === address)) throw new Error("Network unavailable")
  const password = randomBytes(32).toString("hex")
  const [cli, ...args] = command
  // OpenCode closes a --stdio server on EOF, even if the hosting client crashes.
  const child = spawn(cli, [...args, "serve", "--stdio", "--hostname", address, "--port", "0"], {
    cwd: directory,
    env: { ...process.env, OPENCODE_PASSWORD: password, OPENCODE_DB: ":memory:" },
    stdio: ["pipe", "pipe", "ignore"],
  })
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const stop = () => {
    child.stdin.end()
    return exited
  }
  const timeout = setTimeout(() => child.kill(), 30_000)
  try {
    const ready = await new Promise<string>((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", () => reject(new Error("Room server exited")))
      createInterface({ input: child.stdout }).once("line", resolve)
    })
    const { url } = JSON.parse(ready)
    if (typeof url !== "string" || !url.startsWith(`http://${address}:`) || new URL(url).origin !== url)
      throw new Error("Unexpected server address")
    const post = async (path: string) => {
      const response = await fetch(`${url}/api/${path}`, {
        method: "POST",
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
        body: "{}",
        redirect: "error",
      })
      if (!response.ok) throw new Error("Could not host a room")
      return response.json()
    }
    const { data } = (await post("session")) as { data: { id: string } }
    const { code } = (await post("pair")) as { code: string }
    return { line: handoff(url, code, data.id), stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
