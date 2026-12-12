import { expect, test } from "bun:test"
import { lookup } from "node:dns/promises"
import type { EgressSpec } from "../../src/vm/egress.ts"
import { botSpec, localBackend } from "../../src/vm/index.ts"
import { collect } from "../../test/vm/contract.ts"

const backend = localBackend()
const opts = { timeoutMs: 30_000 }
const probe = await backend.probe(opts)
if (!probe.ok && process.env.REQUIRE_KVM === "1") throw new Error(probe.reason)

if (probe.ok) {
  test("Firecracker wget reaches the named host and the proxy denies another host and an IP", async () => {
    const spec: EgressSpec = { ...botSpec(), egress: [{ host: "example.com" }] }
    const vm = await backend.create(spec, opts)
    const wget = (host: string) => collect(backend.exec(vm, ["wget", "-O", "-", `https://${host}/`], opts))
    try {
      const named = await wget("example.com")
      expect(named.code).toBe(0)
      expect(named.stdout).toContain("Example Domain")
      console.log("Named host returned Example Domain")
      const { address } = await lookup("example.com", { family: 4 })
      for (const [kind, host] of [
        ["Unnamed host", "example.org"],
        ["Raw IP", address],
      ]) {
        const result = await wget(host)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain("403 Forbidden")
        expect(result.stdout).toBe("")
        console.log(`${kind} refused with 403 Forbidden`)
      }
    } finally {
      await backend.destroy(vm, opts)
    }
  }, 60_000)
} else {
  test.skip(`Firecracker egress: ${probe.reason}`, () => {})
}
