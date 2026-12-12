import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { parseInvite } from "../../src/invite-link.ts"
import { invite } from "../../src/tui/invite.ts"

const tailnet = [
  "http://100.64.0.1:4096",
  "http://100.127.255.255:4096",
  "http://host.example.ts.net:4096",
  "http://[fd7a:115c:a1e0::1]:4096",
]
const https = ["https://pair.example.com:443", "https://203.0.113.5:8443"]
const lan = ["http://192.168.1.5:4096", "http://[fd00::1]:4096"]
const local = ["http://127.0.0.1:4096", "http://[::1]:4096"]
const unsafe = [
  "http://203.0.113.5:4096",
  "http://[fe80::1]:4096",
  "http://evil-ts.net:4096",
  "http://100.64.example.com:4096",
  "http://100.128.0.1:4096",
]
const anyURL = gs.sampledFrom([...tailnet, ...https, ...lan, ...local, ...unsafe])

test("prefer the tailnet in any order, require LAN consent and never leak an alternate address", () =>
  hegel.test((tc) => {
    const urls = tc.draw(gs.arrays(anyURL, { minSize: 1, maxSize: 6 }), "urls")
    const insecure = tc.draw(gs.booleans(), "trusted LAN")
    const code = "A".repeat(22)
    const result = invite({ urls, code, expiresInSeconds: 300, insecure, sessionID: "ses_test" })
    const preferred = [tailnet, https, lan].find((group) => urls.some((url) => group.includes(url)))
    const allowed = preferred ?? (urls.every((url) => local.includes(url)) ? local : [])
    if (result.kind === "line") {
      const fields = parseInvite(result.line)
      if (!fields) throw new Error("Unusable invite")
      expect(allowed).toContain(fields.origin)
      expect(urls).toContain(fields.origin)
      expect(fields.code).toBe(code)
      if (preferred === lan || preferred === tailnet) expect(insecure).toBe(true)
      for (const url of urls) if (url !== fields.origin) expect(result.message).not.toContain(url)
    } else {
      if ((preferred === lan || preferred === tailnet) && !insecure) expect(result.kind).toBe("lan")
      else expect(allowed).toHaveLength(0)
      expect(result.message).not.toContain(code)
      for (const url of urls) expect(result.message).not.toContain(url)
    }
  }))
