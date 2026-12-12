import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeSummary } from "../src/tui/summarize.ts"
import { fakeClient, LOCATION } from "../tests/property/support/summary.ts"

test("a second server preserves a live summary and removes it after the writer dies", async () => {
  const state = await mkdtemp(join(tmpdir(), "summary-"))
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = state
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { writeSummary } from "./src/tui/summarize.ts"
    import { fakeClient, LOCATION } from "./tests/property/support/summary.ts"
    const { client, created } = fakeClient()
    client.experimental.session.wait = () => {
      console.log(JSON.stringify(created[0].input))
      return Bun.sleep(60000)
    }
    await writeSummary({ client, location: LOCATION, lines: [{ name: "Ana", text: "Private chat" }] })
  `,
    ],
    { stdout: "pipe", env: { ...process.env, XDG_STATE_HOME: state } },
  )
  try {
    const { value } = await writer.stdout.getReader().read()
    const scratch = JSON.parse(new TextDecoder().decode(value))
    const sessions = new Map([
      ["ses_user", { id: "ses_user", title: scratch.title }],
      ["ses_copy", { ...scratch, id: "ses_copy" }],
      [scratch.id, scratch],
    ])
    const start = async () => {
      const { client } = fakeClient()
      Object.assign(client.session, {
        list: async () => ({ data: [...sessions.values()], cursor: {} }),
        active: async () => ({}),
        remove: async ({ sessionID }: { sessionID: string }) => sessions.delete(sessionID),
      })
      await writeSummary({ client, location: LOCATION, lines: [{ name: "Sam", text: "New chat" }] })
    }
    await start()
    expect(sessions.has(scratch.id)).toBe(true)
    writer.kill("SIGKILL")
    await writer.exited
    await start()
    expect([...sessions.keys()]).toEqual(["ses_user", "ses_copy"])
  } finally {
    if (!writer.killed) writer.kill()
    await writer.exited
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    await rm(state, { recursive: true, force: true })
  }
})
