import { expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { botHands, type HandCall } from "../src/bots/hands-vm.ts"
import { botSpec, localBackend } from "../src/vm/index.ts"
import { fakeBackend } from "./vm/contract.ts"

const guest = fakeBackend()
const opts = { timeoutMs: 30_000 }

for (const backend of [guest, localBackend()]) {
  const probe = await backend.probe(opts)
  if (!probe.ok) {
    if (process.env.REQUIRE_KVM === "1") throw new Error(probe.reason)
    test.skip(`${backend.kind} bot tools: ${probe.reason}`, () => {})
    continue
  }

  test(`${backend.kind} bot edits a project snapshot, runs its tests and leaves the host untouched`, async () => {
    const root = await mkdtemp(join(tmpdir(), "hands-"))
    const directory = join(root, "project")
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = root
    const id = crypto.randomUUID()
    const hands = botHands(backend)
    const run = (call: HandCall) => hands(id, directory, call)
    const shell = (command: string) => run({ name: "vm_bash", command })
    const read = (path: string) => run({ name: "vm_read", path })
    const write = (path: string, content: string) => run({ name: "vm_write", path, content })
    const patch = (path: string, oldText: string, newText: string) => run({ name: "vm_patch", path, oldText, newText })
    try {
      await mkdir(join(directory, "src"), { recursive: true })
      const source = join(directory, "src", "word")
      await writeFile(source, "before\n")
      await writeFile(
        join(directory, "test.sh"),
        'read -r word < src/word && read -r expected < result && [ "$word" = "$expected" ] && echo "PASS: $word"\n',
      )
      for (const name of [".git", ".env", ".env.local", "node_modules"]) await writeFile(join(directory, name), "omit")
      await writeFile(join(root, "outside"), "omit")
      await symlink(join(root, "outside"), join(directory, "link"))
      await link(join(root, "outside"), join(directory, "hardlink"))

      const [before, listing] = await Promise.all([read("src/word"), read(".")])
      expect(before).toBe("before\n")
      expect(listing.trim().split("\n").sort()).toEqual(["src", "test.sh"])
      await write("result", "after\n")
      expect(await shell("sh test.sh")).toBe("Exit code 1\n")
      await patch("src/word", "before", "after")
      const output = await shell("sh test.sh")
      expect(output).toBe("Exit code 0\nPASS: after\n")
      console.log(backend.kind, "sh test.sh", output.trim())
      expect(await readFile(source, "utf8")).toBe("before\n")
      expect(await readdir(directory)).not.toContain("result")
      console.log(backend.kind, "Host still reads before. No result file on host.")

      const path = "new/a '$(echo bad)'"
      await write(path, "aaa\nsecond line")
      await expect(patch(path, "aa", "x")).rejects.toThrow("exactly one")
      await expect(patch(path, "missing", "x")).rejects.toThrow("exactly one")
      await patch(path, "aaa\nsecond", "$&")
      expect(await read(path)).toBe("$& line")
      expect(await shell("echo issue >&2; exit 7")).toBe("Exit code 7\nissue\n")

      expect(await shell("ln -s src alias && ln -s src/word file")).toStartWith("Exit code 0")
      for (const path of ["alias/word", "file"]) {
        await expect(read(path)).rejects.toThrow()
        await expect(write(path, "changed")).rejects.toThrow()
        await expect(patch(path, "after", "changed")).rejects.toThrow()
      }
      expect(await read("src/word")).toBe("after\n")
      expect(await shell("ln src/word second")).toBe("Exit code 0\n")
      await expect(write("second", "changed")).rejects.toThrow()
      if (backend.kind === "firecracker") expect(await shell('echo note > "$HOME/saved"')).toBe("Exit code 0\n")
      await backend.destroy(await backend.create(botSpec(id), opts), opts)
      expect(await read("src/word")).toBe("before\n")
      if (backend.kind === "firecracker") expect(await shell('cat "$HOME/saved"')).toBe("Exit code 0\nnote\n")
    } finally {
      await backend.destroy(await backend.create(botSpec(id), opts), opts)
      if (previous === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previous
      await rm(root, { recursive: true, force: true })
    }
  }, 90000)
}

test("each bot has its own checkout even when two chats open the same project", async () => {
  const hands = botHands(guest)
  const root = await mkdtemp(join(tmpdir(), "two-"))
  try {
    await writeFile(join(root, "word"), "before")
    await hands("one", root, { name: "vm_write", path: "word", content: "after" })
    expect(await hands("two", root, { name: "vm_read", path: "word" })).toBe("before")
    expect(await hands("one", root, { name: "vm_read", path: "word" })).toBe("after")
  } finally {
    for (const id of ["one", "two"]) await guest.destroy(await guest.create(botSpec(id), opts), opts)
    await rm(root, { recursive: true, force: true })
  }
})
