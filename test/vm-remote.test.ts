import { afterAll } from "bun:test"
import { networkInterfaces } from "node:os"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import type { ExecEvent, Vm, VmBackend } from "../src/vm/index.ts"
import { contract, fakeBackend } from "./vm/contract.ts"

type Method = Exclude<keyof VmBackend, "kind" | "put">
type Call =
  | { [K in Method]: { method: K; args: Parameters<VmBackend[K]> } }[Method]
  | { method: "put"; args: [Vm, string, { timeoutMs: number }] }

const loopback = Object.values(networkInterfaces())
  .flat()
  .find((ip) => ip?.internal && ip.family === "IPv4")
if (!loopback) throw new Error("No loopback address")
const backend = fakeBackend()
const server = Bun.serve({
  hostname: loopback.address,
  port: 0,
  async fetch(request) {
    const { method, args }: Call = JSON.parse(await request.text())
    try {
      switch (method) {
        case "probe":
          return Response.json(await backend.probe(...args))
        case "create":
          return Response.json(await backend.create(...args))
        case "status":
          return Response.json(await backend.status(...args))
        case "put":
          await backend.put(args[0], Buffer.from(args[1], "base64"), args[2])
          return Response.json(null)
        case "get":
          return new Response(await backend.get(...args))
        case "exec":
        case "logs": {
          const lines = method === "exec" ? backend.exec(...args) : backend.logs(...args)
          return new Response(
            (async function* () {
              try {
                for await (const line of lines) yield `${JSON.stringify(line)}\n`
              } catch (error) {
                yield `${JSON.stringify({ error: String(error) })}\n`
              }
            })(),
          )
        }
        case "stop":
          await backend.stop(...args)
          return Response.json(null)
        case "destroy":
          await backend.destroy(...args)
          return Response.json(null)
      }
    } catch (error) {
      return new Response(error instanceof Error ? error.message : String(error), { status: 500 })
    }
  },
})
afterAll(() => server.stop(true))

async function post(call: Call) {
  const opts = call.args.at(-1)
  if (!opts || typeof opts !== "object" || !("timeoutMs" in opts)) throw new Error("Missing timeout")
  const signal = AbortSignal.timeout(opts.timeoutMs)
  try {
    const response = await fetch(server.url, { method: "POST", body: JSON.stringify(call), signal })
    if (!response.ok) throw new Error(await response.text())
    return response
  } catch (error) {
    if (signal.aborted) throw new Error("VM timeout")
    throw error
  }
}

async function call<T>(request: Call): Promise<T> {
  const response = await post(request)
  return JSON.parse(await response.text())
}

async function* stream<T>(request: Call): AsyncIterable<T> {
  const { body } = await post(request)
  if (!body) throw new Error("Missing response stream")
  for await (const line of createInterface({ input: Readable.from(body) })) {
    const event = JSON.parse(line)
    if (event.error) throw new Error(event.error)
    yield event
  }
}

const remote: VmBackend = {
  kind: "http",
  probe: (opts) => call({ method: "probe", args: [opts] }),
  create: (spec, opts) => call({ method: "create", args: [spec, opts] }),
  status: (vm, opts) => call({ method: "status", args: [vm, opts] }),
  exec: (vm, cmd, opts) => stream<ExecEvent>({ method: "exec", args: [vm, cmd, opts] }),
  put: (vm, archive, opts) => call({ method: "put", args: [vm, Buffer.from(archive).toString("base64"), opts] }),
  get: async (vm, opts) => (await post({ method: "get", args: [vm, opts] })).bytes(),
  logs: (vm, opts) => stream<string>({ method: "logs", args: [vm, opts] }),
  stop: (vm, opts) => call({ method: "stop", args: [vm, opts] }),
  destroy: (vm, opts) => call({ method: "destroy", args: [vm, opts] }),
}

await contract(remote, true)
