import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { parseSkill } from "../../src/bots/skills.ts"

const name = gs.text({ alphabet: "abc", minSize: 1, maxSize: 12 })

test("the SKILL.md name must match the folder", () =>
  hegel.test((tc) => {
    const folder = tc.draw(name, "folder")
    const declared = tc.draw(name, "declared")
    const text = `---\nname: ${declared}\ndescription: d\n---\nx`
    if (declared === folder) expect(parseSkill(folder, text).name).toBe(folder)
    else expect(() => parseSkill(folder, text)).toThrow("match")
  }))

test("quoted skill metadata round trips and Markdown separators stay in the body", () =>
  hegel.test((tc) => {
    const folder = tc.draw(name, "name")
    const eol = tc.draw(gs.sampledFrom(["\n", "\r\n"]), "eol")
    const description = `Train: ${tc.draw(gs.text({ categories: ["L", "N"], maxSize: 15 }), "suffix")} #1`
    const body = ["Read.", "---", tc.draw(gs.text({ maxSize: 10 }), "body")].join(eol)
    const text = ["---", `name: ${folder}`, `description: ${JSON.stringify(description)}`, "---", body].join(eol)
    expect(parseSkill(folder, text)).toEqual({ name: folder, description, body })
  }))

test("the SKILL.md cap counts encoded bytes across the whole file", () =>
  hegel.test((tc) => {
    const bytes = tc.draw(gs.integers({ minValue: 8180, maxValue: 8204 }), "bytes")
    const header = "---\nname: a\ndescription: d\n---\n"
    const symbol = tc.draw(gs.sampledFrom(["🦊", "日", "é", "a"]), "symbol")
    const prefix = symbol.repeat(1000)
    const body = prefix + "x".repeat(bytes - Buffer.byteLength(header + prefix))
    if (bytes > 8192) expect(() => parseSkill("a", header + body)).toThrow("8192")
    else expect(parseSkill("a", header + body).body).toBe(body)
  }))
