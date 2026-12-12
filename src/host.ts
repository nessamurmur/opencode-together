import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { homedir, networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { FunnelError, funnelLabel, openFunnel } from "./funnel.ts"
import { inviteLink } from "./invite-link.ts"

export const warning =
  "Use only a trusted LAN. Anyone on the network could intercept the unencrypted connection and gain full server access, including the ability to run commands."

export const inviteWarning =
  "Send this link privately. It works once within 5 minutes. Guests get full server access and can run commands."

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

export function hostChoices() {
  return [...networks(), { kind: funnelLabel, address: "127.0.0.1" }]
}

function roomHome() {
  const config = process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config")
  const dataHome = mkdtempSync(join(tmpdir(), "together-room-"))
  const configHome = join(dataHome, "config")
  try {
    for (const subdir of ["", "agents"]) {
      const source = join(config, "opencode", subdir)
      const target = join(configHome, "opencode", subdir)
      mkdirSync(target, { recursive: true })
      if (!existsSync(source)) continue
      for (const name of readdirSync(source)) {
        if (!subdir && name.toLowerCase() === "agents") continue
        symlinkSync(join(source, name), join(target, name))
      }
    }
    return { dataHome, configHome }
  } catch (error) {
    rmSync(dataHome, { recursive: true, force: true })
    throw error
  }
}

export async function startHost(
  address: string,
  directory: string,
  [cli, ...args]: readonly string[] = ["opencode"],
  sharePublicly = false,
) {
  if (sharePublicly && address !== "127.0.0.1") throw new Error("Funnel requires a local room")
  if (!networks().some((item) => item.address === address)) throw new Error("Network unavailable")
  const password = crypto.randomUUID()
  const { dataHome, configHome } = roomHome()
  // OpenCode closes a --stdio server on EOF, even if the hosting client crashes.
  const child = spawn(cli, [...args, "serve", "--stdio", "--hostname", address, "--port", "0"], {
    cwd: directory,
    env: {
      ...process.env,
      OPENCODE_PASSWORD: password,
      OPENCODE_DB: ":memory:",
      OPENCODE_TOGETHER_BOT_HOST: undefined,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
    },
    stdio: ["pipe", "pipe", "ignore"],
  })
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve())).then(() =>
    rmSync(dataHome, { recursive: true, force: true }),
  )
  let funnel: Awaited<ReturnType<typeof openFunnel>> | undefined
  const stop = async () => {
    await funnel?.stop()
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
    if (sharePublicly) {
      funnel = await openFunnel(new URL(url).port)
      funnel.closed.then(() => {
        funnel = undefined
      })
      exited.then(() => funnel?.stop())
    }
    const pair = async (origin: string) => {
      const { code } = (await post("pair")) as { code: string }
      const line = inviteLink({ origin, code, sessionID: data.id })
      if (!line) throw new Error("Invalid invite")
      return line
    }
    const inviteGuest = async () => {
      if (!funnel) throw new FunnelError("Funnel is off.")
      const line = await pair(funnel.origin)
      if (!funnel) throw new FunnelError("Funnel closed before the invite was ready.")
      return line
    }
    return {
      line: sharePublicly ? await inviteGuest() : await pair(url),
      inviteGuest,
      pair: () => pair(url),
      get funnel() {
        return funnel
      },
      stop,
    }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
