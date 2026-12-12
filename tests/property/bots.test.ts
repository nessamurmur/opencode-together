import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { parseBot } from "../../src/bots/store.ts"

const text = gs.oneOf(
  gs.text({ minSize: 1, maxSize: 60, categories: ["Ll", "Lu", "Lo", "Nd", "Po", "So"] }),
  gs.sampledFrom(['Check "quotes"', "a\\b", "👩‍💻", "café", "two words"]),
)
const bot = gs.record({ id: gs.uuids({ version: 4 }), name: text, job: text })

test("a bot file preserves the ID, name and job", () =>
  hegel.test((tc) => {
    const original = tc.draw(bot, "bot")
    expect(parseBot(JSON.stringify(original))).toEqual(original)
  }))

test("an incomplete bot file or one with a malformed field is rejected", () =>
  hegel.test((tc) => {
    const original = tc.draw(bot, "bot")
    const bad = tc.draw(
      gs.sampledFrom(["", "  ", "x\n", "a\u001b", "b\u202e", "\ud800", 1, null, [], {}, undefined]),
      "field",
    )
    const json = JSON.stringify(original)
    const cut = tc.draw(gs.integers({ minValue: 0, maxValue: json.length - 1 }), "cut")
    expect(parseBot(json.slice(0, cut))).toBeUndefined()
    expect(parseBot(JSON.stringify({ ...original, id: bad }))).toBeUndefined()
    expect(parseBot(JSON.stringify({ ...original, name: bad }))).toBeUndefined()
    expect(parseBot(JSON.stringify({ ...original, job: bad }))).toBeUndefined()
    expect(parseBot(JSON.stringify({ ...original, jobs: [original.job] }))).toBeUndefined()
  }))
