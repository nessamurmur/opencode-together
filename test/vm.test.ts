import { expect, test } from "bun:test"
import { fakeBackend, localBackend } from "../src/vm/index.ts"
import { contract } from "./vm/contract.ts"

await contract(fakeBackend(), true)
await contract(localBackend(), process.env.REQUIRE_KVM === "1")

if ((await localBackend().probe()).ok) {
  test("redirecting the feedback command saves only the counts", async () => {
    const child = Bun.spawn([process.execPath, "src/vm/index.ts"], {
      stdin: new Blob(["\r\nExport failed\r\n\x1b[31mExport failed\x1b[0m\n"]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code).toBe(0)
    expect(out).toBe("2 × Export failed\n")
    expect(err).toContain("Guest agent ready")
  }, 40000)
}
