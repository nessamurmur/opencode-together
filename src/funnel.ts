import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { type AddressInfo, connect, createServer } from "node:net"
import { createInterface } from "node:readline"
import { promisify } from "node:util"

export const funnelLabel = "Share beyond my network"
export const publicWarning =
  "Tailscale Funnel makes this server public on the internet. Anyone with the invite can get full server access and run commands."

export class FunnelError extends Error {}

export async function openFunnel(port: string) {
  try {
    const { stdout } = await promisify(execFile)("tailscale", ["status", "--json"], { timeout: 5000 })
    if (JSON.parse(stdout).BackendState !== "Running") throw new FunnelError()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new FunnelError("Install the Tailscale CLI and sign in to your Tailscale account.")
    throw new FunnelError("Start Tailscale and sign in to your account before sharing.")
  }

  // Funnel can leave upgraded connections open. Keep them separate from the host's local connections.
  const guests = new Set<() => void>()
  const proxy = createServer((guest) => {
    const room = connect(Number(port), "127.0.0.1")
    const disconnect = () => {
      guests.delete(disconnect)
      guest.destroy()
      room.destroy()
    }
    guests.add(disconnect)
    guest.on("error", disconnect).on("close", disconnect)
    room.on("error", disconnect).on("close", disconnect)
    guest.pipe(room).pipe(guest)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  const target = (proxy.address() as AddressInfo).port

  // The foreground command owns just this forwarding rule. Ctrl+C removes it.
  const child = spawn("tailscale", ["funnel", String(target)], { stdio: ["ignore", "pipe", "pipe"] })
  const interrupt = () => child.kill("SIGINT")
  process.once("exit", interrupt)
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      proxy.close()
      for (const disconnect of guests) disconnect()
      process.off("exit", interrupt)
      resolve()
    })
  })
  const stop = async () => {
    interrupt()
    const force = setTimeout(() => child.kill("SIGKILL"), 2000)
    await closed
    clearTimeout(force)
  }
  const unavailable = new FunnelError("Enable Funnel for your tailnet and check that HTTPS port 443 is available.")
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000)
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      child.once("error", () => reject(unavailable))
      child.once("close", () => reject(unavailable))
      for (const input of [child.stdout, child.stderr]) {
        createInterface({ input }).on("line", (line) => {
          const url = line.trim()
          if (/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\/?$/i.test(url)) resolve(url)
        })
      }
    })
    return { origin, stop, closed }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
