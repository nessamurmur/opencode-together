import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  computeLineStarts,
  type FunctionLikeDeclaration,
  getTokenPosOfNode,
  isArrowFunction,
  isAssignmentOperator,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isClassDeclaration,
  isClassExpression,
  isIdentifier,
  isNewExpression,
  isNumericLiteral,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isReturnStatement,
  isStringLiteral,
  isVariableDeclaration,
  type Node,
  type SourceFile,
  SyntaxKind,
} from "typescript/unstable/ast"
import { API } from "typescript/unstable/async"

export const DEFAULT_THRESHOLD = 15
export const DEFAULT_DIRS = ["src", "scripts"] as const
export const DEFAULT_BASELINE_PATH = "scripts/complexity-baseline.json"

export type FunctionComplexity = { file: string; line: number; name: string; key: string; score: number }
export type ComplexityBaseline = { threshold: number; entries: Record<string, number> }
export type ComplexityViolation = { fn: FunctionComplexity; limit: number; reason: "new" | "regressed" }
export type StaleBaselineEntry = {
  key: string
  baseline: number
  score?: number
  fn?: FunctionComplexity
  reason: "improved" | "resolved" | "deleted"
}
export type ComplexityReport = {
  threshold: number
  checkedFiles: number
  checkedFunctions: number
  violations: ComplexityViolation[]
  stale: StaleBaselineEntry[]
}

const SOURCE_RE = /\.(ts|tsx|js|jsx|mts|mjs|cts|cjs)$/
const DECL_RE = /\.d\.[cm]?ts$/
const EXCLUDED = new Set(["src/desktop.cjs"])

const FUNCTION_KINDS = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.Constructor,
])

const BRANCH_KINDS = new Set<SyntaxKind>([
  SyntaxKind.IfStatement,
  SyntaxKind.ForStatement,
  SyntaxKind.ForInStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.CaseClause,
  SyntaxKind.CatchClause,
  SyntaxKind.ConditionalExpression,
])

const LOGICAL_OPS = new Set<SyntaxKind>([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
])

const toPosix = (p: string) => p.replaceAll("\\", "/")

function walkPath(target: string, cwd: string, out: string[]): void {
  const abs = resolve(cwd, target)
  const stat = statSync(abs)
  if (stat.isFile()) {
    const rel = toPosix(relative(cwd, abs))
    if (!EXCLUDED.has(rel) && !DECL_RE.test(rel) && SOURCE_RE.test(rel)) out.push(rel)
    return
  }
  if (!stat.isDirectory()) return
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue
    walkPath(join(target, entry.name), cwd, out)
  }
}

export function collectSourceFiles(roots: readonly string[] = DEFAULT_DIRS, cwd = process.cwd()): string[] {
  const files: string[] = []
  for (const root of roots) if (existsSync(resolve(cwd, root))) walkPath(root, cwd, files)
  return [...new Set(files)].sort()
}

function lineNumberAt(starts: readonly number[], pos: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] <= pos) lo = mid + 1
    else hi = mid - 1
  }
  return hi + 1
}

function nameText(node: Node | undefined): string | undefined {
  if (!node) return undefined
  if (isIdentifier(node) || isPrivateIdentifier(node) || isStringLiteral(node) || isNumericLiteral(node)) {
    return node.text
  }
  return undefined
}

function unwrapContextParent(node: Node): { child: Node; parent: Node | undefined } {
  let child: Node = node
  let parent = node.parent
  while (parent && isParenthesizedExpression(parent)) {
    child = parent
    parent = parent.parent
  }
  return { child, parent }
}

function calleeName(expr: Node): string | undefined {
  if (isIdentifier(expr)) return expr.text
  if (isPropertyAccessExpression(expr)) return expr.name.text
  return undefined
}

function bindingContextName(child: Node, parent: Node, sourceFile: SourceFile): string | undefined {
  if (isVariableDeclaration(parent) || isPropertyAssignment(parent) || isPropertyDeclaration(parent)) {
    return nameText(parent.name)
  }
  if ((isParameterDeclaration(parent) || isBindingElement(parent)) && parent.initializer === child) {
    const paramName = nameText(parent.name)
    return paramName ? `param:${paramName}(<anonymous>)` : "param(<anonymous>)"
  }
  if (isBinaryExpression(parent) && isAssignmentOperator(parent.operatorToken.kind) && parent.right === child) {
    return sourceFile.text.slice(getTokenPosOfNode(parent.left, sourceFile), parent.left.end).trim() || undefined
  }
  return undefined
}

