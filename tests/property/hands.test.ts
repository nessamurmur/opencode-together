import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botHands } from "../../src/bots/hands-vm.ts"
import { localBackend } from "../../src/vm/index.ts"

test("file tools reject paths outside the checkout before starting a VM", async () => {
  const run = botHands({
    ...localBackend(),
    async create() {
      throw new Error("VM booted")
    },
  })
  await hegel.testAsync(async (tc) => {
    const folders = tc.draw(gs.arrays(gs.sampledFrom(["src", "a", "ok..", "é", "."]), { maxSize: 4 }), "folders")
    const form = tc.draw(gs.sampledFrom(["parent", "absolute", "backslash", "drive", "nul"] as const), "form")
    const parts = [...folders, "file"]
    const name = parts.join("/")
    const path = {
      parent: [...folders, "..", "file"].join("/"),
      absolute: `/${name}`,
      backslash: `..\\${name}`,
      drive: `C:/${name}`,
      nul: `${name}\0`,
    }[form]
    tc.note(path)
    for (const call of [
      { name: "vm_read", path },
      { name: "vm_write", path, content: "new" },
      { name: "vm_patch", path, oldText: "old", newText: "new" },
    ] as const) {
      await expect(run("bot", ".", call)).rejects.toThrow("relative project path")
    }
  })
})
