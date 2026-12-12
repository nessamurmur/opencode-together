import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { withHost } from "../scripts/bots-ssh.ts"
import { sshBotStore } from "../src/bots/ssh-store.ts"

test("two sessions can save bots with the same name and delete only the selected bot", () =>
  withHost(async (host) => {
    const first = sshBotStore(host)
    const second = sshBotStore(host)
    expect(await first.list()).toEqual([])
    const [a, b] = await Promise.all([
      first.create({ name: "Scout", job: "Read changes" }),
      second.create({ name: "Scout", job: "Read docs" }),
    ])
    expect(a.id).not.toBe(b.id)
    expect(await sshBotStore(host).list()).toEqual(expect.arrayContaining([a, b]))
    await second.delete(a.id)
    expect(await first.list()).toEqual([b])
  }))

test("bad data never hides valid bots or supplies a path to delete", () =>
  withHost(async (host) => {
    const dir = join(host.workDir, "bots")
    const store = sshBotStore(host)
    await expect(store.create({ name: "Scout", job: " " })).rejects.toThrow()
    await expect(store.create({ name: "\u001b", job: "Read docs" })).rejects.toThrow()
    const bot = await store.create({ name: "Scout", job: "Read docs" })
    await expect(store.delete(`./${bot.id}`)).rejects.toThrow()
    await writeFile(join(dir, `${randomUUID()}.json`), JSON.stringify(bot))
    await writeFile(join(dir, `${randomUUID()}.json`), "{")
    expect(await store.list()).toEqual([bot])
  }))

test("remote definitions are private and listing ignores links", () =>
  withHost(async (host) => {
    const dir = join(host.workDir, "bots")
    const store = sshBotStore(host)
    const bot = await store.create({ name: "Scout", job: "Read docs" })
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(join(dir, `${bot.id}.json`))).mode & 0o777).toBe(0o600)
    const id = randomUUID()
    const other = join(host.workDir, "other")
    await writeFile(other, JSON.stringify({ ...bot, id }))
    await symlink(other, join(dir, `${id}.json`))
    expect(await store.list()).toEqual([bot])
    await store.delete(bot.id)
    await store.delete(bot.id)
    expect(await store.list()).toEqual([])
  }))

test("an untrusted host cannot list, create or delete bots", () =>
  withHost(async (host) => {
    const store = sshBotStore(host)
    const input = { name: "Scout", job: "Read docs" }
    const bot = await store.create(input)
    const knownHostsPath = `${host.knownHostsPath}.unknown`
    await writeFile(knownHostsPath, "")
    const unknown = sshBotStore({ ...host, knownHostsPath })
    await expect(unknown.list()).rejects.toThrow("host key mismatch")
    await expect(unknown.create(input)).rejects.toThrow("host key mismatch")
    await expect(unknown.delete(bot.id)).rejects.toThrow("host key mismatch")
    expect(await readFile(knownHostsPath, "utf8")).toBe("")
    expect(await store.list()).toEqual([bot])
  }))

test("a shared directory cannot supply or receive definitions", () =>
  withHost(async (host) => {
    const store = sshBotStore(host)
    await chmod(host.workDir, 0o777)
    await expect(store.list()).rejects.toThrow()
    await chmod(host.workDir, 0o700)
    const dir = join(host.workDir, "bots")
    await mkdir(dir)
    await chmod(dir, 0o775)
    await expect(store.create({ name: "Scout", job: "Read docs" })).rejects.toThrow()
  }))

test("SSH startup text is ignored but missing responses fail", () =>
  withHost(async (host) => {
    const store = sshBotStore(host)
    const keys = `${host.keyPath}.pub`
    const key = await readFile(keys, "utf8")
    await writeFile(keys, `command="echo Welcome; exec sh -c \\"$SSH_ORIGINAL_COMMAND\\"" ${key}`)
    expect(await store.list()).toEqual([])
    await writeFile(keys, `command="printf 'Welcome\\0'; exec sh -c \\"$SSH_ORIGINAL_COMMAND\\"" ${key}`)
    const bot = await store.create({ name: "Scout", job: "Read docs" })
    expect(bot.name).toBe("Scout")
    expect(await store.list()).toEqual([bot])
    await writeFile(keys, `command="echo Welcome" ${key}`)
    await expect(store.list()).rejects.toThrow("Incomplete SSH bot response")
    await expect(store.delete(bot.id)).rejects.toThrow("Incomplete SSH bot response")
  }))
