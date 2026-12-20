import { type ItfAdapter, type ItfStep, type ReplaySummary, replayTraceDir } from "./itf-driver.ts"
import { createLifetimeAdapter, type LifetimeState } from "./itf-lifetime.ts"
import { createLifetimeOwnerAdapter, type LifetimeOwnerState } from "./itf-lifetime-owner.ts"
import { createLifetimeQueueAdapter, type LifetimeQueueState } from "./itf-lifetime-queue.ts"
import { createRetryEvidenceAdapter } from "./itf-retry-evidence.ts"
import { createSendDeliveryAdapter } from "./itf-send-delivery.ts"
import { createSummaryDraftAdapter } from "./itf-summary-draft.ts"

// A witness names a scenario some replayed trace must reach, so the replay keeps covering it.
type Witness<S> = { readonly name: string; seen(steps: readonly ItfStep<S>[]): boolean }

const at = <S>(steps: readonly ItfStep<S>[], test: (step: ItfStep<S>, prev: S) => boolean) =>
  steps.findIndex((step) => step.prevModel !== undefined && test(step, step.prevModel))
const then = <S>(steps: readonly ItfStep<S>[], ...tests: ((step: ItfStep<S>, prev: S) => boolean)[]) => {
  let rest = steps
  for (const test of tests) {
    const i = at(rest, test)
    if (i < 0) return false
    rest = rest.slice(i + 1)
  }
  return true
}
const once = <S>(name: string, test: (step: ItfStep<S>, prev: S) => boolean): Witness<S> => ({
  name,
  seen: (steps) => at(steps, test) >= 0,
})

const lifetimeWitnesses: Witness<LifetimeState>[] = [
  once("a copy loads while a committed save is uncached", (s, p) => s.action === "LoadCopy" && p.cache === "uncached"),
  once("reload during a held save", (s, p) => s.action === "Reload" && p.saving !== 0),
  once(
    "reload while an edit waits for its reply",
    (s, p) => s.action === "Reload" && p.method === "edit" && ["queued", "loading", "roster"].includes(p.phase),
  ),
  once("the room empties and refills before its presence", (s, p) => s.action === "Join" && !p.seats.size && p.pending),
  once("an idle room forgets its empty cursor", (s) => s.action === "ForgetIdle"),
  once("expiry between presence and the join snapshot", (s, p) => s.action === "Expire" && p.joining.stage === "reply"),
  once(
    "a queued catch-up replies after the roster empties",
    (s, p) => s.action === "EmitReply" && p.method === "catchUp" && p.seats.size === 0,
  ),
  once(
    "a save commits silently after its lifetime ends",
    (s, p) => s.action === "Step" && p.cache === "restored" && p.saving !== p.life,
  ),
]

type Owner = (step: ItfStep<LifetimeOwnerState>, prev: LifetimeOwnerState) => boolean
const copy =
  (action: string, c: string): Owner =>
  (s) =>
    s.action === action && s.picks.c === c
const ownerWitnesses: Witness<LifetimeOwnerState>[] = [
  {
    name: "a foreign sweep after home reloads is announced by home",
    seen: (steps) =>
      then(steps, copy("Setup", "home"), copy("Sweep", "other"), (s) => s.action === "Announce" && s.model.out.occ),
  },
  {
    name: "a sweep while home is down announces nothing, then home catches up",
    seen: (steps) =>
      then(
        steps,
        (s, p) => copy("Sweep", "other")(s, p) && !p.up.has("home") && s.model.job === "none",
        copy("Setup", "home"),
        (s) => s.action === "CatchUp",
      ),
  },
  {
    name: "expiring one of two editors emits presence, then the editor summary",
    seen: (steps) =>
      then(
        steps,
        (s, p) => s.action === "Expire" && p.seated === 2 && s.model.seated === 1,
        (s) => s.action === "Announce" && s.model.out.occ,
        (s) => s.action === "Cleanup" && s.model.out.occ,
      ),
  },
  once(
    "a held save is released after the other copy stops",
    (s, p) => s.action === "ReleaseSave" && !p.up.has("other"),
  ),
]

const queueWitnesses: Witness<LifetimeQueueState>[] = [
  once("a sweep after the empty snapshot drains starts a fresh lifetime", (s) => {
    return s.action === "Sweep" && s.model.dropped !== 0 && !s.model.kept
  }),
  once("a join clears the queue tail's cursor", (s, p) => s.action === "Join" && p.tailCur !== 0),
  once("two jobs wait in the room queue", (s) => s.model.q === 2),
]

type Tally = { actions: number; long: number; seen: Map<string, number> }

// Count the steps that are not stutters, and the traces that reach each witness.
function witnessed<S, P>(create: () => ItfAdapter<S, P>, witnesses: readonly Witness<S>[], tally: Tally) {
  return (): ItfAdapter<S, P> => {
    const adapter = create()
    const steps: ItfStep<S>[] = []
    return {
      ...adapter,
      step(step) {
        steps.push(step)
        return adapter.step(step)
      },
      async cleanup() {
        await adapter.cleanup?.()
        const actions = steps.filter((step) => step.action !== "").length
        tally.actions += actions
        if (actions >= 10) tally.long++
        for (const w of witnesses) if (w.seen(steps)) tally.seen.set(w.name, (tally.seen.get(w.name) ?? 0) + 1)
      },
    }
  }
}

type Report = { summary: ReplaySummary; notes: string[]; ok: boolean }

const plain = async (summary: Promise<ReplaySummary>): Promise<Report> => ({
  summary: await summary,
  notes: [],
  ok: true,
})

async function lifetime<S, P>(dir: string, create: () => ItfAdapter<S, P>, witnesses: readonly Witness<S>[]) {
  const tally: Tally = { actions: 0, long: 0, seen: new Map() }
  const summary = await replayTraceDir(dir, witnessed(create, witnesses, tally))
  const counts = witnesses.map((w) => [w.name, tally.seen.get(w.name) ?? 0] as const)
  const notes = [
    `  ${tally.actions} non-stutter actions; ${tally.long} traces with at least 10.`,
    ...counts.map(([name, count]) => `  ${count ? "ok" : "MISSING"}: ${name} (${count} traces)`),
  ]
  return { summary, notes, ok: counts.every(([, count]) => count > 0) }
}

const runners = {
  SendDelivery: (dir: string) => plain(replayTraceDir(dir, () => createSendDeliveryAdapter())),
  RetryEvidence12: (dir: string) =>
    plain(
      replayTraceDir(dir, () => createRetryEvidenceAdapter({ name: "RetryEvidence12", recordCap: 1, replyCap: 2 })),
    ),
  RetryEvidence21: (dir: string) =>
    plain(
      replayTraceDir(dir, () => createRetryEvidenceAdapter({ name: "RetryEvidence21", recordCap: 2, replyCap: 1 })),
    ),
  SummaryDraft: (dir: string) => plain(replayTraceDir(dir, () => createSummaryDraftAdapter())),
  Lifetime: (dir: string) => lifetime(dir, createLifetimeAdapter, lifetimeWitnesses),
  LifetimeOwner: (dir: string) => lifetime(dir, createLifetimeOwnerAdapter, ownerWitnesses),
  LifetimeQueue: (dir: string) => lifetime(dir, createLifetimeQueueAdapter, queueWitnesses),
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
  const { summary, notes, ok } = await runners[name](dir)
  console.log(`${name}: ${summary.traces} traces, ${summary.steps} steps replayed, ${summary.mismatches} mismatches.`)
  for (const note of notes) console.log(note)
  if (!ok) process.exit(1)
}

if (import.meta.main) {
  await main()
}
