import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { withDraft } from "../../test/shared-text-fixture.ts"

const unicode = gs.oneOf(gs.text({ codec: "utf-8", maxSize: 40 }), gs.sampledFrom(["🦊", "🦁", "e\u0301", "日"]))

test("applying the diff from a to b to the server's Y.Text yields b", () =>
  hegel.testAsync(async (tc) => {
    const a = tc.draw(unicode, "a")
    const b = tc.draw(unicode, "b")
    await withDraft(async (join) => {
      const client = await join()
      expect(await client.edit(a)).toBe(a)
      expect(await client.edit(b)).toBe(b)
    })
  }))

test("two clients editing the same version converge with both insertions in either order", () =>
  hegel.testAsync(async (tc) => {
    const middle = tc.draw(gs.text({ minSize: 1, maxSize: 20, categories: ["Nd"] }), "middle")
    const left = tc.draw(unicode, "left")
    const right = tc.draw(unicode, "right")
    const prefix = `A${left}`
    const suffix = `B${right}`
    for (const leftFirst of [true, false]) {
      await withDraft(async (join) => {
        const ada = await join()
        const bo = await join()
        expect(await ada.edit(middle)).toBe(middle)
        expect(await bo.edit("")).toBe(middle)
        const edits = [() => ada.edit(prefix + middle), () => bo.edit(middle + suffix)]
        const [first, second] = leftFirst ? edits : edits.reverse()
        await first()
        const merged = await second()
        expect(merged).toBe(prefix + middle + suffix)
        expect(await first()).toBe(merged)
      })
    }
  }))
