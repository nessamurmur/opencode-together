import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export type Bot = { readonly id: string; readonly name: string; readonly job: string }

export interface BotStore {
  list(): Promise<Bot[]>
  create(input: { name: string; job: string }): Promise<Bot>
  delete(id: string): Promise<void>
}

const validID = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)

const validText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value)

export function parseBot(text: string): Bot | undefined {
  let record: unknown
  try {
    record = JSON.parse(text)
  } catch {
    return
  }
  if (!record || typeof record !== "object" || Object.keys(record).length !== 3) return
  const { id, name, job } = record as Partial<Bot>
  if (validID(id) && validText(name) && validText(job)) return { id, name, job }
}

const data = () => process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")

export function localBotStore(dir = join(data(), "opencode", "together", "bots")): BotStore {
  const ensureDir = () => mkdir(dir, { recursive: true, mode: 0o700 })
  return {
    async list() {
      await ensureDir()
      const bots: Bot[] = []
      for (const file of await readdir(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".json")) continue
        const text = await readFile(join(dir, file.name), "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error
        })
        const bot = text && parseBot(text)
        if (bot && file.name === `${bot.id}.json`) bots.push(bot)
      }
      return bots
    },
    async create({ name, job }) {
      if (!validText(name) || !validText(job)) throw new Error("Enter a bot name and one job.")
      const bot = { id: randomUUID(), name, job }
      await ensureDir()
      const path = join(dir, `${bot.id}.json`)
      const temp = `${path}.tmp`
      try {
        await writeFile(temp, JSON.stringify(bot), { flag: "wx", mode: 0o600 })
        await rename(temp, path)
      } finally {
        await rm(temp, { force: true })
      }
      return bot
    },
    async delete(id) {
      if (!validID(id)) throw new Error("Invalid bot ID.")
      await rm(join(dir, `${id}.json`), { force: true })
    },
  }
}
