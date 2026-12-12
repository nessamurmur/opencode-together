// A fake SDK client for the /summary flow. It records every prompt by session, so a test can read exactly what
// the coding session received, and which throwaway sessions were made and deleted.
import type { SummaryClient } from "../../../src/tui/summarize.ts"

export const CODING = "ses_coding"
export const LOCATION = { directory: "/work/proj" }

export type Fake = {
  /** What the summarizer model writes. */
  readonly reply?: string
  /** Where writing the summary breaks. */
  readonly fail?: "create" | "prompt" | "wait" | "empty"
  /** OpenCode's configured small model, as config.get returns it. */
  readonly small?: string | { readonly providerID: string; readonly model: string }
}

export function fakeClient({ reply = "Decisions: ship it", fail, small }: Fake = {}) {
  const prompts: { sessionID: string; text: string }[] = []
  const created: { id: string; input: Record<string, unknown> }[] = []
  const removed: string[] = []
  const client = {
    // Lowest priority first, as OpenCode returns them; a decoy below the real small model catches a reversed order.
    config: {
      get: async (input: { location?: { directory?: string } }) =>
        input.location?.directory !== LOCATION.directory
          ? []
          : [
              ...(small === undefined
                ? []
                : [
                    {
                      type: "document",
                      info: { agents: { title: { model: { providerID: "decoy", model: "global" } } } },
                    },
                    { type: "document", info: { agents: { title: { model: small } } } },
                  ]),
              { type: "directory", path: LOCATION.directory },
            ],
    },
    session: {
      create: async (input: Record<string, unknown>) => {
        if (fail === "create") throw { type: "provider", message: "No such provider" }
        const id = `ses_scratch${created.length + 1}`
        created.push({ id, input })
        return { id }
      },
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input)
        if (fail === "prompt" && input.sessionID !== CODING) throw new Error("Model unavailable")
        return {}
      },
      remove: async ({ sessionID }: { sessionID: string }) => {
        removed.push(sessionID)
      },
    },
    message: {
      // Only the summarizer's own session has the summary; any other session answers with the coding agent's reply.
      list: async ({ sessionID }: { sessionID: string }) => ({
        data: [
          !created.some((c) => c.id === sessionID)
            ? { type: "assistant", content: [{ type: "text", text: "the coding agent's last answer" }] }
            : fail === "empty"
              ? { type: "assistant", content: [], error: { type: "api", message: "Rate limited" } }
              : {
                  type: "assistant",
                  content: [
                    { type: "reasoning", text: "thinking about the chat" },
                    { type: "text", text: reply },
                  ],
                },
        ],
        cursor: {},
      }),
    },
    experimental: {
      session: {
        wait: async () => {
          if (fail === "wait") throw new Error("Session failed")
        },
      },
    },
  } as unknown as SummaryClient
  return {
    client,
    prompts,
    created,
    removed,
    toCoding: () => prompts.filter((prompt) => prompt.sessionID === CODING).map((prompt) => prompt.text),
  }
}
