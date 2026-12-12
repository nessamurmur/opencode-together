import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseSkill, skills } from "../src/bots/skills.ts"

const header = "---\nname: first-train\ndescription: Timetable\n---\n"
const text = `${header}Leave at nine.`
let root: string
let dir: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "skills-"))
  dir = join(root, "scout", "skills")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("an invalid revision leaves the last valid SKILL.md intact", async () => {
  const store = skills(dir)
  await store.write("first-train", text)
  const full = header + "x".repeat(8192 - header.length)
  await store.write("first-train", full)
  await expect(store.write("first-train", `${full.slice(0, -1)}🦊`)).rejects.toThrow("8192 UTF-8 bytes")
  await expect(store.write("first-train", header)).rejects.toThrow("instructions")
  expect(await readFile(join(dir, "first-train", "SKILL.md"), "utf8")).toBe(full)
  expect(await skills(dir).list()).toEqual({ skills: [parseSkill("first-train", full)], errors: [] })
})

test("duplicate YAML keys cannot replace a saved skill", async () => {
  const store = skills(dir)
  await store.write("first-train", text)
  for (const fields of [
    "name: wrong\nname: first-train\ndescription: Timetable",
    'name: first-train\ndescription: Old\n"description": Timetable',
    "{name: wrong, name: first-train, description: Timetable}",
  ]) {
    await expect(store.write("first-train", `---\n${fields}\n---\nLeave at ten.`)).rejects.toThrow("YAML")
    expect(await readFile(join(dir, "first-train", "SKILL.md"), "utf8")).toBe(text)
  }
})

test("the loader reports bad files and still reads valid skills in name order", async () => {
  const store = skills(dir)
  for (const name of ["last", "first", "broken", "large"]) await store.write(name, text.replace("first-train", name))
  await writeFile(join(dir, "broken", "SKILL.md"), "no front matter")
  await writeFile(join(dir, "large", "SKILL.md"), "x".repeat(8193))
  const result = await store.list()
  expect(result.skills.map((s) => s.name)).toEqual(["first", "last"])
  expect(result.errors[0]).toMatch(/broken: .*front matter/)
  expect(result.errors[1]).toMatch(/large: .*8192/)
})

test("a skill cannot read or overwrite a different bot's file through a symlink", async () => {
  const other = join(root, "finch", "skills")
  await skills(other).write("first-train", text)
  const store = skills(dir)
  expect(await store.list()).toEqual({ skills: [], errors: [] })
  for (const path of ["first-train", "first-train/SKILL.md", "", ".."]) {
    const link = join(dir, path)
    await rm(link, { recursive: true, force: true })
    await symlink(join(other, path), link)
    expect((await store.list()).skills).toEqual([])
    if (path.endsWith("SKILL.md")) await store.write("first-train", `${text} Revised.`)
    else {
      await expect(store.write("first-train", `${text} Revised.`)).rejects.toThrow("Cannot save")
      await rm(link)
      await store.write("first-train", text)
    }
    expect(await readFile(join(other, "first-train", "SKILL.md"), "utf8")).toBe(text)
  }
})

test("bad names and malformed front matter give actionable errors", () => {
  for (const name of ["", "../escape", "a/b", "a\\b", "x".repeat(65), "abc-", "a--b", "ABC"])
    expect(() => parseSkill(name, text)).toThrow("lowercase")
  for (const [fields, reason] of [
    ["name: [", "Invalid YAML"],
    ["name: first-train\ndescription: false", "description"],
    ["name: first-train\ndescription: '  '", "description"],
  ])
    expect(() => parseSkill("first-train", `---\n${fields}\n---\nLeave at nine.`)).toThrow(reason)
  expect(parseSkill("abc", "---\nname: abc\ndescription: >\n  train\n  times\n---\nRead.").description).toBe(
    "train times",
  )
})
