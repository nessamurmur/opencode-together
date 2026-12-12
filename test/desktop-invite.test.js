import { expect, test } from "bun:test"
import { desktopInvite } from "../src/desktop/panel.js"
import { parseInvite } from "../src/invite-link.ts"

const listener = "http://127.0.0.1:4096"
const server = {
  info: async () => ({ urls: [listener] }),
  pair: async () => ({ code: "A".repeat(22), expires_in: 300 }),
}

test.each([
  ["https://pair.example.com:8443/", "https://pair.example.com:8443"],
  ["http://localhost:4096", listener],
])("Desktop uses the HTTPS proxy or discovers the listener for %s", async (url, origin) => {
  const session = { id: "ses_room", server: { url, client: { server } } }
  const made = await desktopInvite(session, async () => false)
  expect(parseInvite(made.line)?.origin).toBe(origin)
  expect(made.terminal).toContain(made.line)
})

test("a shared IPv4 range alone cannot prove a tailnet connection", async () => {
  const url = "http://100.64.0.1:4096"
  const client = { server: { ...server, info: async () => ({ urls: [listener, url] }) } }
  const session = { id: "ses_room", server: { url, client } }
  expect(await desktopInvite(session, async () => false)).toBeUndefined()
  const made = await desktopInvite(session, async () => true)
  expect(parseInvite(made.line)?.origin).toBe(url)
  expect(made.terminal).toContain(made.line)
})
