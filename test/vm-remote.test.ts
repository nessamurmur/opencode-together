import { afterAll } from "bun:test"
import { networkInterfaces } from "node:os"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import type { VmBackend } from "../src/vm/index.ts"
import { contract, fakeBackend, guest } from "./vm/contract.ts"

type Method = Exclude<keyof VmBackend, "kind">
type Call = { [K in Method]: { method: K; args: Parameters<VmBackend[K]> } }[Method]

const loopback = Object.values(networkInterfaces())
  .flat()
  .find((ip) => ip?.internal && ip.family === "IPv4")
if (!loopback) throw new Error("No loopback address")
const backend = fakeBackend(guest)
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
        case "exec":
          return Response.json(await backend.exec(...args))
        case "logs": {
          const lines = backend.logs(...args)
          return new Response(
            (async function* () {
              for await (const line of lines) yield `${JSON.stringify(line)}\n`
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
  if (!opts || !("timeoutMs" in opts)) throw new Error("Missing timeout")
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

const remote: VmBackend = {
  kind: "http",
  probe: (opts) => call({ method: "probe", args: [opts] }),
  create: (spec, opts) => call({ method: "create", args: [spec, opts] }),
  status: (vm, opts) => call({ method: "status", args: [vm, opts] }),
  exec: (vm, cmd, opts) => call({ method: "exec", args: [vm, cmd, opts] }),
  async *logs(vm, opts) {
    const { body } = await post({ method: "logs", args: [vm, opts] })
    if (!body) throw new Error("Missing log stream")
    for await (const line of createInterface({ input: Readable.from(body) })) yield JSON.parse(line)
  },
  stop: (vm, opts) => call({ method: "stop", args: [vm, opts] }),
  destroy: (vm, opts) => call({ method: "destroy", args: [vm, opts] }),
}

await contract(remote, true)
