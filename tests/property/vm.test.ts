import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botSpec, fakeBackend, localBackend, runRoutine } from "../../src/vm/index.ts"

for (const backend of [fakeBackend(), localBackend()]) {
  const probe = await backend.probe()
  if (!probe.ok) {
    test.skip(`Observation counts on ${backend.kind}: ${probe.reason}`, () => {})
    continue
  }
  test(`${backend.kind} counts each nonempty observation in first-seen order`, async () => {
    const vm = await backend.create(botSpec())
    try {
      await hegel.testAsync(async (tc) => {
        const lines = tc.draw(
          gs.arrays(
            gs.sampledFrom([
              "",
              "01",
              "1",
              "é",
              "a",
              "二",
              "🦊",
              "\tfailed",
              "x * $0",
              "n=0",
              "trailing  ",
              "p:q",
              "p,q",
            ]),
            {
              maxSize: 50,
            },
          ),
          "feedback",
        )
        const observations = Array.from(new Set(lines.filter(Boolean)))
        const expected = observations.map((line) => `${lines.filter((x) => x === line).length} × ${line}`).join("\n")
        const crlf = tc.draw(gs.booleans(), "CRLF")
        const input = lines.map((line, i) => (i % 2 && crlf ? `${line}\r\n` : `${line}\n`)).join("")
        expect(await runRoutine(vm, input)).toBe(expected)
      })
    } finally {
      await vm.destroy()
    }
  }, 60000)
}
