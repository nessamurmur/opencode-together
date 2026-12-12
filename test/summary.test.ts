import { describe, expect, test } from "bun:test"
import { forAgent, parseModel, summaryPrompt } from "../src/summary.ts"
import { summarize } from "../src/tui/summarize.ts"
import { CODING, type Fake, fakeClient, LOCATION } from "../tests/property/support/summary.ts"

const CHAT = [
  { name: "Ana", text: "Let's move the retry loop into client.ts" },
  { name: "Sam", text: "Agreed. Off topic: I have a doctor's appointment on Friday" },
  { name: "Ana", text: "Next step: write the test first" },
]

function run(fake: Fake, edit: (draft: string) => Promise<string | undefined>, models: Partial<Model> = {}) {
  const harness = fakeClient(fake)
  const outcome = summarize({
    client: harness.client,
    sessionID: CODING,
    location: LOCATION,
    from: "Ana",
    lines: CHAT,
    edit,
    ...models,
  })
  return { ...harness, outcome }
}
type Model = { option: unknown; sessionModel: { providerID: string; id: string } }

describe("what reaches the coding session", () => {
  test("after submit: exactly one message, the header and the edited text, with nothing the person deleted", async () => {
    // The model's draft repeats a line from the chat; the person deletes it before sending.
    const draft = "Decisions: move the retry loop into client.ts\nSam has a doctor's appointment on Friday"
    const edited = "Decisions: move the retry loop into client.ts\nNext step: write the test first"
    let shown: string | undefined
    const { outcome, toCoding, prompts } = run({ reply: draft }, async (text) => {
      shown = text
      return edited
    })

    expect(await outcome).toEqual({ kind: "summarized", from: "Ana", edited })
    expect(shown).toBe(draft)
    expect(toCoding()).toEqual([`Room summary from Ana\n${edited}`])
    // The chat went to the summarizer, so its absence from the coding session is not an accident of the fake.
    expect(prompts.some((prompt) => prompt.sessionID !== CODING && prompt.text.includes("doctor"))).toBe(true)
    for (const line of CHAT.filter((line) => !edited.includes(line.text))) {
      expect(toCoding()[0]).not.toContain(line.text)
    }
    expect(toCoding()[0]).not.toContain("doctor")
  })

  test("after cancel: nothing at all", async () => {
    const { outcome, toCoding } = run({}, async () => undefined)
    expect(await outcome).toEqual({ kind: "cancelled" })
    expect(toCoding()).toEqual([])
  })

  test("an edit emptied to whitespace counts as cancel", async () => {
    const { outcome, toCoding } = run({}, async () => "  \n ")
    expect(await outcome).toEqual({ kind: "cancelled" })
    expect(toCoding()).toEqual([])
  })

  for (const fail of ["create", "prompt", "wait", "empty"] as const) {
    test(`when writing the summary fails (${fail}): nothing is sent and no dialog opens`, async () => {
      let opened = false
      const { outcome, toCoding } = run({ fail }, async () => {
        opened = true
        return "anything"
      })
      expect((await outcome).kind).toBe("failed")
      expect(opened).toBe(false)
      expect(toCoding()).toEqual([])
    })
  }

  test("a failure says why", async () => {
    expect(await run({ fail: "empty" }, async () => "x").outcome).toEqual({ kind: "failed", reason: "Rate limited" })
  })
})

describe("the summarizer's own session", () => {
  const cases: [string, Fake, (draft: string) => Promise<string | undefined>][] = [
    ["submit", {}, async () => "edited"],
    ["cancel", {}, async () => undefined],
    ["model failure", { fail: "prompt" }, async () => "edited"],
    ["empty reply", { fail: "empty" }, async () => "edited"],
  ]
  for (const [name, fake, edit] of cases) {
    test(`is not the coding session, gets the chat, and is deleted (${name})`, async () => {
      const { outcome, created, removed, prompts } = run(fake, edit)
      await outcome
      expect(created).toHaveLength(1)
      const scratch = created[0]?.id
      expect(scratch).not.toBe(CODING)
      const summarizerPrompts = prompts.filter((prompt) => prompt.sessionID === scratch)
      expect(summarizerPrompts).toHaveLength(1)
      expect(summarizerPrompts[0]?.text).toBe(summaryPrompt(CHAT))
      expect(removed).toEqual([scratch as string])
    })
  }

  test("is titled so it can be told apart from the palette command", async () => {
    const { outcome, created } = run({}, async () => undefined)
    await outcome
    expect(created[0]?.input.title).toBe("Room summary (temporary)")
  })

  test("has every tool denied", async () => {
    const { outcome, created } = run({}, async () => undefined)
    await outcome
    expect(created[0]?.input.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
  })
})

describe("which model writes the summary", () => {
  const session = { providerID: "anthropic", id: "claude-coding" }
  const modelFor = async (fake: Fake, models: Partial<Model>) => {
    const { outcome, created } = run(fake, async () => undefined, models)
    await outcome
    return created[0]?.input.model
  }

  test("summaryModel when set", async () => {
    expect(
      await modelFor({ small: "ollama/llama3.2" }, { option: "openrouter/openai/gpt-5-mini", sessionModel: session }),
    ).toEqual({
      providerID: "openrouter",
      id: "openai/gpt-5-mini",
    })
  })

  test("the small model when summaryModel is not set", async () => {
    expect(await modelFor({ small: { providerID: "ollama", model: "llama3.2" } }, { sessionModel: session })).toEqual({
      providerID: "ollama",
      id: "llama3.2",
    })
    expect(await modelFor({ small: "ollama/llama3.2" }, { sessionModel: session })).toEqual({
      providerID: "ollama",
      id: "llama3.2",
    })
  })

  test("the coding session's model when neither is set", async () => {
    expect(await modelFor({}, { sessionModel: session })).toEqual(session)
  })

  test("OpenCode's default when there is no model at all", async () => {
    expect(await modelFor({}, {})).toBeUndefined()
  })

  test("a summaryModel that is not provider/model stops before any session is made", async () => {
    const { outcome, created, toCoding } = run({}, async () => "edited", { option: "llama3.2", sessionModel: session })
    expect(await outcome).toEqual({
      kind: "failed",
      reason: "Set summaryModel as provider/model, for example ollama/llama3.2.",
    })
    expect(created).toEqual([])
    expect(toCoding()).toEqual([])
  })
})

test("the prompt holds each sender and message and asks for decisions, open questions and next step", () => {
  const prompt = summaryPrompt(CHAT)
  for (const line of CHAT) expect(prompt).toContain(`${line.name}: ${line.text}`)
  expect(prompt).toContain("Decisions, Open questions, and Next step")
})

test("only a summarized outcome makes a message", () => {
  expect(forAgent({ kind: "summarized", from: "Sam", edited: "Ship it" })).toBe("Room summary from Sam\nShip it")
  expect(forAgent({ kind: "cancelled" })).toBeUndefined()
  expect(forAgent({ kind: "failed", reason: "x" })).toBeUndefined()
})

test("parseModel splits at the first slash", () => {
  expect(parseModel("a/b/c")).toEqual({ providerID: "a", id: "b/c" })
  expect(parseModel("/b")).toBeUndefined()
  expect(parseModel("a/")).toBeUndefined()
  expect(parseModel(42)).toBeUndefined()
})
