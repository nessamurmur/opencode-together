import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

export const memoryLimit = 4096
const noteName = /^[a-zA-Z0-9_-]{1,64}$/

export function parseEntries(text: string) {
  return text
    .split(/[\r\n]/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error
}

async function ensureDirectory(path: string) {
  await mkdir(path, { mode: 0o700, recursive: true })
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected a memory directory.")
}

async function readText(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(missing)
  if (!file) return ""
  try {
    return await file.readFile("utf8")
  } finally {
    await file.close()
  }
}

export function memory(dir: string) {
  const notes = join(dir, "notes")
  async function prepare(folder: string) {
    await ensureDirectory(dirname(dir))
    await ensureDirectory(dir)
    if (folder === notes) await ensureDirectory(notes)
  }

  async function path(note?: string) {
    if (note === undefined) {
      await prepare(dir)
      return join(dir, "MEMORY.md")
    }
    if (typeof note !== "string" || !noteName.test(note))
      throw new Error("Use 1 to 64 letters, digits, underscores or hyphens.")
    await prepare(notes)
    return join(notes, `${note}.md`)
  }

  async function read(note?: string) {
    return readText(await path(note))
  }

  return {
    read,
    async snapshot() {
      const text = await read()
      return Buffer.byteLength(text) <= memoryLimit ? text : ""
    },
    async write(text: string, note?: string) {
      if (note === undefined && Buffer.byteLength(text) > memoryLimit)
        throw new Error(`MEMORY.md exceeds ${memoryLimit} UTF-8 bytes. Consolidate entries or move details to notes.`)
      const target = await path(note)
      const temp = `${target}.${randomUUID()}`
      try {
        await writeFile(temp, text, { flag: "wx", mode: 0o600 })
        await rename(temp, target)
      } finally {
        await rm(temp, { force: true })
      }
    },
    async search(keyword: string) {
      const query = keyword.trim().toLowerCase()
      if (!query) throw new Error("Enter a keyword.")
      await prepare(notes)
      const matches: string[] = []
      for (const file of await readdir(notes, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".md")) continue
        const name = file.name.slice(0, -3)
        if (!noteName.test(name)) continue
        for (const entry of parseEntries(await readText(join(notes, file.name)))) {
          if (entry.toLowerCase().includes(query)) matches.push(`${name}: ${entry}`)
        }
      }
      return matches.join("\n")
    },
  }
}
