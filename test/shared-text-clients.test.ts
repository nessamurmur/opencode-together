import { expect, test } from "bun:test"
import { text, withDraft } from "./shared-text-fixture.ts"

test("two clients see a prefix and a replacement through updateText", () =>
  withDraft(async (joinRoom) => {
    const gui = await joinRoom()
    const tui = await joinRoom()
    expect(await gui.edit(text)).toBe(text)
    expect(await tui.edit("")).toBe(text)
    expect(await gui.edit(`✨ ${text}`)).toBe(`✨ ${text}`)
    const merged = await tui.edit("Hello, room 🌍")
    expect(merged).toBe("✨ Hello, room 🌍")
    expect(await gui.edit(`✨ ${text}`)).toBe(merged)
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
