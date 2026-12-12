import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { OpenCode } from "@opencode/client"

export type Request = {
  messages: { role: string; content: string }[]
  tools?: { function: { name: string } }[]
}
type Call = { name: string; args: Record<string, unknown> }
export function botChatServer(delay = 100, respond?: (request: Request) => string | Call, plugin = "..") {
  const home = mkdtempSync(join(tmpdir(), "bot-chat-"))
  const config = join(home, ".config", "opencode")
  const project = join(home, "project")
  mkdirSync(project)
  mkdirSync(join(config, "plugins"), { recursive: true })
  symlinkSync(
    resolve(import.meta.dir, plugin),
    join(config, "plugins", plugin.endsWith(".ts") ? "together.ts" : "together"),
  )
  const requests: Request[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const request = (await req.json()) as Request
      requests.push(request)
      const reply = respond?.(request)
      const call = typeof reply === "object" && {
        index: 0,
        id: `call_${requests.length}`,
        type: "function",
        function: { name: reply.name, arguments: JSON.stringify(reply.args) },
      }
      const parts = reply === undefined ? ["The first train ", "leaves at ", "nine."] : [reply]
      const body = new ReadableStream({
        async start(controller) {
          for (const content of [...parts, null]) {
            const delta = call && content ? { role: "assistant", tool_calls: [call] } : { role: "assistant", content }
            const chunk = {
              id: "chatcmpl-train",
              model: "train",
              object: "chat.completion.chunk",
              created: 1,
              choices: [{ index: 0, delta, finish_reason: content ? null : call ? "tool_calls" : "stop" }],
            }
            controller.enqueue(`data: ${JSON.stringify(chunk)}\n\n`)
            await Bun.sleep(delay)
          }
          controller.enqueue("data: [DONE]\n\n")
          controller.close()
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  })
  const timetable = {
    npm: "@ai-sdk/openai-compatible",
    name: "Timetable",
    options: { baseURL: `${provider.url}v1`, apiKey: "fixture" },
    models: { train: { name: "Train" } },
  }
  writeFileSync(
    join(project, "opencode.json"),
    JSON.stringify({ enabled_providers: ["timetable"], model: "timetable/train", provider: { timetable } }),
  )
  const password = crypto.randomUUID()
  const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` }
  let server: Bun.Subprocess | undefined

  async function stop() {
    server?.kill()
    await server?.exited
  }
  return {
    requests,
    home,
    async start(botHost?: string) {
      await stop()
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        OPENCODE_PASSWORD: password,
        ...(botHost && { OPENCODE_TOGETHER_BOT_HOST: botHost }),
      }
      const child = Bun.spawn(["opencode", "serve", "--port", "0"], {
        cwd: project,
        env,
        stdout: "pipe",
        stderr: "ignore",
      })
      server = child
      const timeout = setTimeout(() => child.kill(), 15000)
      try {
        for await (const line of child.stdout.pipeThrough(new TextDecoderStream())) {
          const baseUrl = line.match(/listening on (http:\/\/\S+)/)?.[1]
          if (baseUrl)
            return {
              client: OpenCode.make({ baseUrl, headers }),
              peer: OpenCode.make({ baseUrl, headers }),
              baseUrl,
              env,
              project,
            }
        }
        assert.fail("OpenCode did not start")
      } finally {
        clearTimeout(timeout)
      }
    },
    async [Symbol.asyncDispose]() {
      await stop()
      provider.stop(true)
      rmSync(home, { recursive: true, force: true })
    },
  }
}
