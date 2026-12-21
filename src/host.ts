import { spawn } from "node:child_process"
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { homedir, networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { localBotStore } from "./bots/store.ts"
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

export async function startHost(
  address: string,
  directory: string,
  [cli, ...args]: readonly string[] = ["opencode"],
  sharePublicly = false,
) {
  if (sharePublicly && address !== "127.0.0.1") throw new Error("Funnel requires a local room")
  if (!networks().some((item) => item.address === address)) throw new Error("Network unavailable")
  const password = crypto.randomUUID()
  const config = process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config")
  const agents = join(config, "opencode", "agents")
  const dataHome = mkdtempSync(`${tmpdir()}/together-room-`)
  // OpenCode closes a --stdio server on EOF, even if the hosting client crashes.
  const child = spawn(cli, [...args, "serve", "--stdio", "--hostname", address, "--port", "0"], {
    cwd: directory,
    env: {
      ...process.env,
      OPENCODE_PASSWORD: password,
      OPENCODE_DB: ":memory:",
      OPENCODE_TOGETHER_BOT_HOST: undefined,
      XDG_DATA_HOME: dataHome,
    },
    stdio: ["pipe", "pipe", "ignore"],
  })
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()))
  let cleaned: Promise<void> | undefined
  const cleanup = () => {
    if (cleaned) return cleaned
    cleaned = exited.then(async () => {
      const bots = join(dataHome, "opencode", "together", "bots")
      const ids = new Set((await localBotStore(bots).list()).map((bot) => bot.id))
      // Opening chat creates a memory directory that survives concurrent deletion of the bot record.
      const botID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      for (const entry of readdirSync(bots, { withFileTypes: true })) {
        if (!entry.isDirectory() || !botID.test(entry.name)) continue
        if (lstatSync(join(bots, entry.name, "memory"), { throwIfNoEntry: false })?.isDirectory()) ids.add(entry.name)
      }
      for (const id of ids) rmSync(join(agents, `together-${id}.md`), { force: true })
      rmSync(dataHome, { recursive: true, force: true })
    })
    cleaned.catch(() => {
      cleaned = undefined
    })
    return cleaned
  }
  cleanup()
  let funnel: Awaited<ReturnType<typeof openFunnel>> | undefined
  const stop = async () => {
    await funnel?.stop()
    child.stdin.end()
    return cleanup()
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
    const post = async (path: string, body: Record<string, unknown> = {}) => {
      const response = await fetch(`${url}/api/${path}`, {
        method: "POST",
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
      })
      if (!response.ok) throw new Error("Could not host a room")
      return response.json()
    }
    const { data } = (await post("session", { title: "Hosted room" })) as { data: { id: string } }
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