function callOrReturnContextName(child: Node, parent: Node): string | undefined {
  if (isReturnStatement(parent) && parent.expression === child) return "return <anonymous>"
  if (isArrowFunction(parent) && parent.body === child) return "return <anonymous>"
  if ((isCallExpression(parent) || isNewExpression(parent)) && parent.arguments?.some((arg) => arg === child)) {
    const callee = calleeName(parent.expression)
    return callee ? `${callee}(<anonymous>)` : undefined
  }
  return undefined
}

function localFunctionName(node: FunctionLikeDeclaration, sourceFile: SourceFile): string {
  if (node.kind === SyntaxKind.Constructor) return "constructor"
  const own = "name" in node ? nameText(node.name) : undefined
  if (own) return own
  const { child, parent } = unwrapContextParent(node)
  if (!parent) return "<anonymous>"
  return bindingContextName(child, parent, sourceFile) ?? callOrReturnContextName(child, parent) ?? "<anonymous>"
}

function scoreFunctionBody(fnNode: FunctionLikeDeclaration): number {
  let score = 1
  function walk(node: Node): void {
    if (node !== fnNode && FUNCTION_KINDS.has(node.kind)) return
    if (BRANCH_KINDS.has(node.kind)) score += 1
    else if (isBinaryExpression(node) && LOGICAL_OPS.has(node.operatorToken.kind)) score += 1
    node.forEachChild(walk)
  }
  for (const parameter of fnNode.parameters) walk(parameter)
  if (fnNode.body) walk(fnNode.body)
  return score
}

export function analyzeSourceFile(sourceFile: SourceFile, relPath: string): FunctionComplexity[] {
  const lineStarts = computeLineStarts(sourceFile.text)
  const raw: Omit<FunctionComplexity, "key">[] = []

  function visit(node: Node, scope: readonly string[]): void {
    if (isClassDeclaration(node) || isClassExpression(node)) {
      const next = [...scope, nameText(node.name) ?? "<class>"]
      node.forEachChild((child) => visit(child, next))
      return
    }
    if (FUNCTION_KINDS.has(node.kind)) {
      const fn = node as FunctionLikeDeclaration
      if (fn.body) {
        const next = [...scope, localFunctionName(fn, sourceFile)]
        raw.push({
          file: relPath,
          line: lineNumberAt(lineStarts, getTokenPosOfNode(fn, sourceFile)),
          name: next.join("."),
          score: scoreFunctionBody(fn),
        })
        node.forEachChild((child) => visit(child, next))
        return
      }
    }
    node.forEachChild((child) => visit(child, scope))
  }

  visit(sourceFile, [])
  const seen = new Map<string, number>()
  return raw.map((item) => {
    const base = `${item.file}::${item.name}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { ...item, key: count === 1 ? base : `${base}#${count}` }
  })
}

export async function analyzeFiles(files: readonly string[], cwd = process.cwd()): Promise<FunctionComplexity[]> {
  if (files.length === 0) return []
  const absFiles = files.map((file) => resolve(cwd, file))
  const api = new API({ cwd })
  try {
    const snapshot = await api.updateSnapshot({ openFiles: absFiles })
    const results: FunctionComplexity[] = []
    for (let i = 0; i < absFiles.length; i += 1) {
      const project = await snapshot.getDefaultProjectForFile(absFiles[i])
      const sourceFile = await project?.program.getSourceFile(absFiles[i])
      if (!sourceFile) throw new Error(`Failed to parse source file: ${files[i]}`)
      results.push(...analyzeSourceFile(sourceFile, toPosix(files[i])))
    }
    return results
  } finally {
    await api.close()
  }
}

export function evaluateComplexity(
  functions: readonly FunctionComplexity[],
  baseline: ComplexityBaseline,
  checkedFiles: number,
): ComplexityReport {
  const violations: ComplexityViolation[] = []
  const byKey = new Map<string, FunctionComplexity>()
  for (const fn of functions) {
    byKey.set(fn.key, fn)
    if (fn.score <= baseline.threshold) continue
    const allowed = baseline.entries[fn.key]
    if (allowed === undefined) violations.push({ fn, limit: baseline.threshold, reason: "new" })
    else if (fn.score > allowed) violations.push({ fn, limit: allowed, reason: "regressed" })
  }
  const stale: StaleBaselineEntry[] = []
  for (const [key, allowed] of Object.entries(baseline.entries)) {
    const fn = byKey.get(key)
    if (!fn) stale.push({ key, baseline: allowed, reason: "deleted" })
    else if (fn.score <= baseline.threshold)
      stale.push({ key, baseline: allowed, score: fn.score, fn, reason: "resolved" })
    else if (fn.score < allowed) stale.push({ key, baseline: allowed, score: fn.score, fn, reason: "improved" })
  }
  violations.sort((a, b) => b.fn.score - a.fn.score || a.fn.file.localeCompare(b.fn.file) || a.fn.line - b.fn.line)
  stale.sort((a, b) => a.key.localeCompare(b.key))
  return { threshold: baseline.threshold, checkedFiles, checkedFunctions: functions.length, violations, stale }
}

