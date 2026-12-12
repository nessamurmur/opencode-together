import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { classify } from "../../src/tui/address.ts"

// Hosts written so that a lax parser would read a private or loopback address into them. Each must be "unknown",
// so an invite never sends its link there over plain HTTP.

const octet = gs.integers({ minValue: 0, maxValue: 255 })
// First octets of the private, loopback and CGNAT ranges, so a misread lands somewhere that would be trusted.
const first = gs.oneOf(gs.sampledFrom([10, 100, 127, 169, 172, 192]), octet)
const badOctet = gs.oneOf(
  octet.map((n) => `0${n}`),
  gs.integers({ minValue: 256, maxValue: 999 }).map(String),
  octet.map((n) => `0x${n.toString(16)}`),
)

const sloppyV4 = gs.composite((tc) => {
  const parts = [tc.draw(first), tc.draw(octet), tc.draw(octet), tc.draw(octet)].map(String)
  parts[tc.draw(gs.integers({ minValue: 0, maxValue: 3 }), "bad part")] = tc.draw(badOctet, "written as")
  return parts.join(".")
})

test("an IPv4 address with a leading zero, an octet over 255 or a hex part is unknown, mapped into IPv6 too", () =>
  hegel.test((tc) => {
    const ip = tc.draw(sloppyV4, "ip")
    const url = tc.draw(gs.sampledFrom([`http://${ip}:4096`, `http://${ip}/`, `http://[::ffff:${ip}]:4096`]), "url")
    expect(classify(url)).toBe("unknown")
  }))

const trusted = gs.sampledFrom([
  "10.0.0.5",
  "192.168.1.5",
  "100.101.102.103",
  "127.0.0.1",
  "localhost",
  "[::1]",
  "[fd7a:115c:a1e0::1]",
  "host.example.ts.net",
  "pair.example.com",
  "203.0.113.5",
])
const credentials = gs.sampledFrom(["user@", "user:pass@", ":@", "u:@", "192.0.2.1@", "a%40b@"])

test("a URL with credentials in it is unknown, over https too, whatever host follows them", () =>
  hegel.test((tc) => {
    const scheme = tc.draw(gs.sampledFrom(["http", "https", "HTTPS"]), "scheme")
    const port = tc.draw(gs.sampledFrom(["", ":4096"]), "port")
    const url = `${scheme}://${tc.draw(credentials, "credentials")}${tc.draw(trusted, "host")}${port}/`
    expect(classify(url)).toBe("unknown")
  }))

// One DNS label from a small alphabet, so hyphens at the edges come up often.
const label = gs.arrays(gs.sampledFrom(["a", "z", "0", "9", "-"]), { minSize: 1, maxSize: 4 }).map((cs) => cs.join(""))
const validLabel = (text: string) => !text.startsWith("-") && !text.endsWith("-")

test("only a well-formed name under ts.net is private; look-alikes are unknown", () =>
  hegel.test((tc) => {
    const labels = tc.draw(gs.arrays(label, { minSize: 1, maxSize: 3 }), "labels")
    const name = labels.join(".")
    const form = tc.draw(
      gs.sampledFrom(["sub", "glued", "trailing dot", "suffix", "hyphen", "bare", "empty label"] as const),
      "form",
    )
    const host = {
      sub: `${name}.ts.net`,
      glued: `${name}ts.net`,
      "trailing dot": `${name}.ts.net.`,
      suffix: `${name}.ts.net.example.com`,
      hyphen: `${name}-ts.net`,
      bare: "ts.net",
      "empty label": `${name}..ts.net`,
    }[form]
    const upper = tc.draw(gs.booleans(), "upper case")
    const url = `http://${upper ? host.toUpperCase() : host}:4096`
    const expected = form === "sub" && labels.every(validLabel) ? "private" : "unknown"
    expect(classify(url)).toBe(expected)
  }))
