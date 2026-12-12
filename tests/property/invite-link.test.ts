import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { inviteLink, inviteOrigin, parseInvite } from "../../src/invite-link.ts"

const bytes = gs.arrays(gs.integers({ minValue: 0, maxValue: 255 }), { minSize: 16, maxSize: 16 })
const room = gs.composite((tc) => {
  const scheme = tc.draw(gs.sampledFrom(["http", "https"]))
  const host = tc.draw(gs.sampledFrom(["127.0.0.1", "[::1]", "100.64.0.1", "host.example.ts.net", "example.com"]))
  const port = tc.draw(gs.integers({ minValue: 1, maxValue: 65535 }))
  return {
    origin: `${scheme}://${host}:${port}`,
    sessionID: `ses_${tc.draw(gs.text({ minSize: 1, maxSize: 26, alphabet: "aZ09-_" }))}`,
    code: Buffer.from(tc.draw(bytes)).toString("base64url"),
  }
})

test("new invites open the join page with the same fragment as already-issued invites", () => {
  const input = { origin: "https://example.com:443", code: "A".repeat(22), sessionID: "ses_demo" }
  const fragment = `${input.origin}/auth/connect/${input.code}?session=ses_demo&check=9c7fc6e0`
  expect(parseInvite(`https://nessamurmur.github.io/opencode-together/#${fragment}`)).toEqual(input)
  const page = new URL(inviteLink(input) ?? "")
  expect(page.pathname).toBe("/opencode-together/join/")
  expect(page.hash).toBe(`#${fragment}`)
})

test("only the server, room and one-time code round-trip in the fragment, even with credentials on the input", () =>
  hegel.test((tc) => {
    const input = tc.draw(room)
    const secret = `private-${tc.draw(gs.text({ maxSize: 20, alphabet: "xyz012" }))}`
    const extra = { ...input, password: secret, token: secret, secret }
    const link = inviteLink(extra)
    if (!link) throw new Error("No link")
    expect(parseInvite(link)).toEqual(input)
    expect(parseInvite(link.replace("/join/#", "/#"))).toEqual(input)
    expect(inviteLink(input)).toBe(link)
    expect(link).not.toContain(secret)
    const page = new URL(link)
    const pairing = new URL(page.hash.slice(1))
    page.hash = ""
    expect(page.href).toBe("https://nessamurmur.github.io/opencode-together/join/")
    expect(pairing.origin).toBe(new URL(input.origin).origin)
    expect(pairing.pathname).toBe(`/auth/connect/${input.code}`)
    expect(pairing.searchParams.get("session")).toBe(input.sessionID)
    expect(pairing.searchParams.get("check")).toMatch(/^[a-f0-9]+$/)
    expect([...pairing.searchParams.keys()]).toEqual(["session", "check"])
  }))

test("changing a code character, even to another valid character, or cutting the link short breaks the invite", () =>
  hegel.test((tc) => {
    const input = tc.draw(room)
    const generated = inviteLink(input)
    if (!generated) throw new Error("No link")
    const link = tc.draw(gs.booleans()) ? generated : generated.replace("/join/#", "/#")
    const i = tc.draw(gs.integers({ minValue: 0, maxValue: 21 }), "changed character")
    const code = input.code.slice(0, i) + (input.code[i] === "A" ? "Q" : "A") + input.code.slice(i + 1)
    expect(parseInvite(link.replace(input.code, code))).toBeUndefined()
    expect(parseInvite(link.replace(input.code, input.code.slice(0, i)))).toBeUndefined()
    expect(parseInvite(link.slice(0, -tc.draw(gs.integers({ minValue: 1, maxValue: 22 }))))).toBeUndefined()
    expect(parseInvite(`${link}&code=${code}`)).toBeUndefined()
    expect(parseInvite(link.replace("/#", "/?debug#"))).toBeUndefined()
  }))

test("a shortened pairing code cannot become an invite", () =>
  hegel.test((tc) => {
    const length = tc.draw(gs.integers({ minValue: 1, maxValue: 21 }), "length")
    const link = inviteLink({ origin: "http://127.0.0.1:4096", sessionID: "ses_a", code: "A".repeat(length) })
    expect(link === undefined).toBe(true)
  }))

test("a credential cannot hide in the server URL, session or pairing code", () =>
  hegel.test((tc) => {
    const input = tc.draw(room)
    const secret = `private-${tc.draw(gs.text({ minSize: 1, maxSize: 20, alphabet: "abc123" }))}`
    for (const part of [`/${secret}`, `?token=${secret}`, `#${secret}`, `\\${secret}`]) {
      expect(inviteLink({ ...input, origin: input.origin + part })).toBeUndefined()
      expect(inviteLink({ ...input, sessionID: input.sessionID + part })).toBeUndefined()
    }
    expect(inviteLink({ ...input, origin: input.origin.replace("//", `//user:${secret}@`) })).toBeUndefined()
    expect(inviteLink({ ...input, code: `${input.code.slice(0, 21)}B` })).toBeUndefined()
    expect(inviteLink({ ...input, code: input.code + secret })).toBeUndefined()
  }))

test("origins include the default port and reject ambiguous addresses", () => {
  expect(inviteOrigin("https://EXAMPLE.com/")).toBe("https://example.com:443")
  expect(inviteOrigin("https://[2001:0db8:0:0:0:0:0:1]:8443")).toBe("https://[2001:db8::1]:8443")
  expect(inviteOrigin("http://[::1]")).toBe("http://[::1]:80")
  for (const host of [
    "010.0.0.1",
    "0x7f.1",
    "127.1",
    "127.0.0.1:0",
    "example.com:65536",
    "example.com//",
    "a..ts.net",
    "-bad.ts.net",
  ])
    expect(inviteOrigin(`http://${host}`)).toBeUndefined()
})
