import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import "@opentui/solid/preload"
import { text, update } from "./shared-text-fixture.ts"

test("the TUI plugin and Yjs load together and decode the room text", async () => {
  const { prepareStackTrace, stackTraceLimit } = Error
  try {
    await import("../src/tui/plugin.tsx")
    const Y = await import("../vendor/yjs/yjs.cjs")
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Buffer.from(update, "base64"))
    expect(doc.getText("text").toString()).toBe(text)
    doc.destroy()
  } finally {
    Object.assign(Error, { prepareStackTrace, stackTraceLimit })
  }
})

test("Desktop can require the bundle as CommonJS and decode the room text", () => {
  const script = join(import.meta.dir, "shared-text-desktop.cjs")
  expect(execFileSync("node", [script, update], { encoding: "utf8" })).toBe(text)
})
