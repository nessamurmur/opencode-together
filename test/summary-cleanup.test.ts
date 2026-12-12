import { expect, test } from "bun:test"
import { writeSummary } from "../src/tui/summarize.ts"
import { fakeClient, LOCATION } from "../tests/property/support/summary.ts"

test("The next summarizer start removes a killed run's summary and keeps user and running sessions", async () => {
  const { client, created } = fakeClient()
  const writing = Promise.withResolvers<void>()
  client.experimental.session.wait = () => {
    writing.resolve()
    return new Promise(() => {})
  }
  void writeSummary({ client, location: LOCATION, lines: [{ name: "Ana", text: "Private chat" }] })
  await writing.promise

  // The TUI died before finally ran. Only the server's session records survive.
  const scratch = created[0].input
  const sessions = [
    { id: "ses_user", title: scratch.title },
    { ...scratch, id: "ses_copy" },
    { ...scratch, id: "ses_live", metadata: { "together.summary": "ses_live" } },
    { ...scratch, id: scratch.id ?? "ses_previous" },
  ]
  const session = {
    list: async () => ({ data: [...sessions], cursor: {} }),
    active: async () => ({ ses_live: { type: "running" } }),
    remove: async ({ sessionID }: { sessionID: string }) => {
      const index = sessions.findIndex((s) => s.id === sessionID)
      if (index >= 0) sessions.splice(index, 1)
    },
  }
  const next = fakeClient()
  Object.assign(next.client.session, session)
  await writeSummary({ client: next.client, location: LOCATION, lines: [{ name: "Sam", text: "New chat" }] })
  expect(sessions.map((s) => s.id)).toEqual(["ses_user", "ses_copy", "ses_live"])
})
