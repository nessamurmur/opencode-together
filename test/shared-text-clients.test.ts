import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { text, update, withDraft } from "./shared-text-fixture.ts"

function desktop(state: string, prefix = ""): { text: string; update: string } {
  const script = join(import.meta.dir, "shared-text-desktop.cjs")
  return JSON.parse(execFileSync("node", [script, state, prefix], { encoding: "utf8" }))
}

test("Desktop CommonJS and a plain-text client see both edits through updateText", () =>
  withDraft(async (joinRoom) => {
    const gui = await joinRoom()
    const tui = await joinRoom()
    const base = (await gui.send({ update })) as { update: string }
    expect(await tui.edit("")).toBe(text)
    const change = desktop(base.update, "✨ ")
    expect(change.text).toBe(`✨ ${text}`)
    await gui.send({ update: change.update })
    const merged = await tui.edit("Hello, room 🌍")
    expect(merged).toBe("✨ Hello, room 🌍")
    const reply = (await gui.send({ update: change.update })) as { update: string }
    expect(desktop(reply.update).text).toBe(merged)
  }))

test("deleting a range preserves another client's insertion inside it", () =>
  withDraft(async (joinRoom) => {
    const ada = await joinRoom()
    const bo = await joinRoom()
    await ada.edit("abcd")
    expect(await bo.edit("")).toBe("abcd")
    await ada.edit("ab!cd")
    expect(await bo.edit("ad")).toBe("a!d")
    expect(await ada.edit("ab!cd")).toBe("a!d")
  }))

test("two clients inserting at the same offset see the same order", () =>
  withDraft(async (joinRoom) => {
    const ada = await joinRoom()
    const bo = await joinRoom()
    await ada.edit("👋")
    const merged = await bo.edit("🌍")
    expect(["👋🌍", "🌍👋"]).toContain(merged)
    expect(await ada.edit("👋")).toBe(merged)
  }))
