import { test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { actions, command, settle, setup } from "./support/summary-ot-model.ts"

const scenarios = {
  "keeps each write once across lost replies and Send": actions,
  "preserves the commit floor across opens": actions.filter((a) =>
    ["peer", "snapshot", "type", "commit", "mutate", "reset", "ack"].includes(a),
  ),
  "rolls over each confirmed write once": actions.filter(
    (a) => !["mismatch", "mutate", "peer", "snapshot"].includes(a),
  ),
  "carries unsaved typing after a late stale reply": actions.filter((a) =>
    ["peer", "type", "commit", "unknown", "ack"].includes(a),
  ),
}
for (const [name, choices] of Object.entries(scenarios))
  test(`OT model ${name}`, () => {
    const seed = 85032
    const numRuns = 500
    const maxCommands = 100
    const forms = ["edit", "wire", "copy"] as const
    if (process.env.FAST_CHECK === "1") {
      const fc = require("fast-check")
      const step = fc
        .tuple(fc.constantFrom(...choices), fc.integer({ min: 0, max: 1 }), fc.constantFrom(...forms))
        .map((args: Parameters<typeof command>) => command(...args))
      const sequences = fc.commands([step], { maxCommands, size: "max" })
      fc.assert(
        fc.property(sequences, (steps: ReturnType<typeof command>[]) => {
          const state = setup()
          fc.modelRun(() => state, steps)
          settle(state)
        }),
        { seed, numRuns, includeErrorInReport: true },
      )
      return
    }
    return hegel.test(
      (tc) => {
        const state = setup()
        const steps = tc.draw(gs.integers({ minValue: 1, maxValue: maxCommands }))
        for (let n = 0; n < steps; n++) {
          const step = command(
            tc.draw(gs.sampledFrom([...choices])),
            tc.draw(gs.sampledFrom([0, 1])),
            tc.draw(gs.sampledFrom([...forms])),
          )
          if (step.check(state.model)) step.run(state.model, state.real)
        }
        settle(state)
      },
      { seed, testCases: numRuns },
    )
  }, 30000)
