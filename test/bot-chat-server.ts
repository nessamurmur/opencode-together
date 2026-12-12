import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { OpenCode } from "@opencode/client"

export function botChatServer(delay = 100) {
  const home = mkdtempSync(join(tmpdir(), "bot-chat-"))
  const config = join(home, ".config", "opencode")
  const project = join(home, "project")
  mkdirSync(project)
  mkdirSync(join(config, "plugins"), { recursive: true })
  symlinkSync(resolve(import.meta.dir, ".."), join(config, "plugins", "together"))
  const requests: { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] }[] = []
  const calls: { name: string; input: object }[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push((await req.json()) as (typeof requests)[number])
      const call = requests.at(-1)?.tools?.some((tool) => tool.function.name === "vm_bash") && calls.shift()
      const body = new ReadableStream({
        async start(controller) {
          const tool = call && {
            index: 0,
            type: "function",
            id: `call_${requests.length}`,
            function: { name: call.name, arguments: JSON.stringify(call.input) },
          }
          const deltas = tool
            ? [{ tool_calls: [tool] }, {}]
            : ["The first train ", "leaves at ", "nine.", null].map((content) => ({ content }))
          for (const delta of deltas) {
            const chunk = {
              id: "chatcmpl-train",
              model: "train",
              object: "chat.completion.chunk",
              created: 1,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", ...delta },
                  finish_reason: delta === deltas.at(-1) ? (call ? "tool_calls" : "stop") : null,
                },
              ],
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
  const env = { PATH: process.env.PATH, HOME: home, OPENCODE_PASSWORD: password }
  const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` }
  let server: Bun.Subprocess | undefined

  async function stop() {
    server?.kill()
    await server?.exited
  }
  return {
    requests,
    calls,
    home,
    async start() {
      await stop()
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
