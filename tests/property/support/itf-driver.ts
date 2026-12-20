import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { inspect, isDeepStrictEqual } from "node:util"

type RawItfTrace = {
  vars?: unknown
  states?: unknown
}

export type ItfStep<S> = {
  readonly traceFile: string
  readonly stepIndex: number
  readonly action: string
  readonly picks: Readonly<Record<string, unknown>>
  readonly prevModel: S | undefined
  readonly model: S
}

export type ParsedItfStep<S> = {
  readonly stepIndex: number
  readonly action: string
  readonly picks: Readonly<Record<string, unknown>>
  readonly model: S
}

export type ParsedItfTrace<S> = {
  readonly stateVar: string
  readonly steps: readonly ParsedItfStep<S>[]
}

export type ItfAdapter<S, P = unknown> = {
  readonly name: string
  readonly stateVar?: string
  init(step: ItfStep<S>): Promise<void> | void
  step(step: ItfStep<S>): Promise<void> | void
  projectModel(model: S): P
  projectCode(model: S): Promise<P> | P
  cleanup?(): Promise<void> | void
}

export type ReplaySummary = {
  readonly traces: number
  readonly steps: number
  readonly mismatches: number
}

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER)
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

export function decodeBigInt(raw: string): number {
  if (!/^-?\d+$/.test(raw)) throw new RangeError(`Invalid ITF #bigint: ${raw}`)
  const value = BigInt(raw)
  if (value < MIN_SAFE || value > MAX_SAFE) {
    throw new RangeError(`ITF #bigint out of safe integer range: ${raw}`)
  }
  return Number(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function decodeItfValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(decodeItfValue)
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 1) {
    const [key] = keys
    if (key === "#bigint") {
      if (typeof record[key] !== "string") throw new TypeError("ITF #bigint value must be a string")
      return decodeBigInt(record[key])
    }
    if (key === "#tup") {
      if (!Array.isArray(record[key])) throw new TypeError("ITF #tup value must be an array")
      return record[key].map(decodeItfValue)
    }
    if (key === "#set") {
      if (!Array.isArray(record[key])) throw new TypeError("ITF #set value must be an array")
      return new Set(record[key].map(decodeItfValue))
    }
    if (key === "#map") {
      if (!Array.isArray(record[key])) throw new TypeError("ITF #map value must be an array")
      const entries = new Map<unknown, unknown>()
      for (const pair of record[key]) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("ITF #map entry must be a [key, value] pair")
        entries.set(decodeItfValue(pair[0]), decodeItfValue(pair[1]))
      }
      return entries
    }
  }
  const out: Record<string, unknown> = {}
  for (const key of keys) out[key] = decodeItfValue(record[key])
  return out
}

export function decodePicks(raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) return {}
  const picks: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (isPlainRecord(entry) && entry.tag === "Some" && "value" in entry) {
      picks[key] = decodeItfValue(entry.value)
    } else if (!(isPlainRecord(entry) && entry.tag === "None")) {
      picks[key] = decodeItfValue(entry)
    }
  }
  return picks
}

function selectStateVar(vars: unknown, preferred?: string): string {
  if (!Array.isArray(vars) || !vars.every((v) => typeof v === "string")) {
    throw new TypeError("ITF trace is missing a string vars array")
  }
  const unique = [...new Set(vars)]
  if (preferred) {
    if (unique.includes(preferred)) return preferred
    const suffixed = unique.filter((v) => v.endsWith(`::${preferred}`))
    if (suffixed.length === 1) return suffixed[0]
    throw new Error(`ITF state variable "${preferred}" not found in vars: ${unique.join(", ")}`)
  }
  const candidates = unique.filter((v) => !v.startsWith("mbt::"))
  if (candidates.length !== 1) {
    throw new Error(`Expected exactly one non-mbt state variable, found: ${candidates.join(", ")}`)
  }
  return candidates[0]
}

