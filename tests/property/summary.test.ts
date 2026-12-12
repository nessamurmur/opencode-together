import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { summarize } from "../../src/tui/summarize.ts"
import { CODING, fakeClient, LOCATION } from "./support/summary.ts"

const line = gs.record({ name: gs.text({ minSize: 1, maxSize: 12 }), text: gs.text({ minSize: 1, maxSize: 60 }) })

test("whatever the chat and the edit, the coding session gets the framed edit or nothing, and never the chat", () =>
  hegel.testAsync(async (tc) => {
    const lines = tc.draw(gs.arrays(line, { minSize: 1, maxSize: 12 }), "chat")
    // The worst summarizer: it repeats the whole chat, so sending its draft unedited would be the one way chat leaks.
    const echoes = tc.draw(gs.booleans(), "summarizer repeats the chat")
    const reply = echoes
      ? lines.map((l) => `${l.name}: ${l.text}`).join("\n")
      : tc.draw(gs.text({ minSize: 1 }), "reply")
    const action = tc.draw(gs.sampledFrom(["cancel", "keep", "replace"] as const), "action")
    const replacement = tc.draw(gs.text({ maxSize: 200 }), "replacement")
    const from = tc.draw(gs.text({ minSize: 1, maxSize: 12 }), "from")
    const harness = fakeClient({ reply })

    let draft: string | undefined
    await summarize({
      client: harness.client,
      sessionID: CODING,
      location: LOCATION,
      from,
      lines,
      edit: async (text) => {
        draft = text
        return action === "cancel" ? undefined : action === "keep" ? text : replacement
      },
    })

    // No draft means the model wrote nothing usable, so no dialog opened.
    if (draft === undefined) expect(reply.trim()).toBe("")
    const edit = draft === undefined || action === "cancel" ? "" : (action === "keep" ? draft : replacement).trim()
    expect(harness.toCoding()).toEqual(edit ? [`Room summary from ${from}\n${edit}`] : [])
    // The summarizer's session is never the coding session, and it is gone afterwards.
    expect(harness.created.map((c) => c.id)).not.toContain(CODING)
    expect(harness.removed).toEqual(harness.created.map((c) => c.id))
  }))
