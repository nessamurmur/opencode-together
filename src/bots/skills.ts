import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

export const skillLimit = 8192
const tooLarge = `SKILL.md exceeds ${skillLimit} UTF-8 bytes.`
export type Skill = { name: string; description: string; body: string }

function checkName(name: string) {
  if (typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
    throw new Error("Use 1 to 64 lowercase letters or digits with single hyphens between words.")
}

function parseHeader(text: string): unknown {
  let header: unknown
  try {
    header = Bun.YAML.parse(text)
  } catch {
    throw new Error("Invalid YAML in SKILL.md front matter.")
  }
  // Bun keeps the last duplicate key. In a flat block mapping each field must add one key.
  const fields = text.split(/[\r\n]/).filter((line) => line && !/^[ #]/.test(line))
  // Dots are part of a flat key, so `meta.version: 2` is one field.
  if (
    fields.some((line) => !/^(["']?)[\w-]+(?:\.[\w-]+)*\1 *:/.test(line)) ||
    fields.length !== Object.keys(header ?? {}).length ||
    Object.values(header ?? {}).some((value) => value !== null && typeof value === "object")
  )
    throw new Error("Use unique YAML keys on separate unindented lines with scalar values in SKILL.md.")
  // YAML forbids control characters other than tab and the line breaks LF, CR and U+0085, but the parser
  // accepts all of them.
  if (Object.values(header ?? {}).some((value) => typeof value === "string" && /(?![\t\n\r\u0085])\p{Cc}/u.test(value)))
    throw new Error("Remove control characters from the SKILL.md front matter.")
  return header
}

export function parseSkill(name: string, text: string): Skill {
  checkName(name)
  if (typeof text !== "string" || !text.isWellFormed()) throw new Error("Provide SKILL.md as UTF-8 text.")
  if (Buffer.byteLength(text) > skillLimit) throw new Error(tooLarge)
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) throw new Error("Start SKILL.md with YAML front matter between two --- lines.")
  const header = parseHeader(match[1])
  const { name: declared, description } = (header ?? {}) as Partial<Skill>
  if (declared !== name) throw new Error(`The SKILL.md name must match the folder "${name}".`)
  if (typeof description !== "string" || !description.trim()) throw new Error("Add a description to SKILL.md.")
  const body = text.slice(match[0].length)
  if (!body.trim()) throw new Error("Add instructions below the SKILL.md front matter.")
  return { name, description: description.trim(), body }
}

async function directory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected a skill directory.")
}

async function readSkill(path: string) {
  await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const info = await file.stat()
  if (!info.isFile()) throw new Error("Expected a regular SKILL.md file.")
  if (info.size > skillLimit) throw new Error(tooLarge)
  return new TextDecoder("utf-8", { fatal: true }).decode(await file.readFile())
}

export function skills(dir: string) {
  async function prepare() {
    await directory(dirname(dir))
    await directory(dir)
  }

  return {
    async write(name: string, text: string) {
      parseSkill(name, text)
      const folder = join(dir, name)
      const temp = join(folder, randomUUID())
      try {
        await prepare()
        await directory(folder)
        try {
          await writeFile(temp, text, { flag: "wx", mode: 0o600 })
          await rename(temp, join(folder, "SKILL.md"))
        } finally {
          await rm(temp, { force: true })
        }
      } catch {
        throw new Error(`Cannot save ${name}/SKILL.md. Check the skill directory and permissions.`)
      }
    },
    async list() {
      const skills: Skill[] = []
      const errors: string[] = []
      try {
        await prepare()
        for (const name of (await readdir(dir)).sort()) {
          try {
            checkName(name)
            const folder = join(dir, name)
            if (!(await lstat(folder)).isDirectory()) throw new Error("Expected a skill directory.")
            const text = await readSkill(join(folder, "SKILL.md"))
            skills.push(parseSkill(name, text))
          } catch (error) {
            const detail = error instanceof Error && !("code" in error) ? error.message : "Cannot read SKILL.md."
            errors.push(`${name}: ${detail}`)
          }
        }
      } catch {
        errors.push("Cannot read the skills directory.")
      }
      return { skills, errors }
    },
  }
}