export function buildBaseline(
  functions: readonly FunctionComplexity[],
  threshold = DEFAULT_THRESHOLD,
): ComplexityBaseline {
  const entries = Object.fromEntries(
    functions
      .filter((fn) => fn.score > threshold)
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((fn) => [fn.key, fn.score]),
  )
  return { threshold, entries }
}

export function loadBaseline(path: string): ComplexityBaseline {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ComplexityBaseline>
  if (typeof parsed.threshold !== "number" || !parsed.entries || typeof parsed.entries !== "object") {
    throw new Error(`Invalid complexity baseline: ${path}`)
  }
  return { threshold: parsed.threshold, entries: parsed.entries }
}

function formatStaleEntry(entry: StaleBaselineEntry, threshold: number): string {
  if (!entry.fn) return `  ${entry.key}  deleted (remove baseline ${entry.baseline})`
  const loc = `${entry.fn.file}:${entry.fn.line}  ${entry.fn.name}`
  if (entry.reason === "resolved") {
    return `  ${loc}  complexity ${entry.score} <= threshold ${threshold} (remove baseline ${entry.baseline})`
  }
  return `  ${loc}  complexity ${entry.score} < baseline ${entry.baseline} (tighten baseline)`
}

export function formatReport(report: ComplexityReport): string {
  if (report.violations.length === 0 && report.stale.length === 0) {
    return `Complexity check passed: ${report.checkedFunctions} functions across ${report.checkedFiles} files (threshold ${report.threshold}).`
  }
  const sections: string[] = []
  if (report.violations.length > 0) {
    const rows = report.violations.map(({ fn, limit, reason }) => {
      const label = reason === "regressed" ? `baseline ${limit}` : `limit ${limit}`
      return `  ${fn.file}:${fn.line}  ${fn.name}  complexity ${fn.score} > ${label} (${reason})`
    })
    sections.push(
      [
        `Complexity check failed: ${report.violations.length} violation(s) (threshold ${report.threshold}):`,
        ...rows,
      ].join("\n"),
    )
  }
  if (report.stale.length > 0) {
    const rows = report.stale.map((entry) => formatStaleEntry(entry, report.threshold))
    sections.push(
      [
        `Complexity baseline is stale: ${report.stale.length} entry/entries out of date (run \`bun scripts/complexity-check.ts --update-baseline\`):`,
        ...rows,
      ].join("\n"),
    )
  }
  return sections.join("\n")
}

export async function runCli(
  argv: readonly string[],
  cwd = process.cwd(),
  io: { log: (message: string) => void; error: (message: string) => void } = console,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      baseline: { type: "string", default: DEFAULT_BASELINE_PATH },
      threshold: { type: "string" },
      "update-baseline": { type: "boolean", default: false },
    },
  })
  const thresholdOverride = values.threshold === undefined ? undefined : Number(values.threshold)
  const files = collectSourceFiles(positionals.length > 0 ? positionals : [...DEFAULT_DIRS], cwd)
  const functions = await analyzeFiles(files, cwd)
  const baselineAbs = resolve(cwd, values.baseline)

  if (values["update-baseline"]) {
    const threshold = thresholdOverride ?? DEFAULT_THRESHOLD
    const baseline = buildBaseline(functions, threshold)
    writeFileSync(baselineAbs, `${JSON.stringify(baseline, null, 2)}\n`)
    io.log(
      `Updated ${values.baseline}: ${Object.keys(baseline.entries).length} baselined function(s) above ${threshold}.`,
    )
    return 0
  }

  const baseline = existsSync(baselineAbs)
    ? loadBaseline(baselineAbs)
    : { threshold: thresholdOverride ?? DEFAULT_THRESHOLD, entries: {} }
  if (thresholdOverride !== undefined) baseline.threshold = thresholdOverride
  const report = evaluateComplexity(functions, baseline, files.length)
  if (report.violations.length > 0 || report.stale.length > 0) {
    io.error(formatReport(report))
    return 1
  }
  io.log(formatReport(report))
  return 0
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)))
}
