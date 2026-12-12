// /summary without the UI: a throwaway session writes the summary, a person edits it, and only `forAgent`'s
// message reaches the coding session. No Solid, so a fake client can drive the whole flow in a test.
import type { LocationRef, OpenCodeClient } from "@opencode/client"
import {
  type ChatLine,
  forAgent,
  type ModelRef,
  type Outcome,
  parseModel,
  pickModel,
  summaryPrompt,
} from "../summary.ts"
import { rpcMessage } from "./seat.ts"

type Client = OpenCodeClient

/** The part of the SDK client the summary flow uses. */
export type SummaryClient = {
  readonly config: Pick<Client["config"], "get">
  readonly session: Pick<Client["session"], "create" | "prompt" | "remove">
  readonly message: Pick<Client["message"], "list">
  readonly experimental: { readonly session: Pick<Client["experimental"]["session"], "wait"> }
}

export type SummaryOptions = {
  readonly client: SummaryClient
  /** The coding session. It receives the edited summary and nothing else. */
  readonly sessionID: string
  readonly location: LocationRef
  /** Who sends the summary, for its header line. */
  readonly from: string
  readonly lines: readonly ChatLine[]
  /** The plugin's `summaryModel` option, "provider/model". */
  readonly option?: unknown
  readonly sessionModel?: ModelRef
  /** Shows the draft for editing. Resolves to the edited text, or undefined when the person cancels. */
  readonly edit: (draft: string) => Promise<string | undefined>
}

export async function summarize(options: SummaryOptions): Promise<Outcome> {
  const { client, sessionID, from, edit } = options
  let draft: string
  try {
    draft = await writeSummary(options)
  } catch (error) {
    return { kind: "failed", reason: rpcMessage(error) }
  }
  const edited = (await edit(draft))?.trim()
  const outcome: Outcome = edited ? { kind: "summarized", from, edited } : { kind: "cancelled" }
  const message = forAgent(outcome)
  if (message !== undefined) await client.session.prompt({ sessionID, text: message })
  return outcome
}

// The summarizer gets its own session with every tool denied, so the chat lands in that session's context
// and nowhere else. It is deleted as soon as the text is read, whatever happens.
export async function writeSummary({
  client,
  location,
  lines,
  option,
  sessionModel,
}: Omit<SummaryOptions, "sessionID" | "from" | "edit">): Promise<string> {
  const model = pickModel(option, await smallModel(client, location), sessionModel)
  const scratch = await client.session.create({
    location: { directory: location.directory },
    title: "Room summary (temporary)",
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
    ...(model ? { model } : {}),
  })
  try {
    await client.session.prompt({ sessionID: scratch.id, text: summaryPrompt(lines) })
    await client.experimental.session.wait({ sessionID: scratch.id })
    const { data } = await client.message.list({ sessionID: scratch.id, type: "assistant", order: "desc", limit: 1 })
    const reply = data[0]
    if (reply?.type !== "assistant")
      throw new Error("The model sent back no summary. Try again, or set a different summaryModel.")
    const text = reply.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("")
      .trim()
    if (!text)
      throw new Error(
        reply.error?.message ?? "The model sent back an empty summary. Try again, or set a different summaryModel.",
      )
    return text
  } finally {
    await client.session.remove({ sessionID: scratch.id }).catch(() => undefined)
  }
}

// OpenCode 2.5.1 reads a `small_model` setting as the title agent's model, so that is where it is.
async function smallModel(client: SummaryClient, location: LocationRef): Promise<ModelRef | undefined> {
  const entries = await client.config.get({ location: { directory: location.directory } }).catch(() => [])
  const set = entries.flatMap((entry) => {
    const model = entry.type === "document" ? entry.info.agents?.title?.model : undefined
    if (typeof model === "object") return [{ providerID: model.providerID, id: model.model }]
    const parsed = parseModel(model)
    return parsed ? [parsed] : []
  })
  return set.at(-1)
}
