import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  analyzeFiles,
  buildBaseline,
  collectSourceFiles,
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
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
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
    expect(keys).toEqual(["anon.ts::run", "anon.ts::run.filter(<anonymous>)", "anon.ts::run.filter(<anonymous>)#2"])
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

    // Exact baseline passes with no violations or stale entries
    const exact = evaluateComplexity(functions, baseline, 1)
    expect(exact.violations).toHaveLength(0)
    expect(exact.stale).toHaveLength(0)

    // Higher baseline (function improved) reports a stale baseline entry
    const higherBaseline = {
      threshold: 2,
      entries: { "base.ts::legacy": 6, "base.ts::newcomer": 4 },
    }
    const improved = evaluateComplexity(functions, higherBaseline, 1)
    expect(improved.violations).toHaveLength(0)
    expect(improved.stale).toEqual([
      expect.objectContaining({ key: "base.ts::legacy", baseline: 6, score: 4, reason: "improved" }),
    ])
    expect(formatReport(improved)).toContain("bun scripts/complexity-check.ts --update-baseline")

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

  test("rejects stale baselines across successive edits so improvements cannot leave slack", async () => {
    const dir = makeTempProject({
      "ratchet.ts": [
        "export function legacy(x: number) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  if (x === 4) return 4",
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
    expect(
      await runCli(["--update-baseline", "--baseline", baselinePath, "--threshold", "2", "ratchet.ts"], dir, io),
    ).toBe(0)
    expect(loadBaseline(join(dir, baselinePath))).toEqual({
      threshold: 2,
      entries: { "ratchet.ts::legacy": 5 },
    })

    // Change 1: simplify legacy from 5 to 4 without updating baseline -> must fail as stale
    writeFileSync(
      join(dir, "ratchet.ts"),
      [
        "export function legacy(x: number) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  return 0",
        "}",
      ].join("\n"),
    )
    expect(await runCli(["--baseline", baselinePath, "ratchet.ts"], dir, io)).toBe(1)
    expect(errors.at(-1)).toContain("bun scripts/complexity-check.ts --update-baseline")

    // Updating the baseline ratchets the allowance down from 5 to 4
    expect(
      await runCli(["--update-baseline", "--baseline", baselinePath, "--threshold", "2", "ratchet.ts"], dir, io),
    ).toBe(0)
    expect(loadBaseline(join(dir, baselinePath)).entries).toEqual({ "ratchet.ts::legacy": 4 })
    expect(await runCli(["--baseline", baselinePath, "ratchet.ts"], dir, io)).toBe(0)

    // Change 2: re-introducing the removed branch now fails as a regression against 4
    writeFileSync(
      join(dir, "ratchet.ts"),
      [
        "export function legacy(x: number) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  if (x === 4) return 4",
        "  return 0",
        "}",
      ].join("\n"),
    )
    expect(await runCli(["--baseline", baselinePath, "ratchet.ts"], dir, io)).toBe(1)
    expect(errors.at(-1)).toContain("complexity 5 > baseline 4 (regressed)")

    // Dropping at/below threshold also requires removing the baseline entry
    writeFileSync(join(dir, "ratchet.ts"), "export function legacy(x: number) {\n  return x === 1 ? 1 : 0\n}\n")
    expect(await runCli(["--baseline", baselinePath, "ratchet.ts"], dir, io)).toBe(1)
    expect(errors.at(-1)).toContain("bun scripts/complexity-check.ts --update-baseline")

    // Deleting a baselined function also requires removing the baseline entry
    writeFileSync(join(dir, "ratchet.ts"), "export const empty = 1\n")
    expect(await runCli(["--baseline", baselinePath, "ratchet.ts"], dir, io)).toBe(1)
    expect(errors.at(-1)).toContain("bun scripts/complexity-check.ts --update-baseline")
  })

  test("preserves a returned callback's baseline allowance when a default-param callback is inserted before it", async () => {
    const dir = makeTempProject({
      "cb.ts": [
        "export function factory() {",
        "  return (x: number) => {",
        "    if (x === 1) return 1",
        "    if (x === 2) return 2",
        "    if (x === 3) return 3",
        "    return 0",
        "  }",
        "}",
      ].join("\n"),
    })

    const io = { log: () => {}, error: () => {} }
    const baselinePath = "baseline.json"
    expect(await runCli(["--update-baseline", "--baseline", baselinePath, "--threshold", "2", "cb.ts"], dir, io)).toBe(
      0,
    )

    writeFileSync(
      join(dir, "cb.ts"),
      [
        "export function factory(onInvalid = () => {}) {",
        "  const tags = [1, 2].map((n) => n)",
        "  return (x: number) => {",
        "    if (x === 1) return 1",
        "    if (x === 2) return 2",
        "    if (x === 3) return 3",
        "    onInvalid()",
        "    return tags.length",
        "  }",
        "}",
      ].join("\n"),
    )

    expect(await runCli(["--baseline", baselinePath, "cb.ts"], dir, io)).toBe(0)
  })

  test("scores branches in parameter defaults the same as branches in the function body", async () => {
    const dir = makeTempProject({
      "defaults.ts": [
        "export function inBody(flag: boolean) {",
        "  const value = flag ? 1 : 0",
        "  return value",
        "}",
        "",
        "export function inParamDefault(flag: boolean, value = flag ? 1 : 0) {",
        "  return value",
        "}",
        "",
        "export function inDestructuredDefault(flag: boolean, { value = flag ? 1 : 0 } = {}) {",
        "  return value",
        "}",
        "",
        "export function withCallbackDefault(onInvalid = (x: number) => (x > 0 ? 1 : 0)) {",
        "  return onInvalid(1)",
        "}",
      ].join("\n"),
    })

    const results = await analyzeFiles(["defaults.ts"], dir)
    const byName = new Map(results.map((r) => [r.name, r]))

    expect(byName.get("inBody")?.score).toBe(2)
    expect(byName.get("inParamDefault")?.score).toBe(byName.get("inBody")?.score)
    expect(byName.get("inDestructuredDefault")?.score).toBe(byName.get("inBody")?.score)
    expect(byName.get("withCallbackDefault")?.score).toBe(1)
  })

  test("collects and checks .cjs files while excluding .d.cts and src/desktop.cjs", async () => {
    const dir = makeTempProject({
      "src/helper.cjs": [
        "function branchy(x) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  return 0",
        "}",
        "module.exports = { branchy }",
      ].join("\n"),
      "src/types.d.cts": "export declare function ignored(x: number): number\n",
      "src/desktop.cjs": [
        "function generated(x) {",
        "  if (x === 1) return 1",
        "  if (x === 2) return 2",
        "  if (x === 3) return 3",
        "  return 0",
        "}",
        "module.exports = { generated }",
      ].join("\n"),
    })

    expect(collectSourceFiles(["src"], dir)).toEqual(["src/helper.cjs"])

    const errors: string[] = []
    const io = { log: () => {}, error: (msg: string) => errors.push(msg) }
    expect(await runCli(["--baseline", "baseline.json", "--threshold", "2", "src"], dir, io)).toBe(1)
    expect(errors.join("\n")).toContain("src/helper.cjs")
    expect(errors.join("\n")).toContain("branchy")
  })
})
