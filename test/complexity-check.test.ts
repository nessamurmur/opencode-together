import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  analyzeFiles,
  buildBaseline,
  evaluateComplexity,
  formatReport,
  loadBaseline,
  runCli,
} from "../scripts/complexity-check.ts"

const tempDirs: string[] = []

function makeTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "complexity-check-"))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content)
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("complexity-check", () => {
  test("scores simple, branching, logical, and nested functions accurately", async () => {
    const dir = makeTempProject({
      "sample.ts": [
        "export function simple(x: number) {",
        "  return x + 1",
        "}",
        "",
        "export function branchy(a: number, b?: number) {",
        "  if (a > 0 && b !== undefined) {",
        "    for (let i = 0; i < a; i += 1) {",
        "      if (i % 2 === 0) return b ?? 0",
        "    }",
        "  }",
        "  switch (a) {",
        "    case 1: return 1",
        "    case 2: return 2",
        "    default: return a > 3 ? 3 : 0",
        "  }",
        "}",
        "",
        "export function outer(items: number[]) {",
        "  const inner = (n: number) => (n > 0 ? n : -n)",
        "  return items.map(inner)",
        "}",
      ].join("\n"),
    })

    const results = await analyzeFiles(["sample.ts"], dir)
    const byName = new Map(results.map((r) => [r.name, r]))

    expect(byName.get("simple")?.score).toBe(1)
    expect(byName.get("simple")?.line).toBe(1)

    // 1 base + if + && + for + if + ?? + case 1 + case 2 + ternary = 9 (default adds 0)
    expect(byName.get("branchy")?.score).toBe(9)
    expect(byName.get("branchy")?.line).toBe(5)

    // Nested arrow function is scored separately from outer
    expect(byName.get("outer")?.score).toBe(1)
    expect(byName.get("outer.inner")?.score).toBe(2)
    expect(byName.get("outer.inner")?.line).toBe(19)
  })

  test("disambiguates duplicate anonymous callbacks in the same file", async () => {
    const dir = makeTempProject({
      "anon.ts": [
        "export function run(list: number[]) {",
        "  return [",
        "    list.filter((n) => n > 0 && n < 10),",
        "    list.filter((n) => n > 5 || n < 0),",
        "  ]",
        "}",
      ].join("\n"),
    })

    const results = await analyzeFiles(["anon.ts"], dir)
    const keys = results.map((r) => r.key)
    expect(keys).toEqual(["anon.ts::run", "anon.ts::run.<anonymous>", "anon.ts::run.<anonymous>#2"])
  })

  test("reports file path, line, function name, and score for over-threshold functions", async () => {
    const dir = makeTempProject({
      "over.ts": [
        "export function ok(x: number) {",
        "  return x",
        "}",
        "",
        "export function tooComplex(x: number) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  if (x === 4) return 4",
        "  return 0",
        "}",
      ].join("\n"),
    })

    const functions = await analyzeFiles(["over.ts"], dir)
    const report = evaluateComplexity(functions, { threshold: 3, entries: {} }, 1)

    expect(report.violations).toHaveLength(1)
    expect(report.violations[0]).toMatchObject({
      reason: "new",
      limit: 3,
      fn: { file: "over.ts", line: 5, name: "tooComplex", score: 5 },
    })

    const message = formatReport(report)
    expect(message).toContain("over.ts:5")
    expect(message).toContain("tooComplex")
    expect(message).toContain("complexity 5 > limit 3")
  })

  test("handles baseline pass, regression, new violation, and improvement", async () => {
    const dir = makeTempProject({
      "base.ts": [
        "export function legacy(x: number) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  return 0",
        "}",
        "",
        "export function newcomer(x: number) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  return 0",
        "}",
      ].join("\n"),
    })

    const functions = await analyzeFiles(["base.ts"], dir)
    const baseline = buildBaseline(functions, 2)
    expect(baseline).toEqual({
      threshold: 2,
      entries: {
        "base.ts::legacy": 4,
        "base.ts::newcomer": 4,
      },
    })

    // Exact baseline passes
    expect(evaluateComplexity(functions, baseline, 1).violations).toHaveLength(0)

    // Higher baseline (function improved) still passes
    const higherBaseline = {
      threshold: 2,
      entries: { "base.ts::legacy": 6, "base.ts::newcomer": 4 },
    }
    expect(evaluateComplexity(functions, higherBaseline, 1).violations).toHaveLength(0)

    // Lower baseline (function regressed) fails with regressed reason
    const lowerBaseline = {
      threshold: 2,
      entries: { "base.ts::legacy": 3, "base.ts::newcomer": 4 },
    }
    const regressed = evaluateComplexity(functions, lowerBaseline, 1)
    expect(regressed.violations).toHaveLength(1)
    expect(regressed.violations[0]?.reason).toBe("regressed")
    expect(formatReport(regressed)).toContain("base.ts:1")
    expect(formatReport(regressed)).toContain("legacy")
    expect(formatReport(regressed)).toContain("complexity 4 > baseline 3")

    // Missing from baseline fails with new reason
    const partialBaseline = {
      threshold: 2,
      entries: { "base.ts::legacy": 4 },
    }
    const added = evaluateComplexity(functions, partialBaseline, 1)
    expect(added.violations).toHaveLength(1)
    expect(added.violations[0]?.reason).toBe("new")
    expect(added.violations[0]?.fn.name).toBe("newcomer")
  })

  test("CLI fails without baseline, updates baseline, then passes", async () => {
    const dir = makeTempProject({
      "cli.ts": [
        "export function complexFn(n: number) {",
        "  if (n === 1) return 1",
        "  if (n === 2) return 2",
        "  if (n === 3) return 3",
        "  return 0",
        "}",
      ].join("\n"),
    })

    const logs: string[] = []
    const errors: string[] = []
    const io = {
      log: (msg: string) => logs.push(msg),
      error: (msg: string) => errors.push(msg),
    }

    const baselinePath = "baseline.json"
    expect(await runCli(["--baseline", baselinePath, "--threshold", "2", "cli.ts"], dir, io)).toBe(1)
    expect(errors.join("\n")).toContain("cli.ts:1")
    expect(errors.join("\n")).toContain("complexFn")
    expect(errors.join("\n")).toContain("complexity 4")

    const updateExit = await runCli(
      ["--update-baseline", "--baseline", baselinePath, "--threshold", "2", "cli.ts"],
      dir,
      io,
    )
    expect(updateExit).toBe(0)
    expect(loadBaseline(join(dir, baselinePath))).toEqual({
      threshold: 2,
      entries: { "cli.ts::complexFn": 4 },
    })
    expect(await runCli(["--baseline", baselinePath, "cli.ts"], dir, io)).toBe(0)
    expect(logs.at(-1)).toContain("Complexity check passed")
  })
})
