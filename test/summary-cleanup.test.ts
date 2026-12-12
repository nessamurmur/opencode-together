import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { OpenCode } from "@opencode/client"
import { writeSummary } from "../src/tui/summarize.ts"
import { fakeClient, LOCATION } from "../tests/property/support/summary.ts"

let state: string
const previous = process.env.XDG_STATE_HOME

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "summary-"))
  process.env.XDG_STATE_HOME = state
})

afterEach(async () => {
  if (previous === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previous
  await rm(state, { recursive: true, force: true })
})

for (const status of ["busy", "unreachable"]) {
  test(`a failed wait leaves the summary intact when its server is ${status}`, async () => {
    const { client, created, removed } = fakeClient({ fail: "wait" })
    client.session.active = async () => {
      if (status === "unreachable") throw new Error("Disconnected")
      return { [created[0].id]: { type: "running" } }
    }
    await expect(writeSummary({ client, location: LOCATION, lines: [] })).rejects.toThrow("Session failed")
    expect(removed).toEqual([])
  })
}

test("a second server preserves a live summary and removes it after the writer dies", () => simulateExit(false))

test("a running server keeps its summary until it reports idle", () => simulateExit(true))

async function simulateExit(serverSurvives: boolean) {
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { hostname } from "node:os"
    import { writeSummary } from "./src/tui/summarize.ts"
    import { fakeClient, LOCATION } from "./tests/property/support/summary.ts"
    const { client, created } = fakeClient()
    const pid = ${serverSurvives} ? process.ppid : process.pid
    client.server = { info: async () => ({ pid, hostname: hostname() }) }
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
    scratch.time = { busy: 2, idle: 1 }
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
    if (serverSurvives) {
      await start()
      expect(sessions.has(scratch.id)).toBe(true)
      scratch.time.idle = 3
    }
    await start()
    expect([...sessions.keys()]).toEqual(["ses_user", "ses_copy"])
  } finally {
    if (!writer.killed) writer.kill()
    await writer.exited
  }
}

test.skipIf(!Bun.which("opencode"))(
  "a second server preserves a running summary after its terminal exits",
  async () => {
    const loopback = Object.values(networkInterfaces())
      .flat()
      .find((ip) => ip?.internal && ip.family === "IPv4")
    if (!loopback) throw new Error("No loopback address")
    const paused = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    await using provider = Bun.serve({
      hostname: loopback.address,
      port: 0,
      async fetch(request) {
        const first = (await request.text()).includes("First chat")
        const body = new ReadableStream({
          async start(controller) {
            function send(content: string, finish_reason: string | null) {
              const choices = [{ index: 0, delta: { role: "assistant", content }, finish_reason }]
              controller.enqueue(`data: ${JSON.stringify({ choices })}\n\n`)
            }
            send("Complete ", null)
            if (first) {
              paused.resolve()
              await release.promise
            }
            send("draft", "stop")
            controller.enqueue("data: [DONE]\n\n")
            controller.close()
          },
        })
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      },
    })
    const password = crypto.randomUUID()
    const env = { PATH: process.env.PATH, HOME: state, OPENCODE_PASSWORD: password }
    const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` }
    const children: Bun.Subprocess[] = []
    async function start() {
      const server = Bun.spawn(["opencode", "serve", "--port", "0"], {
        cwd: state,
        env,
        stdout: "pipe",
        stderr: "ignore",
      })
      children.push(server)
      for await (const line of server.stdout.pipeThrough(new TextDecoderStream())) {
        const baseUrl = line.match(/listening on (http:\/\/\S+)/)?.[1]
        if (baseUrl) return { baseUrl, client: OpenCode.make({ baseUrl, headers }) }
      }
      throw new Error("OpenCode did not start")
    }
    try {
      const fixture = {
        npm: "@ai-sdk/openai-compatible",
        name: "Fixture",
        options: { baseURL: `${provider.url}v1`, apiKey: "fixture" },
        models: { draft: { name: "Draft" } },
      }
      await writeFile(
        join(state, "opencode.json"),
        JSON.stringify({ enabled_providers: ["fixture"], model: "fixture/draft", provider: { fixture } }),
      )
      const { client: a, baseUrl } = await start()
      const { client: b } = await start()
      const location = { directory: state }
      const writer = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
        import { OpenCode } from "@opencode/client"
        import { writeSummary } from "./src/tui/summarize.ts"
        const client = OpenCode.make(JSON.parse(process.env.CLIENT))
        await writeSummary({ client, location: { directory: process.env.HOME }, lines: [{ name: "Ana", text: "First chat" }] })
      `,
        ],
        { env: { ...env, XDG_STATE_HOME: state, CLIENT: JSON.stringify({ baseUrl, headers }) } },
      )
      children.push(writer)
      await Promise.race([
        paused.promise,
        writer.exited.then(() => {
          throw new Error("Writer exited before streaming")
        }),
      ])
      writer.kill("SIGKILL")
      await writer.exited
      const ids = async () => (await b.session.list(location)).data.map((s) => s.id)
      const [sessionID] = await ids()
      expect((await a.session.active())[sessionID]).toBeDefined()
      expect((await b.session.active())[sessionID]).toBeUndefined()
      const next = () => writeSummary({ client: b, location, lines: [{ name: "Sam", text: "Second chat" }] })
      expect(await next()).toBe("Complete draft")
      expect((await a.session.active())[sessionID]).toBeDefined()
      expect(await ids()).toContain(sessionID)
      release.resolve()
      await a.experimental.session.wait({ sessionID })
      const { data } = await a.message.list({ sessionID, type: "assistant" })
      expect(data[0]?.type === "assistant" && data[0].content).toEqual([{ type: "text", text: "Complete draft" }])
      await next()
      expect(await ids()).not.toContain(sessionID)
    } finally {
      release.resolve()
      for (const child of children) if (!child.killed) child.kill()
      await Promise.all(children.map((child) => child.exited))
    }
  },
  30000,
)
