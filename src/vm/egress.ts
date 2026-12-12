import { lookup } from "node:dns/promises"
import { once } from "node:events"
import { createServer, type IncomingMessage } from "node:http"
import { request } from "node:https"
import { BlockList, isIP } from "node:net"
import type { VmSpec } from "./index.ts"

type Rule = { host: string; auth?: "bearer" }
export type EgressSpec = VmSpec & { egress?: readonly Rule[] }

function hostname(value: string) {
  const name = value.replace(/\.$/, "").toLowerCase()
  if (name.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name)) {
    throw new Error("Invalid egress host")
  }
  return name
}

export function allowlist(rules: readonly Rule[]) {
  const hosts = new Map<string, boolean>()
  for (const { host, auth } of rules) {
    const name = hostname(host)
    if (hosts.has(name) || (auth !== undefined && auth !== "bearer")) throw new Error("Invalid egress rule")
    hosts.set(name, auth === "bearer")
  }
  return (target: string) => {
    const match = /^https:\/\/([a-z0-9.-]+)(?::443)?(?=[/?]|$)/i.exec(target)
    if (!match || /[^!-~]|[\\#]/.test(target)) throw new Error("Invalid egress URL")
    const host = hostname(match[1])
    const auth = hosts.get(host)
    if (auth === undefined) throw new Error("Host denied")
    const url = new URL(target)
    return { host, auth, path: url.pathname + url.search }
  }
}

const reserved = new BlockList()
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [address, prefix] = cidr.split("/")
  reserved.addSubnet(address, Number(prefix))
}

const globalV6 = new BlockList()
globalV6.addSubnet("2000::", 3, "ipv6")
reserved.addSubnet("2001::", 23, "ipv6")
reserved.addSubnet("2001:db8::", 32, "ipv6")
reserved.addSubnet("2002::", 16, "ipv6")
reserved.addSubnet("3fff::", 20, "ipv6")

export function publicAddress(answers: readonly { address: string }[]) {
  for (const { address } of answers) {
    const family = isIP(address) === 4 ? "ipv4" : "ipv6"
    if ((family === "ipv6" && !globalV6.check(address, family)) || reserved.check(address, family)) {
      throw new Error("Address denied")
    }
  }
  if (!answers.length) throw new Error("No address")
  return (answers.find(({ address }) => isIP(address) === 4) ?? answers[0]).address
}

async function get(host: string, path: string, address: string, token: string | null, signal: AbortSignal) {
  const call = request({
    hostname: address,
    servername: host,
    rejectUnauthorized: true,
    agent: false,
    headers: { host, "accept-encoding": "identity", ...(token && { authorization: `Bearer ${token}` }) },
    path,
    signal,
  })
  const reply = once(call, "response")
  call.end()
  const [response] = (await reply) as [IncomingMessage]
  const status = response.statusCode
  if (!status || (status >= 300 && status < 400) || response.headers["content-encoding"]) {
    response.destroy()
    throw new Error("Response denied")
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > 4 << 20) throw new Error("Response too large")
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  if (token && body.includes(token)) throw new Error("Response denied")
  return { status, body }
}

export async function listenForEgress({ botId, egress }: EgressSpec, vsock: string, exited: Promise<unknown>) {
  if (!egress?.length) return
  const match = allowlist(egress)
  const stopped = new AbortController()
  const server = createServer(async (req, res) => {
    res.setHeader("Connection", "close")
    try {
      if (req.method !== "GET" || !req.url) throw new Error("Invalid request")
      const { host, auth, path } = match(req.url)
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(10_000)])
      const address = publicAddress(await lookup(host, { all: true }))
      let token: string | null = null
      if (auth) {
        if (!botId) throw new Error("Missing bot")
        token = await Bun.secrets.get({ service: "opencode-together", name: `${botId}:${host}` })
        if (!token || !/^[!-~]+$/.test(token)) throw new Error("Invalid credential")
      }
      signal.throwIfAborted()
      const { status, body } = await get(host, path, address, token, signal)
      res.writeHead(status, { "Content-Length": body.length })
      res.end(body)
    } catch {
      res.writeHead(403, { "Content-Length": 0 })
      res.end()
    }
  })
  server.setTimeout(15_000)
  server.listen(`${vsock}_54`)
  await once(server, "listening")
  exited.then(() => {
    stopped.abort()
    server.close()
    server.closeAllConnections()
  })
}
