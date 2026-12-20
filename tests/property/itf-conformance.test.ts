import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  decodeBigInt,
  decodeItfValue,
  decodePicks,
  type ItfAdapter,
  ItfMismatchError,
  parseItfTrace,
  replayTrace,
  replayTraceDir,
} from "./support/itf-driver.ts"

describe("ITF driver decoding and replay", () => {
  test("decodeBigInt accepts safe integers and rejects unsafe or malformed strings", () => {
    expect(decodeBigInt("0")).toBe(0)
    expect(decodeBigInt("-42")).toBe(-42)
    expect(decodeBigInt(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER)
    expect(decodeBigInt(String(Number.MIN_SAFE_INTEGER))).toBe(Number.MIN_SAFE_INTEGER)
    expect(() => decodeBigInt("9007199254740992")).toThrow(RangeError)
    expect(() => decodeBigInt("-9007199254740992")).toThrow(RangeError)
    expect(() => decodeBigInt("12.3")).toThrow(RangeError)
    expect(() => decodeBigInt("abc")).toThrow(RangeError)
  })

  test("decodeItfValue decodes #bigint, #tup, #set, #map and nested records", () => {
    const raw = {
      count: { "#bigint": "3" },
      pair: { "#tup": [{ "#bigint": "1" }, "ok"] },
      members: { "#set": [{ "#bigint": "1" }, { "#bigint": "2" }] },
      scores: {
        "#map": [
          [{ "#bigint": "1" }, { "#bigint": "10" }],
          [{ "#bigint": "2" }, { "#bigint": "20" }],
        ],
      },
      variant: { tag: "PendingEdit", value: { seq: { "#bigint": "5" } } },
    }
    const decoded = decodeItfValue(raw) as {
      count: number
      pair: [number, string]
      members: Set<number>
      scores: Map<number, number>
      variant: { tag: string; value: { seq: number } }
    }
    expect(decoded.count).toBe(3)
    expect(decoded.pair).toEqual([1, "ok"])
    expect(decoded.members).toEqual(new Set([1, 2]))
    expect(decoded.scores).toEqual(
      new Map([
        [1, 10],
        [2, 20],
      ]),
    )
    expect(decoded.variant).toEqual({ tag: "PendingEdit", value: { seq: 5 } })
  })

  test("decodePicks unwraps Some values and drops None entries", () => {
    const picks = decodePicks({
      seat: { tag: "Some", value: { "#bigint": "2" } },
      lost: { tag: "Some", value: true },
      unused: { tag: "None", value: { "#tup": [] } },
    })
    expect(picks).toEqual({ seat: 2, lost: true })
  })

  test("parseItfTrace deduplicates mbt vars and parses actions, picks and states", () => {
    const json = JSON.stringify({
      vars: ["MyMod::s", "mbt::actionTaken", "mbt::nondetPicks", "mbt::actionTaken", "mbt::nondetPicks"],
      states: [
        {
          "#meta": { index: 0 },
          "MyMod::s": { value: { "#bigint": "0" } },
          "mbt::actionTaken": "init",
          "mbt::nondetPicks": { delta: { tag: "None", value: { "#tup": [] } } },
        },
        {
          "#meta": { index: 1 },
          "MyMod::s": { value: { "#bigint": "2" } },
          "mbt::actionTaken": "Add",
          "mbt::nondetPicks": { delta: { tag: "Some", value: { "#bigint": "2" } } },
        },
      ],
    })
    const parsed = parseItfTrace<{ value: number }>(json, "s")
    expect(parsed.stateVar).toBe("MyMod::s")
    expect(parsed.steps).toEqual([
      { stepIndex: 0, action: "init", picks: {}, model: { value: 0 } },
      { stepIndex: 1, action: "Add", picks: { delta: 2 }, model: { value: 2 } },
    ])
  })

  test("replayTraceDir replays passing traces and ItfMismatchError reports trace, step, action, picks and diff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "itf-driver-test-"))
    try {
      const tracePath = join(dir, "trace0.itf.json")
      writeFileSync(
        tracePath,
        JSON.stringify({
          vars: ["Counter::s", "mbt::actionTaken", "mbt::nondetPicks"],
          states: [
            { "#meta": { index: 0 }, "Counter::s": { n: { "#bigint": "0" } }, "mbt::actionTaken": "init" },
            {
              "#meta": { index: 1 },
              "Counter::s": { n: { "#bigint": "3" } },
              "mbt::actionTaken": "Inc",
              "mbt::nondetPicks": { by: { tag: "Some", value: { "#bigint": "3" } } },
            },
          ],
        }),
      )

      const goodAdapter = (): ItfAdapter<{ n: number }> => {
        let count = 0
        return {
          name: "Counter",
          stateVar: "s",
          init() {
            count = 0
          },
          step(step) {
            if (step.action === "Inc") count += step.picks.by as number
          },
          projectModel: (m) => ({ n: m.n }),
          projectCode: () => ({ n: count }),
        }
      }

      const summary = await replayTraceDir(dir, goodAdapter)
      expect(summary).toEqual({ traces: 1, steps: 1, mismatches: 0 })

      const buggyAdapter = (): ItfAdapter<{ n: number }> => {
        let count = 0
        return {
          name: "Counter",
          stateVar: "s",
          init() {
            count = 0
          },
          step() {
            count += 1
          },
          projectModel: (m) => ({ n: m.n }),
          projectCode: () => ({ n: count }),
        }
      }

      let caught: unknown
      try {
        await replayTrace(tracePath, buggyAdapter)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ItfMismatchError)
      const mismatch = caught as ItfMismatchError
      expect(mismatch.traceFile).toBe(tracePath)
      expect(mismatch.stepIndex).toBe(1)
      expect(mismatch.action).toBe("Inc")
      expect(mismatch.picks).toEqual({ by: 3 })
      expect(mismatch.expected).toEqual({ n: 3 })
      expect(mismatch.actual).toEqual({ n: 1 })
      expect(mismatch.message).toContain("step 1 (action=Inc)")
      expect(mismatch.message).toContain('field "n"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
