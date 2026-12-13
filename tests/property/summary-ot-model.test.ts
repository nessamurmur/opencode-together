import { test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { deliveries, delivery, start } from "./support/summary-ot-delivery.ts"
import { actions, command, settle, setup } from "./support/summary-ot-model.ts"

const scenarios = {
  "keeps each write once across lost replies and Send": actions,
  "preserves the commit floor across opens": actions.filter((a) =>
    ["peer", "snapshot", "type", "commit", "mutate", "reset", "ack"].includes(a),
  ),
  "rolls over each confirmed write once": actions.filter((a) => !["mutate", "peer", "snapshot"].includes(a)),
  "carries unsaved typing after a late stale reply": actions.filter((a) =>
    ["peer", "type", "commit", "unknown", "ack"].includes(a),
  ),
}
for (const [name, choices] of Object.entries(scenarios))
  test(`OT model ${name}`, () => {
    const seed = 85032
    const numRuns = 500
    const maxCommands = 100
    if (process.env.FAST_CHECK === "1") {
      const fc = require("fast-check")
      const step = fc
        .tuple(fc.constantFrom(...choices), fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: maxCommands }))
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
            tc.draw(gs.integers({ minValue: 0, maxValue: maxCommands })),
          )
          if (step.check(state.model)) step.run(state.model, state.real)
        }
        settle(state)
      },
      { seed, testCases: numRuns },
    )
  }, 30000)

for (const [name, choices] of Object.entries(deliveries))
  test(`OT delivery ${name}`, () => {
    const seed = 85032
    const numRuns = 200
    const maxCommands = 35
    const mixed = name === "mixed responses"
    const labelled = mixed || name === "optional requestID"
    if (process.env.FAST_CHECK === "1") {
      const fc = require("fast-check")
      const options = fc.record({
        sent: mixed ? fc.boolean() : fc.constant(false),
        label: labelled
          ? fc.option(fc.string({ minLength: 1, maxLength: 128 }), { nil: undefined })
          : fc.constant(undefined),
        replayed: fc.boolean(),
      })
      const step = fc
        .tuple(fc.constantFrom(...choices), fc.nat(64), options)
        .map((args: Parameters<typeof delivery>) => delivery(...args))
      fc.assert(
        fc.property(fc.commands([step], { maxCommands, size: "max" }), (steps: ReturnType<typeof delivery>[]) =>
          fc.modelRun(start, steps),
        ),
        { seed, numRuns, includeErrorInReport: true },
      )
      return
    }
    return hegel.test(
      (tc) => {
        const { model, real } = start()
        const steps = tc.draw(gs.integers({ minValue: 1, maxValue: maxCommands }))
        for (let n = 0; n < steps; n++) {
          const step = delivery(
            tc.draw(gs.sampledFrom([...choices])),
            tc.draw(gs.integers({ minValue: 0, maxValue: 64 })),
            {
              sent: mixed && tc.draw(gs.booleans()),
              label: labelled && tc.draw(gs.booleans()) ? "label" : undefined,
              replayed: tc.draw(gs.booleans()),
            },
          )
          if (step.check(model)) step.run(model, real)
        }
      },
      { seed, testCases: numRuns },
    )
  }, 30000)
