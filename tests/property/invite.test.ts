import { expect, test } from "bun:test"
import { BlockList } from "node:net"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { classify } from "../../src/tui/address.ts"
import { invite } from "../../src/tui/invite.ts"

// An independent oracle for well-formed IPs: Node's BlockList, which also reads ::ffff:a.b.c.d as IPv4.
const ranges = (cidrs: [string, number, "ipv4" | "ipv6"][]) => {
  const list = new BlockList()
  for (const [address, prefix, family] of cidrs) list.addSubnet(address, prefix, family)
  return list
}
const LOOPBACK = ranges([
  ["127.0.0.0", 8, "ipv4"],
  ["::1", 128, "ipv6"],
])
// Unspecified, and IPv6 link-local, which needs an interface scope that a URL cannot carry.
const UNUSABLE = ranges([
  ["0.0.0.0", 8, "ipv4"],
  ["::", 128, "ipv6"],
  ["fe80::", 10, "ipv6"],
])
const PRIVATE = ranges([
  ["10.0.0.0", 8, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["fc00::", 7, "ipv6"],
])
const expected = (ip: string) => {
  const family = ip.includes(":") ? "ipv6" : "ipv4"
  if (LOOPBACK.check(ip, family)) return "loopback"
  if (UNUSABLE.check(ip, family)) return "unknown"
  return PRIVATE.check(ip, family) ? "private" : "public"
}

const octet = gs.integers({ minValue: 0, maxValue: 255 })
// Uniform IPs rarely land in a private range, so start some at a range's first octet.
const v4 = gs.composite((tc) => {
  const first = tc.draw(gs.oneOf(gs.sampledFrom([0, 10, 100, 127, 169, 172, 192]), octet), "first")
  return [first, tc.draw(octet), tc.draw(octet), tc.draw(octet)].join(".")
})
const v6 = gs.oneOf(
  gs.ipAddresses({ version: 6 }),
  gs.composite(
    (tc) => `${tc.draw(gs.sampledFrom(["fe80::", "febf::", "fc00::", "fdff::", "fec0::", "::ffff:"]))}${tc.draw(v4)}`,
  ),
)
const bracket = (ip: string) => (ip.includes(":") ? `[${ip}]` : ip)

test("a well-formed IP is classified as Node's BlockList would", () =>
  hegel.test((tc) => {
    const ip = tc.draw(gs.oneOf(v4, gs.ipAddresses({ version: 4 }), v6), "ip")
    expect(classify(`http://${bracket(ip)}:4096`)).toBe(expected(ip))
  }))

// Any host at all: IPs, names, look-alikes of private ones and junk.
const host = gs.oneOf(
  v4.map(bracket),
  v6.map(bracket),
  gs.domains({ maxLength: 40 }),
  gs.composite(
    (tc) =>
      `${tc.draw(gs.sampledFrom(["", "evil-", "a.", "a.."]))}ts.net${tc.draw(gs.sampledFrom(["", ".", ".example.com"]))}`,
  ),
  gs.composite((tc) => `${tc.draw(gs.sampledFrom(["0", "00", "0x"]))}${tc.draw(v4)}`),
  gs.composite((tc) => `${tc.draw(gs.sampledFrom(["user@", "u:p@", "10.0.0.1@"]))}${tc.draw(v4)}`),
  gs.text({ maxSize: 20 }),
)

test("plain HTTP on a public or unknown address never gets a line without --insecure", () =>
  hegel.test((tc) => {
    const urls = tc.draw(
      gs.arrays(
        host.map((name) => `http://${name}:4096`),
        { minSize: 1, maxSize: 3 },
      ),
      "urls",
    )
    const insecure = tc.draw(gs.booleans(), "insecure")
    const classes = urls.map(classify)
    tc.note(`classes: ${classes.join(", ")}`)
    if (!classes.every((address) => address === "public" || address === "unknown")) return
    if (!insecure || !urls.every((url) => URL.canParse(url))) {
      expect(invite({ urls, code: "c0de", expiresInSeconds: 300, insecure: false }).kind).toBe("refused")
      return
    }
    expect(invite({ urls, code: "c0de", expiresInSeconds: 300, insecure }).kind).toBe("line")
  }))