export function parseItfTrace<S>(json: string, preferredStateVar?: string): ParsedItfTrace<S> {
  const raw = JSON.parse(json) as RawItfTrace
  const stateVar = selectStateVar(raw.vars, preferredStateVar)
  if (!Array.isArray(raw.states) || raw.states.length === 0) {
    throw new TypeError("ITF trace has no states")
  }
  const steps: ParsedItfStep<S>[] = raw.states.map((entry, idx) => {
    if (!isPlainRecord(entry)) throw new TypeError(`ITF state ${idx} is not an object`)
    if (!(stateVar in entry)) throw new Error(`ITF state ${idx} is missing variable "${stateVar}"`)
    const meta = isPlainRecord(entry["#meta"]) ? entry["#meta"] : undefined
    const stepIndex = typeof meta?.index === "number" ? meta.index : idx
    const action = typeof entry["mbt::actionTaken"] === "string" ? entry["mbt::actionTaken"] : idx === 0 ? "init" : ""
    const picks = decodePicks(entry["mbt::nondetPicks"])
    const model = decodeItfValue(entry[stateVar]) as S
    return { stepIndex, action, picks, model }
  })
  return { stateVar, steps }
}

function formatValue(value: unknown): string {
  return inspect(value, { depth: 8, sorted: true, compact: false, breakLength: 100 })
}

function diffFields(expected: unknown, actual: unknown): string {
  if (!isPlainRecord(expected) || !isPlainRecord(actual)) return ""
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()
  const lines: string[] = []
  for (const key of keys) {
    if (isDeepStrictEqual(expected[key], actual[key])) continue
    lines.push(
      `  field "${key}":\n    expected: ${formatValue(expected[key])}\n    actual:   ${formatValue(actual[key])}`,
    )
  }
  return lines.length ? `\nDiff:\n${lines.join("\n")}` : ""
}

export class ItfMismatchError extends Error {
  readonly traceFile: string
  readonly stepIndex: number
  readonly action: string
  readonly picks: Readonly<Record<string, unknown>>
  readonly expected: unknown
  readonly actual: unknown

  constructor(info: {
    modelName: string
    traceFile: string
    stepIndex: number
    action: string
    picks: Readonly<Record<string, unknown>>
    expected: unknown
    actual: unknown
  }) {
    const actionLabel = info.action || "<anonymous>"
    const message = [
      `[${info.modelName}] state mismatch in ${info.traceFile} at step ${info.stepIndex} (action=${actionLabel})`,
      `Picks: ${formatValue(info.picks)}`,
      `Expected (model): ${formatValue(info.expected)}`,
      `Actual (code):    ${formatValue(info.actual)}`,
      diffFields(info.expected, info.actual),
    ]
      .filter(Boolean)
      .join("\n")
    super(message)
    this.name = "ItfMismatchError"
    this.traceFile = info.traceFile
    this.stepIndex = info.stepIndex
    this.action = info.action
    this.picks = info.picks
    this.expected = info.expected
    this.actual = info.actual
  }
}

export async function replayTrace<S, P>(
  traceFile: string,
  createAdapter: () => ItfAdapter<S, P>,
): Promise<{ steps: number }> {
  const adapter = createAdapter()
  const { steps } = parseItfTrace<S>(readFileSync(traceFile, "utf8"), adapter.stateVar)
  let prevModel: S | undefined
  try {
    for (const parsed of steps) {
      const step: ItfStep<S> = {
        traceFile,
        stepIndex: parsed.stepIndex,
        action: parsed.action,
        picks: parsed.picks,
        prevModel,
        model: parsed.model,
      }
      if (parsed.stepIndex === 0) await adapter.init(step)
      else await adapter.step(step)
      const expected = adapter.projectModel(parsed.model)
      const actual = await adapter.projectCode(parsed.model)
      if (!isDeepStrictEqual(expected, actual)) {
        throw new ItfMismatchError({
          modelName: adapter.name,
          traceFile,
          stepIndex: parsed.stepIndex,
          action: parsed.action,
          picks: parsed.picks,
          expected,
          actual,
        })
      }
      prevModel = parsed.model
    }
  } finally {
    await adapter.cleanup?.()
  }
  return { steps: Math.max(0, steps.length - 1) }
}

export async function replayTraceDir<S, P>(
  dirPath: string,
  createAdapter: () => ItfAdapter<S, P>,
  filter: (file: string) => boolean = (file) => file.endsWith(".itf.json"),
): Promise<ReplaySummary> {
  const files = readdirSync(dirPath)
    .filter(filter)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  if (files.length === 0) throw new Error(`No ITF trace files found in ${dirPath}`)
  let totalSteps = 0
  for (const file of files) {
    const { steps } = await replayTrace(join(dirPath, file), createAdapter)
    totalSteps += steps
  }
  return { traces: files.length, steps: totalSteps, mismatches: 0 }
}
