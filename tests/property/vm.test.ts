import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botSpec, localBackend } from "../../src/vm/index.ts"
import { collect, fakeBackend } from "../../test/vm/contract.ts"

const fake = fakeBackend()
for (const backend of [fake, localBackend()]) {
  const probe = await backend.probe({ timeoutMs: 5000 })
  if (!probe.ok) {
    test.skip(`${backend.kind} exec: ${probe.reason}`, () => {})
    continue
  }
  test(`${backend.kind} returns the exit code and exact output of each command`, async () => {
    const vm = await backend.create(botSpec(), { timeoutMs: 30000 })
    try {
      await hegel.testAsync(async (tc) => {
        const stdin = tc.draw(gs.text({ codec: "utf-8", maxSize: 256 }), "stdin")
        const command = tc.draw(gs.sampledFrom(["cat", "false"]), "command")
        const result = await collect(backend.exec(vm, [command], { stdin, timeoutMs: 5000 }))
        expect(result).toEqual(
          command === "cat" ? { code: 0, stdout: stdin, stderr: "" } : { code: 1, stdout: "", stderr: "" },
        )
        expect(await backend.status(vm, { timeoutMs: 5000 })).toBe("ready")
      })
    } finally {
      await backend.destroy(vm, { timeoutMs: 5000 })
    }
  }, 60000)
}

async function header(name: string, kind = "0", link = "") {
  const data = Buffer.from(await new Bun.Archive({ [name]: "" }).bytes()).subarray(0, 512)
  data.write(kind, 156)
  data.write(link, 157)
  data.fill(32, 148, 156)
  const sum = data.reduce((n, b) => n + b, 0)
  data.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148)
  return data
}

const opts = { timeoutMs: 5000 }

test("project tar rejects absolute paths, parent components and links without replacing the project", async () => {
  const vm = await fake.create(botSpec(), opts)
  try {
    const plain = await new Bun.Archive({ kept: "original" }).bytes()
    await fake.put(vm, plain, opts)
    await hegel.testAsync(async (tc) => {
      const parts = tc.draw(gs.arrays(gs.sampledFrom(["a", "b", "ok..", "é"]), { maxSize: 5 }), "folders")
      const form = tc.draw(gs.sampledFrom(["parent", "absolute", "symlink", "hardlink"]), "form")
      const path = [...parts, "x"].join("/")
      const name = form === "parent" ? [...parts, "..", "x"].join("/") : form === "absolute" ? `/${path}` : path
      const type = form === "symlink" ? "2" : form === "hardlink" ? "1" : "0"
      const target = type === "0" ? "" : tc.draw(gs.sampledFrom(["/x", "../x", "a/../../x"]), "target")
      tc.note(name)
      const tar = Buffer.concat([await header("first"), await header(name, type, target), Buffer.alloc(1024)])
      await expect(fake.put(vm, tar, opts)).rejects.toThrow("Invalid project archive")
      expect(await fake.status(vm, opts)).toBe("ready")
    })
    const files = await new Bun.Archive(await fake.get(vm, opts)).files()
    expect([...files.keys()]).toEqual(["kept"])
    expect(await files.get("kept")?.text()).toBe("original")
  } finally {
    await fake.destroy(vm, opts)
  }
}, 30000)

test("project tar accepts up to 1024 entries and 8 MiB", async () => {
  const vm = await fake.create(botSpec(), opts)
  try {
    const dir = await header("a/", "5")
    await hegel.testAsync(async (tc) => {
      const count = tc.draw(gs.integers({ minValue: 1020, maxValue: 1028 }), "entries")
      const tar = Buffer.concat([...Array(count).fill(dir), Buffer.alloc(1024)])
      const put = fake.put(vm, tar, opts)
      if (count > 1024) await expect(put).rejects.toThrow("Invalid project archive")
      else await put
    })
    await hegel.testAsync(
      async (tc) => {
        const blocks = tc.draw(gs.sampledFrom([16383, 16384, 16385]), "blocks")
        const tar = Buffer.alloc(blocks * 512)
        dir.copy(tar)
        const put = fake.put(vm, tar, opts)
        if (tar.length > 8 * 1024 * 1024) await expect(put).rejects.toThrow("Invalid project archive")
        else await put
      },
      { testCases: 6 },
    )
  } finally {
    await fake.destroy(vm, opts)
  }
}, 30000)
