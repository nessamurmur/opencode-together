// Room-chat summaries. Pure: what the summarizer model is asked, which model it is, and what the coding
// session may receive. `forAgent` is the only thing that builds a message for the coding session, and it
// only ever sees the text a person edited, never the chat.

export type ChatLine = { readonly name: string; readonly text: string }

export type ModelRef = { readonly providerID: string; readonly id: string; readonly variant?: string }

export type Outcome =
  | { readonly kind: "summarized"; readonly from: string; readonly edited: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed"; readonly reason: string }

export function summaryPrompt(lines: readonly ChatLine[]): string {
  return [
    "Summarize this chat between people working together on a coding task.",
    "Write a short, neutral summary in plain text, at most 8 lines, with three parts:",
    "Decisions, Open questions, and Next step (the one they agreed on, or none).",
    "Use only what the messages say. Do not add advice. Do not use tools.",
    "",
    "Chat:",
    ...lines.map((line) => `${line.name}: ${line.text}`),
  ].join("\n")
}

export function forAgent(outcome: Outcome): string | undefined {
  return outcome.kind === "summarized" ? `Room summary from ${outcome.from}\n${outcome.edited}` : undefined
}

/** "provider/model". The model part may hold more slashes, as OpenRouter's do. */
export function parseModel(value: unknown): ModelRef | undefined {
  if (typeof value !== "string") return undefined
  const cut = value.indexOf("/")
  return cut > 0 && cut < value.length - 1 ? { providerID: value.slice(0, cut), id: value.slice(cut + 1) } : undefined
}

/**
 * The plugin's `summaryModel` option, else OpenCode's small model, else the coding session's model. A `summaryModel`
 * that cannot be read is an error, not a fallback: someone who set it chose where the chat may go.
 */
export function pickModel(option: unknown, small: ModelRef | undefined, session: ModelRef | undefined) {
  if (option === undefined) return small ?? session
  const model = parseModel(option)
  if (!model) throw new Error("Set summaryModel as provider/model, for example ollama/llama3.2.")
  return model
}
