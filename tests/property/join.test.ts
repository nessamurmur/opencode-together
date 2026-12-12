import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { inviteLink } from "../../src/invite-link.ts"
import { joinCommand } from "../../src/tui/join.ts"

test("editing a character in a copied link never prompts for consent or repeats the link", () =>
  hegel.testAsync(async (tc) => {
    const origin = "https://pair.example.com:4096"
    const code = "A".repeat(22)
    const link = inviteLink({ origin, code, sessionID: "ses_test" })
    if (!link) throw new Error("Invalid fixture")
    const messages: string[] = []
    const command = joinCommand({
      ui: {
        dialog: {
          async confirm({ message }) {
            messages.push(message)
            return false
          },
        },
        toast: { show: ({ message }) => messages.push(message) },
      },
      renderer: { async suspend() {}, async resume() {} },
    })
    const i = tc.draw(gs.integers({ minValue: 0, maxValue: link.length - 1 }), "edited character")
    await command.run(`${link.slice(0, i)}${link[i] === "x" ? "y" : "x"}${link.slice(i + 1)}`)
    expect(messages).toEqual(["Paste the complete invite link after /join."])
  }))
