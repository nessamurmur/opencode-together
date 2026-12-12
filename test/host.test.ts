import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import { createRoot } from "solid-js"
import { networks, startHost } from "../src/host.ts"
import { registerHost } from "../src/tui/host.tsx"

test("carrier-grade NAT alone does not identify a tailnet", () => {
  const v4 = { address: "100.64.0.1", family: "IPv4", internal: false }
  const v6 = { address: "fd7a:115c:a1e0::1", family: "IPv6", internal: false }
  expect(networks({ mobile: [v4] })).toEqual([{ kind: "This machine only", address: "127.0.0.1" }])
  expect(networks({ utun: [v4, v6] })[0]).toEqual({ kind: "Tailnet", address: v4.address })
})

test("a public address or wildcard cannot start a host", async () => {
  for (const address of ["0.0.0.0", "::", "203.0.113.1"]) {
    await expect(startHost(address, process.cwd())).rejects.toThrow("Network unavailable")
  }
})

async function hostFrom(...urls: string[]) {
  let run!: () => Promise<void>
  const events: string[] = []
  const ctx = {
    client: { server: { info: () => ({ urls }) } },
    keymap: {
      layer(factory: () => { commands: { run: typeof run }[] }) {
        run = factory().commands[0].run
      },
    },
    ui: {
      dialog: {
        select() {
          events.push("picker")
          return { kind: "LAN", address: "192.168.1.1" }
        },
        confirm({ message }: { message: string }) {
          events.push(message)
          return false
        },
        alert: () => events.push("invite"),
      },
      toast: { show: ({ message }: { message: string }) => events.push(message) },
    },
    renderer: { copyToClipboardOSC52: () => events.push("copy") },
  } as unknown as Plugin.Context
  await createRoot(async (dispose) => {
    registerHost(ctx)
    await run()
    dispose()
  })
  return events
}

test("a remote session cannot choose a local directory to host", async () => {
  expect(await hostFrom("http://100.64.0.1:4096")).toEqual(["Open a local session to host a room."])
})

const loopback = "http://127.0.0.1:4096"
const proxy = "https://example.com"
test.each([
  ["only loopback", ["--server", proxy], [loopback]],
  ["mixed URLs", [`--server=${proxy}`], [loopback, proxy]],
  ["no URLs", ["--server", proxy], []],
] as const)("a remote session advertising %s refuses before the picker", async (_, args, urls) => {
  const argv = process.argv
  try {
    process.argv = [...argv, ...args]
    expect(await hostFrom(...urls)).toEqual(["Open a local session to host a room."])
  } finally {
    process.argv = argv
  }
})

test("declining the LAN warning returns without hosting or copying anything", async () => {
  expect(await hostFrom(loopback)).toEqual([
    "picker",
    expect.stringMatching(/trusted LAN.*unencrypted.*full server access/),
  ])
})
