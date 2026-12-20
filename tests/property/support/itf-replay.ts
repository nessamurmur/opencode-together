import { replayTraceDir } from "./itf-driver.ts"
import { createRetryEvidenceAdapter } from "./itf-retry-evidence.ts"
import { createSendDeliveryAdapter } from "./itf-send-delivery.ts"
import { createSummaryDraftAdapter } from "./itf-summary-draft.ts"

const runners = {
  SendDelivery: (dir: string) => replayTraceDir(dir, () => createSendDeliveryAdapter()),
  RetryEvidence12: (dir: string) =>
    replayTraceDir(dir, () => createRetryEvidenceAdapter({ name: "RetryEvidence12", recordCap: 1, replyCap: 2 })),
  RetryEvidence21: (dir: string) =>
    replayTraceDir(dir, () => createRetryEvidenceAdapter({ name: "RetryEvidence21", recordCap: 2, replyCap: 1 })),
  SummaryDraft: (dir: string) => replayTraceDir(dir, () => createSummaryDraftAdapter()),
} as const

type ModelName = keyof typeof runners

async function main() {
  const [model, dir] = process.argv.slice(2)
  if (!model || !dir || !(model in runners)) {
    const valid = Object.keys(runners).join("|")
    console.error(`Usage: bun tests/property/support/itf-replay.ts <${valid}> <trace-dir>`)
    process.exit(2)
  }
  const name = model as ModelName
  const summary = await runners[name](dir)
  console.log(`${name}: ${summary.traces} traces, ${summary.steps} steps replayed, ${summary.mismatches} mismatches.`)
}

if (import.meta.main) {
  await main()
}
