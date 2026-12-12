// Where an invite's session token would travel. Pure: no DNS, no network.

/**
 * - `loopback`: only this machine.
 * - `private`: a private, IPv4 link-local, CGNAT (Tailscale) or unique-local IP, or a `*.ts.net` name.
 * - `https`: encrypted, wherever it goes.
 * - `public`: a public IP over plain HTTP.
 * - `unknown`: any other host name, an IPv6 link-local IP, or a URL that is malformed or written in a way we do not trust.
 */
export type Address = "loopback" | "private" | "https" | "public" | "unknown"

type Range = readonly [Address, bigint, number]

const CGNAT = 0x64400000n
const V4: readonly Range[] = [
  ["loopback", 0x7f000000n, 8],
  ["unknown", 0n, 8],
  ["private", 0x0a000000n, 8],
  ["private", 0xac100000n, 12],
  ["private", 0xc0a80000n, 16],
  ["private", 0xa9fe0000n, 16],
  ["private", CGNAT, 10],
]
const V6: readonly Range[] = [
  ["loopback", 1n, 128],
  ["unknown", 0n, 128],
  // A bare fe80:: address needs an interface scope, which a URL cannot carry, so a teammate cannot use it.
  ["unknown", 0xfe80n << 112n, 10],
  ["private", 0xfc00n << 112n, 7],
]

const lookup = (ranges: readonly Range[], width: bigint, ip: bigint): Address =>
  ranges.find(([, base, bits]) => ip >> (width - BigInt(bits)) === base >> (width - BigInt(bits)))?.[0] ?? "public"

// Dotted decimal only: no leading zeros, no octal, hex or short forms, each part 0 to 255.
const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)"
const DOTTED = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`)

const parseV4 = (text: string) => {
  const parts = DOTTED.exec(text)?.slice(1)
  return parts?.reduce((ip, part) => (ip << 8n) | BigInt(part), 0n)
}

const parseV6 = (text: string) => {
  if (!/^[\da-f:.]+$/i.test(text)) return undefined
  const groups = (side: string) =>
    side === ""
      ? []
      : side.split(":").flatMap((group) => {
          if (!group.includes(".")) return [BigInt(`0x${group}`)]
          const v4 = parseV4(group)
          return v4 === undefined ? [-1n] : [v4 >> 16n, v4 & 0xffffn]
        })
  const [head = "", tail] = text.split("::")
  const left = groups(head)
  const right = tail === undefined ? [] : groups(tail)
  const all = [...left, ...Array(8 - left.length - right.length).fill(0n), ...right]
  return all.includes(-1n) ? undefined : all.reduce((ip, group) => (ip << 16n) | group, 0n)
}

const TAILNET = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+ts\.net$/

const host = (name: string): Address => {
  if (name === "localhost") return "loopback"
  if (name.startsWith("[")) {
    const ip = parseV6(name.slice(1, -1))
    if (ip === undefined) return "unknown"
    // ::ffff:a.b.c.d is an IPv4 address.
    return ip >> 32n === 0xffffn ? lookup(V4, 32n, ip & 0xffffffffn) : lookup(V6, 128n, ip)
  }
  const ip = parseV4(name)
  if (ip !== undefined) return lookup(V4, 32n, ip)
  return TAILNET.test(name) ? "private" : "unknown"
}

// The host as written, since URL rewrites 010.0.0.1 to 8.0.0.1 and 0x7f.1 to 127.0.0.1. Fails on credentials.
const AUTHORITY = /^(https?):\/\/(\[[^\]]*\]|[^/?#:@[\]]*)(?::\d*)?(?:[/?#]|$)/i

export function classify(url: string): Address {
  const match = AUTHORITY.exec(url)
  if (!match || !URL.canParse(url)) return "unknown"
  const [, scheme = "", name = ""] = match
  const address = host(name.toLowerCase())
  if (address === "loopback") return address
  return scheme.toLowerCase() === "https" ? "https" : address
}

/** A validated origin on Tailscale's IPv4 or IPv6 range, or a MagicDNS name. */
export function isTailnet(origin: string) {
  const name = new URL(origin).hostname
  const ip = parseV4(name)
  if (ip !== undefined) return ip >> 22n === CGNAT >> 22n
  return TAILNET.test(name) || name.startsWith("[fd7a:115c:a1e0:")
}
