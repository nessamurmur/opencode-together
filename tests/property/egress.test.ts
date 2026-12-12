import { expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import type { LookupAddress } from "node:dns"
import * as dns from "node:dns/promises"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import * as https from "node:https"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { allowlist, listenForEgress, publicAddresses } from "../../src/vm/egress.ts"
import { botSpec } from "../../src/vm/index.ts"

const label = gs.arrays(gs.sampledFrom(["a", "b", "z", "0"]), { minSize: 1, maxSize: 12 }).map((cs) => cs.join(""))
const octet = gs.integers({ minValue: 0, maxValue: 255 })

test("case and one final dot preserve the exact host and its auth policy", () =>
  hegel.test((tc) => {
    const host = `${tc.draw(label, "label")}.example.com`
    const variant = () => (tc.draw(gs.booleans()) ? host.toUpperCase() : host) + tc.draw(gs.sampledFrom(["", "."]))
    const match = allowlist([{ host: variant(), auth: "bearer" }])
    expect(match(`https://${variant()}:443/a?q=b`)).toEqual({ host, auth: true, path: "/a?q=b" })
    expect(() => match(`https://${host}../`)).toThrow()
    expect(() => allowlist([{ host }, { host: variant() }])).toThrow()
  }))

test("a prefix cannot extend an allowed name", () =>
  hegel.test((tc) => {
    const prefix = tc.draw(label, "prefix")
    const match = allowlist([{ host: "example.com" }])
    expect(() => match(`https://${prefix}example.com/`)).toThrow()
    expect(() => match(`https://${prefix}.example.com/`)).toThrow()
  }))

test("neither userinfo nor a suffix can change the authority", () =>
  hegel.test((tc) => {
    const name = tc.draw(label, "name")
    const match = allowlist([{ host: "example.com" }])
    for (const target of [
      `${name}@example.com`,
      `${name}:pw@example.com`,
      "@example.com",
      "example.com@other.test",
      `example.com.${name}.test`,
      `example.com\\@${name}.test`,
      "ex%61mple.com",
      "example.com:80",
      "example.com\r\nHost: other.test",
      "example.com%00.other.test",
    ])
      expect(() => match(`https://${target}/`)).toThrow()
    expect(() => match("http://example.com")).toThrow()
  }))

test("an IP literal cannot be allowed even by naming it in the definition", () =>
  hegel.test((tc) => {
    const parts = Array.from({ length: 4 }, () => tc.draw(octet))
    const ip = parts.join(".")
    for (const host of [ip, `${ip}.`, `[::ffff:${ip}]`, "[::1]", String(parts[0]), `0x${parts[0].toString(16)}.1`]) {
      expect(() => allowlist([{ host }])).toThrow()
      expect(() => allowlist([{ host: "example.com" }])(`https://${host}/`)).toThrow()
    }
  }))

const publicIP = "93.184.216.34"
test("one private or special DNS answer denies the whole set in either order", () =>
  hegel.test((tc) => {
    const suffix = `${tc.draw(octet)}.${tc.draw(octet)}`
    const privateIP = tc.draw(
      gs.sampledFrom([
        `10.1.${suffix}`,
        `127.0.${suffix}`,
        `192.168.${suffix}`,
        `169.254.${suffix}`,
        `172.${tc.draw(gs.integers({ minValue: 16, maxValue: 31 }))}.${suffix}`,
        `100.${tc.draw(gs.integers({ minValue: 64, maxValue: 127 }))}.${suffix}`,
        "0.0.0.0",
        "224.0.0.1",
        "198.18.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "fe80::1",
        "fc00::1",
        "fd00::1",
        `::ffff:10.1.${suffix}`,
        "64:ff9b::a00:1",
        "2002:a00:1::",
        "2001:db8::1",
      ]),
      "address",
    )
    const good = { address: publicIP }
    const bad = { address: privateIP }
    expect(publicAddresses([good])).toEqual([publicIP])
    expect(() => publicAddresses([good, bad])).toThrow()
    expect(() => publicAddresses([bad, good])).toThrow()
    expect(() => publicAddresses([])).toThrow()
  }))

async function guest(socket: string, target: string, method = "GET") {
  const client = connect(`${socket}_54`)
  client.write(`${method} ${target} HTTP/1.1\r\nHost: bogus.test\r\nAuthorization: guest\r\nConnection: close\r\n\r\n`)
  return (await Array.fromAsync(client)).join("")
}

test("without a policy the host does not bind the egress port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "off-"))
  try {
    const path = join(dir, "v")
    const exited = Promise.withResolvers<void>()
    await listenForEgress(botSpec(), path, exited.promise)
    expect(existsSync(`${path}_54`)).toBe(false)
    exited.resolve()
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})

async function proxy() {
  const dir = await mkdtemp(join(tmpdir(), "egress-"))
  const socket = join(dir, "v")
  const exited = Promise.withResolvers<void>()
  const key = join(dir, "key")
  const cert = join(dir, "cert")
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=example.com",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  )
  const ca = await readFile(cert)
  const token = crypto.randomUUID()
  const seen: { path?: string; host?: string; authenticated: boolean }[] = []
  const redirect = { location: "" }
  const full = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const origin = https.createServer({ cert: ca, key: await readFile(key) }, (req, res) => {
    seen.push({ path: req.url, host: req.headers.host, authenticated: req.headers.authorization === `Bearer ${token}` })
    res.setHeader("X-Echo", token)
    if (req.url === "/large") return res.end(Buffer.alloc(4 * 1024 * 1024 + 1))
    if (req.url === "/redirect") res.writeHead(302, redirect)
    if (req.url === "/identity") res.setHeader("Content-Encoding", "Identity")
    if (req.url === "/hold") {
      if (seen.length === 4) full.resolve()
      release.promise.then(() => res.end("answer"))
      return
    }
    if (req.url === "/echo") {
      res.write(token.slice(0, 5))
      res.end(token.slice(5))
    } else res.end("answer")
  })
  origin.listen(0, "127.0.0.1")
  await once(origin, "listening")
  const addr = origin.address()
  if (!addr || typeof addr === "string") throw new Error("Missing test port")
  const send = https.request
  const dialed: string[] = []
  const outbound = spyOn(https, "request").mockImplementation((options) => {
    if (typeof options === "string" || options instanceof URL) throw new Error("Expected HTTPS options")
    dialed.push(String(options.hostname))
    if (options.hostname === unreachable) return send({ ...options, hostname: "127.0.0.1", port: 1 })
    return send({ ...options, hostname: "127.0.0.1", port: addr.port, ca })
  })
  const resolver: { lookup(name: string, opts: { all: true }): Promise<LookupAddress[]> } = dns
  const resolve = spyOn(resolver, "lookup").mockResolvedValue([{ address: publicIP, family: 4 }])
  const secret = spyOn(Bun.secrets, "get").mockResolvedValue(token)
  const egress = [{ host: "example.com", auth: "bearer" }, { host: "other.test" }] as const
  await listenForEgress({ ...botSpec("bot"), egress }, socket, exited.promise)
  return {
    socket,
    token,
    seen,
    dialed,
    resolve,
    secret,
    exited,
    redirect,
    full,
    release,
    async [Symbol.asyncDispose]() {
      release.resolve()
      exited.resolve()
      outbound.mockRestore()
      resolve.mockRestore()
      secret.mockRestore()
      origin.close()
      await rm(dir, { force: true, recursive: true })
    },
  }
}

const unreachable = "93.184.216.35"

test("a Punycode top-level domain matches its HTTPS URL", () => {
  const host = "example.xn--p1ai"
  expect(allowlist([{ host }])(`https://${host}/`).host).toBe(host)
  expect(() => allowlist([{ host: "example.xn--a" }])).toThrow()
})

test("DNS lookup uses an absolute name", async () => {
  await using fixture = await proxy()
  await guest(fixture.socket, "https://example.com/")
  expect(fixture.resolve).toHaveBeenCalledWith("example.com.", { all: true })
})

test("identity encoding returns the uncompressed body", async () => {
  await using fixture = await proxy()
  expect(await guest(fixture.socket, "https://example.com/identity")).toEndWith("answer")
})

test("a failed IPv4 connection falls back to a checked IPv6 address", async () => {
  await using fixture = await proxy()
  const ipv6 = "2606:2800:220:1:248:1893:25c8:1946"
  fixture.resolve.mockResolvedValue([
    { address: unreachable, family: 4 },
    { address: ipv6, family: 6 },
  ])
  expect(await guest(fixture.socket, "https://example.com/")).toEndWith("answer")
  expect(fixture.dialed).toEqual([unreachable, ipv6])
  expect(fixture.resolve).toHaveBeenCalledTimes(1)
})

test("four active downloads block a fifth until one finishes", async () => {
  await using fixture = await proxy()
  const pending = Array.from({ length: 4 }, () => guest(fixture.socket, "https://example.com/hold"))
  try {
    await fixture.full.promise
    expect(await guest(fixture.socket, "https://example.com/")).toStartWith("HTTP/1.1 429 ")
    expect(fixture.dialed).toHaveLength(4)
  } finally {
    fixture.release.resolve()
    await Promise.all(pending)
  }
  expect(await guest(fixture.socket, "https://example.com/")).toEndWith("answer")
})

test("the host pins DNS, supplies its own auth, and refuses redirects and reflected secrets", async () => {
  await using fixture = await proxy()
  const { socket, token, seen, dialed, resolve, secret, exited, redirect } = fixture
  const result = await guest(socket, "https://EXAMPLE.com./a?q=1")
  expect(result.includes(token)).toBe(false)
  expect(result).toStartWith("HTTP/1.1 200 ")
  expect(result).toEndWith("answer")
  expect(seen).toEqual([{ path: "/a?q=1", host: "example.com", authenticated: true }])
  expect(dialed).toEqual([publicIP])
  expect(secret).toHaveBeenCalledWith({ service: "opencode-together", name: "bot:example.com" })
  const echo = await guest(socket, "https://example.com/echo")
  expect(echo.includes(token)).toBe(false)
  expect(echo).toStartWith("HTTP/1.1 403 ")
  await hegel.testAsync(
    async (tc) => {
      redirect.location = `https://${tc.draw(label, "redirect")}.example.com/`
      const before = dialed.length
      const result = await guest(socket, "https://example.com/redirect")
      expect(result).toStartWith("HTTP/1.1 403 ")
      expect(result).not.toContain(redirect.location)
      expect(dialed.length).toBe(before + 1)
    },
    { testCases: 20 },
  )
  expect(await guest(socket, "https://other.test/")).toStartWith("HTTP/1.1 403 ")
  expect(await guest(socket, "https://example.com/large")).toStartWith("HTTP/1.1 403 ")
  const before = dialed.length
  secret.mockResolvedValue(null)
  expect(await guest(socket, "https://example.com/")).toStartWith("HTTP/1.1 403 ")
  expect(await guest(socket, "https://example.com/", "POST")).toStartWith("HTTP/1.1 403 ")
  secret.mockResolvedValue(token)
  resolve.mockResolvedValue([
    { address: publicIP, family: 4 },
    { address: "127.0.0.1", family: 4 },
  ])
  expect(await guest(socket, "https://example.com/")).toStartWith("HTTP/1.1 403 ")
  expect(dialed.length).toBe(before)
  exited.resolve()
  await exited.promise
  expect(existsSync(`${socket}_54`)).toBe(false)
}, 15_000)
