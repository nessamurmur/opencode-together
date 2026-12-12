import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { runInNewContext } from "node:vm"
import { inviteLink } from "../src/invite-link.ts"

const script = await Bun.file(new URL("../site/join/join.js", import.meta.url)).text()
const fragment = (origin) => inviteLink({ origin, sessionID: "ses_room", code: "A".repeat(22) }).split("#")[1]

function page(text, clipboard) {
  const location = { hash: `#${text}` }
  const elements = { "#server": {}, "#invite": { hidden: true }, "#warning": {}, button: {}, '[role="status"]': {} }
  runInNewContext(script, {
    location,
    crypto,
    URL,
    TextEncoder,
    navigator: { clipboard },
    document: { querySelector: (selector) => elements[selector] },
    window: { addEventListener() {} },
  })
  return { elements, location }
}

test.each(["https://pair.example.com:443", "http://100.64.0.1:4096", "http://[::1]:80"])(
  "the page copies a native pairing link for %s and opens Desktop with its digest only",
  async (origin) => {
    const copied = []
    const value = fragment(origin)
    const { elements, location } = page(value, { writeText: (text) => copied.push(text) })
    expect(elements["#invite"].hidden).toBe(false)
    expect(elements["#server"].textContent).toBe(origin)
    expect(elements["#warning"].hidden).toBe(origin.startsWith("https:"))
    expect(copied).toBeEmpty()
    expect(location.href).toBeUndefined()
    await elements.button.onclick()
    expect(copied).toEqual([value])
    expect(location.href).toBe(`opencode://together/join/${createHash("sha256").update(value).digest("hex")}`)
  },
)

test("a blocked clipboard leaves Desktop closed and explains how to paste", async () => {
  const { elements, location } = page(fragment("https://pair.example.com"))
  await elements.button.onclick()
  expect(location.href).toBeUndefined()
  expect(elements['[role="status"]'].textContent).toContain("after the first #")
})

test("missing, damaged and unrelated links cannot launch Desktop", () => {
  const value = fragment("https://pair.example.com")
  for (const text of ["", value.replace("ses_room", "ses_other"), value.slice(0, -1), "unrelated"]) {
    const { elements, location } = page(text)
    expect(elements["#invite"].hidden).toBe(true)
    expect(elements.button.onclick).toBeUndefined()
    expect(location.href).toBeUndefined()
    expect(elements['[role="status"]'].textContent).toContain("new link")
  }
})
