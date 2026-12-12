import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { localBotStore } from "../src/bots/store.ts"

const dirs: string[] = []
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "together-bots-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

test("two sessions can save bots with the same name and delete only the selected bot", async () => {
  const dir = await directory()
  const first = localBotStore(dir)
  const second = localBotStore(dir)
  expect(await first.list()).toEqual([])
  const [a, b] = await Promise.all([
    first.create({ name: "Scout", job: "Read changes" }),
    second.create({ name: "Scout", job: "Read docs" }),
  ])
  expect(a.id).not.toBe(b.id)
  expect(await localBotStore(dir).list()).toEqual(expect.arrayContaining([a, b]))
  await second.delete(a.id)
  expect(await first.list()).toEqual([b])
})

test("bad data never hides valid bots or supplies a path to delete", async () => {
  const dir = await directory()
  const store = localBotStore(dir)
  await expect(store.create({ name: "Scout", job: " " })).rejects.toThrow()
  await expect(store.create({ name: "\u001b", job: "Read docs" })).rejects.toThrow()
  const bot = await store.create({ name: "Scout", job: "Read docs" })
  await expect(store.delete(`./${bot.id}`)).rejects.toThrow()
  await writeFile(join(dir, `${randomUUID()}.json`), JSON.stringify(bot))
  await writeFile(join(dir, `${randomUUID()}.json`), "{")
  expect(await store.list()).toEqual([bot])
})
