import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { memory } from "../src/bots/memory.ts"

let root: string
let dir: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bot-memory-"))
  dir = join(root, "scout", "memory")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("a rejected write keeps the last 4096 UTF-8 bytes intact until the bot consolidates", async () => {
  const store = memory(dir)
  expect(await store.snapshot()).toBe("")
  const full = "🦊".repeat(1024)
  await store.write(full)
  await expect(store.write(`${full}\n`)).rejects.toThrow(/Consolidate/)
  expect(await memory(dir).snapshot()).toBe(full)
  expect(await readFile(join(dir, "MEMORY.md"), "utf8")).toBe(full)
  await store.write("fox")
  expect(await memory(dir).read()).toBe("fox")
})

test("a manual overflow stays readable for consolidation but never enters the snapshot", async () => {
  const store = memory(dir)
  await store.write("one")
  const over = "x".repeat(4097)
  await writeFile(join(dir, "MEMORY.md"), over)
  expect(await store.snapshot()).toBe("")
  expect(await store.read()).toBe(over)
})

test("notes stay on disk, outside the snapshot and private to one bot", async () => {
  const store = memory(dir)
  const trip = `- Bus at 9\r\n\n${"x".repeat(4096)}\n- Train at 10`
  await store.write("Train schedule")
  await store.write(trip, "trip")
  await store.write("No trains", "weekend")
  expect(await readFile(join(dir, "notes", "trip.md"), "utf8")).toBe(trip)
  expect(await memory(dir).read("trip")).toBe(trip)
  expect(await store.snapshot()).toBe("Train schedule")
  expect((await store.search("TRAIN")).split("\n").sort()).toEqual(["trip: - Train at 10", "weekend: No trains"])
  const other = memory(join(root, "other", "memory"))
  expect(await other.read("trip")).toBe("")
  expect(await other.search("train")).toBe("")
  await expect(store.search(" ")).rejects.toThrow()
})

test("note names cannot select other files, even through symlinks", async () => {
  const store = memory(dir)
  for (const note of ["", "..", "../MEMORY", "a/b", "a\\b", "x".repeat(65)]) {
    await expect(store.write("bad", note)).rejects.toThrow()
    await expect(store.read(note)).rejects.toThrow()
  }
  await store.write("private")
  const notes = join(dir, "notes")
  await symlink(dir, notes)
  await expect(store.search("private")).rejects.toThrow()
  await expect(store.write("bad", "MEMORY")).rejects.toThrow()
  await rm(notes)
  await store.write("ok", "real")
  await symlink(join(dir, "MEMORY.md"), join(notes, "link.md"))
  await expect(store.read("link")).rejects.toThrow()
  expect(await store.search("private")).toBe("")
  expect(await store.read()).toBe("private")
})

if (Bun.which("opencode")) {
  test("a bot sees live files and a frozen prompt until the server restarts", async () => {
    await import("../scripts/bot-memory.ts")
  }, 30000)
}
