import { test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { actions, command, settle, setup } from "./support/summary-ot-model.ts"

test("OT model keeps each write once across lost replies and Send", () => {
  const seed = 85032
  const numRuns = 500
  const maxCommands = 100
  const forms = ["edit", "wire", "copy"] as const
  if (process.env.FAST_CHECK === "1") {
    const fc = require("fast-check")
    const step = fc
      .tuple(fc.constantFrom(...actions), fc.integer({ min: 0, max: 1 }), fc.constantFrom(...forms))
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
          tc.draw(gs.sampledFrom([...actions])),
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
