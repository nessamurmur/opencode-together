import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { networks } from "../../src/host.ts"

const ip = (address: string) => ({ address, family: "IPv4", internal: false })
const octet = gs.integers({ minValue: 0, maxValue: 255 })

test("prefer the tailnet and offer only private LAN interfaces, regardless of interface order", () =>
  hegel.test((tc) => {
    const b = tc.draw(octet, "second octet")
    const suffix = `${tc.draw(octet)}.${tc.draw(octet)}`
    const tail = `100.${tc.draw(gs.integers({ minValue: 64, maxValue: 127 }))}.${suffix}`
    const lan = [`10.${b}.${suffix}`, `172.${b}.${suffix}`, `192.${b}.${suffix}`]
    const other = [...lan, `100.${b}.${suffix}`, "0.0.0.0", "203.0.113.1"].map(ip)
    const choices = networks(
      tc.draw(gs.booleans()) ? { tailscale0: [ip(tail)], other } : { other, tailscale0: [ip(tail)] },
    )
    expect(choices[0]).toEqual({ kind: "Tailnet", address: tail })
    const allowed = [lan[0]]
    if (b >= 16 && b < 32) allowed.push(lan[1])
    if (b === 168) allowed.push(lan[2])
    expect(choices.slice(1)).toEqual([
      { kind: "This machine only", address: "127.0.0.1" },
      ...allowed.map((address) => ({ kind: "LAN", address })),
    ])
  }))
