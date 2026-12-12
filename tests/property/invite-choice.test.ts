import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { invite, REFUSED } from "../../src/tui/invite.ts"

// Each URL with the class it belongs to, written out here so the test does not trust classify().
const URLS = {
  safe: [
    "http://192.168.1.5:4096",
    "http://100.101.102.103:4096/",
    "http://host.example.ts.net:4096",
    "http://[fd7a:115c:a1e0::1]:4096",
    "https://203.0.113.5:4096",
    "https://pair.example.com/",
  ],
  public: ["http://203.0.113.5:4096", "http://198.51.100.7:4096/", "http://[2001:db8::1]:4096"],
  unknown: [
    "http://pair.example.com:4096",
    "http://[fe80::1]:4096",
    "http://010.0.0.1:4096",
    "http://evil-ts.net:4096",
  ],
  loopback: ["http://127.0.0.1:4096", "http://[::1]:4096", "http://localhost:4096/"],
} as const
type Kind = keyof typeof URLS
const kindOf = (url: string) =>
  (Object.keys(URLS) as Kind[]).find((kind) => (URLS[kind] as readonly string[]).includes(url))

const anyURL = gs.sampledFrom(Object.values(URLS).flat())
// A pairing code with characters a shell or a URL would trip on.
const code = gs.oneOf(gs.text({ minSize: 1, maxSize: 12 }), gs.sampledFrom(["c0de", "a b", "it's", "x/y?z#", "%41"]))
const bare = (url: string) => url.replace(/\/+$/, "")
// The shell words of the line that are single-quoted, unquoted: 'it'\''s' is it's.
const quoted = (line: string) =>
  [...line.matchAll(/'((?:[^']|'\\'')*)'/g)].map(([, word = ""]) => word.replaceAll("'\\''", "'"))

test("an invite opens a safe address whenever there is one, plain HTTP elsewhere only with --insecure, and redeems its code on that same server", () =>
  hegel.test((tc) => {
    const urls = tc.draw(gs.arrays(anyURL, { minSize: 1, maxSize: 4 }), "urls")
    const insecure = tc.draw(gs.booleans(), "insecure")
    const pairing = tc.draw(code, "code")
    const result = invite({ urls, code: pairing, expiresInSeconds: 300, insecure })
    const has = (kind: Kind) => urls.some((url) => kindOf(url) === kind)
    const onlyLoopback = urls.every((url) => kindOf(url) === "loopback")

    if (!has("safe") && !onlyLoopback && !insecure) {
      // Refused, and the refusal names no address and no code.
      expect(result).toEqual({ kind: "refused", message: REFUSED })
      return
    }
    if (result.kind !== "line") throw new Error(`expected a line, got: ${result.message}`)
    // The test's URLs hold no quote, so the server is one plain quoted word; the link may hold a quoted code.
    const server = /--server '([^']*)'/.exec(result.line)?.[1] ?? ""
    const link = quoted(result.line).find((word) => word.includes("/auth/connect/")) ?? ""
    tc.note(`server ${server}, link ${link}`)

    expect(urls.map(bare)).toContain(server)
    const chosen = kindOf(urls.find((url) => bare(url) === server) ?? "")
    if (has("safe")) expect(chosen).toBe("safe")
    else if (onlyLoopback) expect(chosen).toBe("loopback")
    else expect(chosen).toBe(has("public") ? "public" : "unknown")

    expect(new URL(link).origin).toBe(new URL(server).origin)
    const [, encoded = ""] = link.split("/auth/connect/")
    expect(decodeURIComponent(encoded)).toBe(pairing)
  }))
