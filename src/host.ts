import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { createInterface } from "node:readline"
import { inviteLink } from "./invite-link.ts"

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

export async function startHost(address: string, directory: string, [cli, ...args]: readonly string[] = ["opencode"]) {
  if (!networks().some((item) => item.address === address)) throw new Error("Network unavailable")
  const password = crypto.randomUUID()
  const dataHome = mkdtempSync(`${tmpdir()}/together-room-`)
  // OpenCode closes a --stdio server on EOF, even if the hosting client crashes.
  const child = spawn(cli, [...args, "serve", "--stdio", "--hostname", address, "--port", "0"], {
    cwd: directory,
    env: { ...process.env, OPENCODE_PASSWORD: password, OPENCODE_DB: ":memory:", XDG_DATA_HOME: dataHome },
    stdio: ["pipe", "pipe", "ignore"],
  })
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve())).then(() =>
    rmSync(dataHome, { recursive: true, force: true }),
  )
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
    const pair = async () => {
      const { code } = (await post("pair")) as { code: string }
      const line = inviteLink({ origin: url, code, sessionID: data.id })
      if (!line) throw new Error("Invalid invite")
      return line
    }
    return { line: await pair(), pair, stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
