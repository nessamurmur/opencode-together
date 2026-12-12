import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { type LocationRef, OpenCode, type OpenCodeClient } from "@opencode/client"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"

const home = mkdtempSync(join(tmpdir(), "together-bots-"))
const config = join(home, "config")
const data = join(home, "data")
const password = crypto.randomUUID()

async function withSession<T>(project: string, check: (client: OpenCodeClient, location: LocationRef) => Promise<T>) {
  const cwd = join(home, project)
  mkdirSync(cwd)
  const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` }
  const server = Bun.spawn(["opencode", "serve", "--port", "0"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      OPENCODE_PASSWORD: password,
    },
    stdout: "pipe",
    stderr: "ignore",
  })
  try {
    let output = ""
    const reader = server.stdout.pipeThrough(new TextDecoderStream()).getReader()
    const timeout = setTimeout(() => server.kill(), 15_000)
    try {
      while (!output.includes("\n")) {
        const { done, value } = await reader.read()
        if (done) throw new Error("Server did not start")
        output += value
      }
    } finally {
      clearTimeout(timeout)
    }
    const baseUrl = output.match(/listening on (http:\/\/\S+)/)?.[1]
    assert(baseUrl, "Missing server URL")
    const client = OpenCode.make({ baseUrl, headers })
    const { location } = await client.session.create({ location: { directory: cwd } })
    return await check(client, location)
  } finally {
    server.kill()
    await server.exited
  }
}

try {
  const plugins = join(config, "opencode", "plugins")
  mkdirSync(plugins, { recursive: true })
  symlinkSync(resolve(import.meta.dir, ".."), join(plugins, "together"))
  const input = { name: "Scout", job: "Find broken links" }
  const saved = await withSession("first", async (client, location) => {
    const rpc = client.rpc(Together)
    const bot = (await retryUnavailable(() => rpc.createBot(input, { location }))) as Bot
    assert.deepEqual(bot, { ...input, id: bot.id })
    const file = join(data, "opencode", "together", "bots", `${bot.id}.json`)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), bot)
    console.log("PASS: First session saved Scout and its job in the server data directory.")
    return bot
  })
  await withSession("second", async (client, location) => {
    const rpc = client.rpc(Together)
    const list = () => rpc.listBots({}, { location })
    assert.deepEqual(await retryUnavailable(list), { bots: [saved] })
    console.log("PASS: After restart, a second session in another project read the same bot.")
    await rpc.deleteBot({ id: saved.id }, { location })
    assert.deepEqual(await list(), { bots: [] })
    console.log("PASS: Deleting Scout left the list empty.")
  })
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.replaceAll(home, "<temp>").replaceAll(password, "<redacted>")
      : "Bot check failed",
  )
  process.exitCode = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
