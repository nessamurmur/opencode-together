import { expect, test } from "bun:test"
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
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

  function projectTest(
    name: string,
    check: (dir: string, run: (call: HandCall) => Promise<string>, id: string, root: string) => Promise<void>,
  ) {
    test(`${backend.kind} ${name}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "hands-"))
      const directory = join(root, "project")
      const previous = process.env.XDG_DATA_HOME
      process.env.XDG_DATA_HOME = root
      const id = crypto.randomUUID()
      const hands = botHands(backend)
      const run = (call: HandCall) => hands(id, directory, call)
      try {
        await mkdir(directory)
        await check(directory, run, id, root)
      } finally {
        await backend.destroy(await backend.create(botSpec(id), opts), opts)
        if (previous === undefined) delete process.env.XDG_DATA_HOME
        else process.env.XDG_DATA_HOME = previous
        await rm(root, { recursive: true, force: true })
      }
    }, 90000)
  }

  projectTest("reads a project with unsupported filenames and reports skipped entries", async (dir, run) => {
    await writeFile(join(dir, "log-12:35"), "omit")
    await mkdir(join(dir, "bad\\dir"))
    await writeFile(join(dir, "bad\\dir", "nested"), "omit")
    await writeFile(join(dir, "word"), "readable")
    const result = await run({ name: "vm_read", path: "word" })
    expect(result).toContain("readable")
    expect(result).toMatch(/skipped/i)
    expect(await run({ name: "vm_read", path: "." })).toBe("word")
  })

  projectTest("skips invalid UTF-8 filenames and keeps valid neighbours readable", async (dir, run) => {
    await writeFile(join(dir, "readable"), "kept")
    await writeFile(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0x61, 0xff, 0x62])]), "bad")
    const result = await run({ name: "vm_read", path: "readable" })
    expect(result).toContain("kept")
    expect(result).toMatch(/skipped/i)
    expect(await run({ name: "vm_read", path: "." })).toBe("readable")
  })

  projectTest("reads a regular file whose content starts with the dir tag literally", async (dir, run) => {
    await writeFile(join(dir, "word"), "dir:aGVsbG8=")
    expect(await run({ name: "vm_read", path: "word" })).toBe("dir:aGVsbG8=")
  })

  projectTest("does not count skipped symlinks toward the entry limit", async (dir, run) => {
    for (let i = 0; i < 1024; i++) await writeFile(join(dir, `f${i}`), `${i}`)
    await symlink(join(dir, "f0"), join(dir, "link"))
    expect(await run({ name: "vm_read", path: "f0" })).toBe("0")
  })

  projectTest("lists a nested directory without the parent prefix", async (dir, run) => {
    await mkdir(join(dir, "src"))
    await writeFile(join(dir, "src", "word"), "hi")
    expect(await run({ name: "vm_read", path: "src" })).toBe("word")
  })

  projectTest("lists filenames unambiguously when they contain newlines", async (dir, run) => {
    await writeFile(join(dir, "a\nb"), "one")
    await writeFile(join(dir, "a"), "two")
    await writeFile(join(dir, "b"), "three")
    const listing = await run({ name: "vm_read", path: "." })
    expect(listing.split("\n").sort()).toEqual(["a", "a\\nb", "b"])
  })

  projectTest("refuses to read a 3 MiB file and destroys promptly", async (dir, run, id) => {
    await writeFile(join(dir, "huge"), Buffer.alloc(3 << 20, 0))
    await expect(run({ name: "vm_read", path: "huge" })).rejects.toThrow(/limit/i)
    const destroyStart = performance.now()
    await backend.destroy(await backend.create(botSpec(id), opts), opts)
    expect(performance.now() - destroyStart).toBeLessThan(5000)
  })

  projectTest("rejects a patch without changing the Latin-1 bytes in the VM", async (dir, run) => {
    await writeFile(join(dir, "word"), Buffer.from("abcé", "latin1"))
    await expect(run({ name: "vm_patch", path: "word", oldText: "abc", newText: "xyz" })).rejects.toThrow("UTF-8")
    expect(await run({ name: "vm_bash", command: "base64 < word" })).toBe("Exit code 0\nYWJj6Q==\n")
  })

  projectTest(
    "bot runs an executable script on its edited copy and leaves the host untouched",
    async (directory, run, id, root) => {
      const shell = (command: string) => run({ name: "vm_bash", command })
      const read = (path: string) => run({ name: "vm_read", path })
      const write = (path: string, content: string) => run({ name: "vm_write", path, content })
      const patch = (path: string, oldText: string, newText: string) =>
        run({ name: "vm_patch", path, oldText, newText })
      await mkdir(join(directory, "src"), { mode: 0o700 })
      const source = join(directory, "src", "word")
      await writeFile(source, "before\n")
      await writeFile(
        join(directory, "test.sh"),
        '#!/bin/sh\nread -r word < src/word && read -r expected < result && [ "$word" = "$expected" ] && echo "PASS: $word"\n',
        { mode: 0o755 },
      )
      const longName = `src/${"a".repeat(110)}`
      await writeFile(join(directory, longName), "#!/bin/sh\necho copied\n")
      await chmod(join(directory, longName), 0o750)
      for (const name of [".git", ".env", ".env.local", "node_modules"]) await writeFile(join(directory, name), "omit")
      await writeFile(join(root, "outside"), "omit")
      await symlink(join(root, "outside"), join(directory, "link"))
      await link(join(root, "outside"), join(directory, "hardlink"))

      const [before, listing] = await Promise.all([read("src/word"), read(".")])
      expect(before).toBe("before\n")
      expect(listing.trim().split("\n").sort()).toEqual(["src", "test.sh"])
      expect(await shell(`stat -c %a ${longName} && ./${longName}`)).toBe("Exit code 0\n710\ncopied\n")
      expect(await shell("stat -c %a src src/word")).toBe("Exit code 0\n700\n600\n")
      await write("result", "after\n")
      expect(await shell("test ! -x src/word")).toBe("Exit code 0\n")
      expect(await shell("./test.sh")).toBe("Exit code 1\n")
      await patch("src/word", "before", "after")
      const output = await shell("./test.sh")
      expect(output).toBe("Exit code 0\nPASS: after\n")
      console.log(backend.kind, "./test.sh", output.trim())
      expect(await readFile(source, "utf8")).toBe("before\n")
      expect(await readdir(directory)).not.toContain("result")
      console.log(backend.kind, "Host still reads before. No result file on host.")

      const path = "new/a '$(echo bad)'"
      await write(path, "aaa\nsecond line")
      expect(await shell("stat -c %a new result")).toBe("Exit code 0\n700\n600\n")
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
    },
  )
}

test("fake file tools reject a project root replaced with a symlink to a sibling", async () => {
  const hands = botHands(guest)
  const root = await mkdtemp(join(tmpdir(), "swap-"))
  const run = (call: HandCall) => hands("swap", root, call)
  try {
    const command = "cd .. && mkdir sibling && echo original > sibling/word && mv project old && ln -s sibling project"
    expect(await run({ name: "vm_bash", command })).toBe("Exit code 0\n")
    const results = await Promise.allSettled([
      run({ name: "vm_read", path: "word" }),
      run({ name: "vm_write", path: "word", content: "changed" }),
    ])
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
    expect(await run({ name: "vm_bash", command: "cat ../sibling/word" })).toBe("Exit code 0\noriginal\n")
  } finally {
    await guest.destroy(await guest.create(botSpec("swap"), opts), opts)
    await rm(root, { recursive: true, force: true })
  }
})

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
