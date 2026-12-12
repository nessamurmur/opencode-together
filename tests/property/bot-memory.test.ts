import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { memory, parseEntries } from "../../src/bots/memory.ts"

const root = await mkdtemp(join(tmpdir(), "memory-property-"))
afterAll(() => rm(root, { recursive: true, force: true }))
const store = memory(join(root, "memory"))
const word = gs.text({ minSize: 1, maxSize: 24, categories: ["Ll", "Lu", "Lo", "Nd", "Po", "So"] })

test("MEMORY.md accepts exactly the text that fits in 4096 UTF-8 bytes", () =>
  new hegel.Hegel(async (tc) => {
    const padding = tc.draw(gs.integers({ minValue: 4092, maxValue: 4097 }), "padding")
    const suffix = tc.draw(gs.sampledFrom(["a", "é", "🦊", "\r\n"]), "suffix")
    const text = "a".repeat(padding) + suffix
    if (new TextEncoder().encode(text).length <= 4096) {
      await store.write(text)
      expect(await store.snapshot()).toBe(text)
    } else {
      const before = await store.read()
      await expect(store.write(text)).rejects.toThrow(/Consolidate/)
      expect(await store.read()).toBe(before)
    }
  }).run())

test("each nonblank Markdown line preserves its words and position", () =>
  hegel.test((tc) => {
    const lines = tc.draw(gs.arrays(gs.oneOf(word, gs.sampledFrom(["", "  ", "- two words", "# Heading"]))), "lines")
    const newline = tc.draw(gs.sampledFrom(["\n", "\r\n", "\r"]), "newline")
    const text = lines.map((line) => ` \t${line} `).join(newline)
    expect(parseEntries(text)).toEqual(lines.filter((line) => line.trim()))
  }))

test("search finds only lines containing the literal keyword, regardless of case", () =>
  new hegel.Hegel(async (tc) => {
    const keyword = tc.draw(gs.sampledFrom(["train", "café", ".*", "[", "🦊"]), "keyword")
    const include = tc.draw(gs.arrays(gs.booleans(), { maxSize: 15 }), "include")
    const lines = include.map((hit, i) => (hit ? `- ${i} ${keyword.toUpperCase()}` : `- ${i}`))
    await store.write(lines.join("\n\n"), "travel")
    const hits = lines.filter((_, i) => include[i]).map((line) => `travel: ${line}`)
    expect(await store.search(keyword)).toBe(hits.join("\n"))
  }).run())

const named = memory(join(root, "named"))
test("a note name selects one Markdown file or the store rejects it", () =>
  new hegel.Hegel(async (tc) => {
    const note = tc.draw(
      gs.oneOf(word, gs.sampledFrom(["a-B_9", "../trip", "trip.md", "", "x".repeat(64), "x".repeat(65)])),
      "note",
    )
    if (note.length >= 1 && note.length <= 64 && !/[^a-z0-9_-]/i.test(note)) {
      await named.write(note, note)
      expect(await named.read(note)).toBe(note)
    } else {
      await expect(named.write("bad", note)).rejects.toThrow()
    }
  }).run())
