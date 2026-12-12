import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { withHost } from "../../scripts/bots-ssh.ts"
import { sshBotStore } from "../../src/bots/ssh-store.ts"

const text = gs.text({ minSize: 1, maxSize: 60, categories: ["Ll", "Lu", "Lo", "Nd", "Po", "So"] })

test(
  "SSH preserves bot names and jobs including shell syntax and Unicode",
  () =>
    withHost(async (host) => {
      const store = sshBotStore(host)
      await new hegel.Hegel(async (tc) => {
        const name = tc.draw(text, "name")
        const job = `' $(false) "👩‍💻" ${tc.draw(text, "job")}`
        const { id } = await store.create({ name, job })
        try {
          expect(await sshBotStore(host).list()).toEqual([{ id, name, job }])
        } finally {
          await store.delete(id)
        }
      })
        .settings({ testCases: 12 })
        .run()
    }),
  30000,
)
