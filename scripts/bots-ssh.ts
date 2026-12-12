import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { networkInterfaces, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { type LocationRef, OpenCode, type OpenCodeClient } from "@opencode/client"
import type { Bot } from "../src/bots/store.ts"
import { retryUnavailable } from "../src/client.ts"
import { Together } from "../src/rpc.ts"
import type { Host } from "../src/vm/ssh.ts"

export async function withHost<T>(run: (host: Host) => Promise<T>): Promise<T> {
  const host = Object.values(networkInterfaces())
    .flat()
    .find((ip) => ip?.internal && ip.family === "IPv4")?.address
  assert(host, "No loopback address")
  const listener = createServer().listen(0, host)
  await once(listener, "listening")
  const address = listener.address()
  listener.close()
  assert(address && typeof address !== "string")
  const port = address.port
  const dir = mkdtempSync(join(tmpdir(), "bots-ssh-"))
  try {
    const workDir = join(dir, "bots' $(false)")
    mkdirSync(workDir, { mode: 0o700 })
    const keyPath = join(dir, "client")
    const hostKey = join(dir, "host")
    const knownHostsPath = join(dir, "known_hosts")
    for (const file of [keyPath, hostKey]) {
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file])
    }
    writeFileSync(knownHostsPath, `[${host}]:${port} ${readFileSync(`${hostKey}.pub`, "utf8")}`)
    const config = join(dir, "config")
    writeFileSync(
      config,
      [
        `ListenAddress ${host}`,
        `Port ${port}`,
        `PidFile ${dir}/pid`,
        `HostKey ${hostKey}`,
        `AuthorizedKeysFile ${keyPath}.pub`,
        "StrictModes no",
        "AuthenticationMethods publickey",
        "DisableForwarding yes",
        "",
      ].join("\n"),
    )
    const server = spawn(Bun.which("sshd") ?? "/usr/sbin/sshd", ["-D", "-e", "-f", config])
    const closed = once(server, "close")
    try {
      const [message] = await Promise.race([once(server.stderr, "data"), closed])
      assert(String(message).includes("Server listening"), "Could not start sshd")
      server.stderr.resume()
      return await run({ host, port, user: userInfo().username, keyPath, knownHostsPath, workDir })
    } finally {
      server.kill()
      await closed
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withSession<T>(
  setting: string,
  check: (client: OpenCodeClient, location: LocationRef, room: string) => Promise<T>,
) {
  const home = mkdtempSync(join(tmpdir(), "together-bots-"))
  const password = crypto.randomUUID()
  const credential = btoa(`opencode:${password}`)
  try {
    const config = join(home, "config")
    const data = join(home, "data")
    const plugins = join(config, "opencode", "plugins")
    mkdirSync(plugins, { recursive: true })
    symlinkSync(resolve(import.meta.dir, ".."), join(plugins, "together"))
    const server = Bun.spawn(["opencode", "serve", "--port", "0"], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_DATA_HOME: data,
        OPENCODE_PASSWORD: password,
        OPENCODE_TOGETHER_BOT_HOST: setting,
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
      const headers = { authorization: `Basic ${credential}` }
      const client = OpenCode.make({ baseUrl, headers })
      const { location, id } = await client.session.create({ location: { directory: home } })
      return await check(client, location, id)
    } finally {
      server.kill()
      await server.exited
      assert(!existsSync(join(data, "opencode", "together", "bots")), "Found a local bot directory")
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Bot check failed"
    throw new Error(
      message.replaceAll(home, "<temp>").replaceAll(password, "<redacted>").replaceAll(credential, "<redacted>"),
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await withHost(async (host) => {
    const setting = JSON.stringify(host)
    const input = { name: "Scout", job: "Find broken links" }
    const saved = await withSession(setting, async (client, location) => {
      const rpc = client.rpc(Together)
      return (await retryUnavailable(() => rpc.createBot(input, { location }))) as Bot
    })
    assert.deepEqual(saved, { ...input, id: saved.id })
    const file = join(host.workDir, "bots", `${saved.id}.json`)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), saved)
    console.log("PASS: Scout and its job were saved on the SSH host.")
    await withSession(setting, async (client, location) => {
      const rpc = client.rpc(Together)
      const list = () => rpc.listBots({}, { location })
      assert.deepEqual(await retryUnavailable(list), { bots: [saved] })
      console.log("PASS: After restart with a fresh data directory, the server read the same bot.")
      await rpc.deleteBot({ id: saved.id }, { location })
      assert.deepEqual(await list(), { bots: [] })
      assert(!existsSync(file), "The remote bot file still exists")
    })
    console.log("PASS: Deleting Scout removed the remote file. Neither server created a local bot directory.")
  })
  await withSession("{", async (client, location, room) => {
    const rpc = client.rpc(Together)
    await retryUnavailable(() => rpc.join({ room }, { location }))
    await assert.rejects(rpc.listBots({}, { location }))
  })
  console.log("PASS: With malformed SSH settings, the room opened and the server refused to list bots.")
}
