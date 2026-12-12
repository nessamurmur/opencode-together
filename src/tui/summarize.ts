// /summary without the UI: a throwaway session writes the summary, a person edits it, and only `forAgent`'s
// message reaches the coding session. No Solid, so a fake client can drive the whole flow in a test.
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import type { LocationRef, OpenCodeClient, SessionInfo } from "@opencode/client"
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
  readonly server?: Pick<Client["server"], "info">
  readonly session: Pick<Client["session"], "create" | "prompt" | "remove" | "list" | "active">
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

const SUMMARY_TITLE = "Room summary (temporary)"

function writerDirectory() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "opencode-together", "summaries")
}

function exited(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

// session.active() is local to one server. The shared database records when the owner went idle.
async function abandoned({ id, time }: SessionInfo) {
  if (!/^ses_[0-9a-f-]{36}$/.test(id)) return false
  const marker = await readFile(join(writerDirectory(), id), "utf8").catch(() => "")
  const pids = /^(\d+)(?: (\d+))?$/.exec(marker)
  if (!pids || !exited(Number(pids[1]))) return false
  return (time.idle !== undefined && time.busy !== undefined && time.idle > time.busy) || exited(Number(pids[2]))
}

async function removeSummary(session: SummaryClient["session"], sessionID: string, marker: string) {
  await session.remove({ sessionID })
  rmSync(marker, { force: true })
}

async function cleanUpSummaries(session: SummaryClient["session"], directory: string) {
  let cursor: string | undefined
  do {
    const page = await session.list({ directory, search: SUMMARY_TITLE, cursor })
    const leftovers = page.data.filter((item) => item.metadata?.["together.summary"] === item.id)
    if (leftovers.length) {
      const active = await session.active()
      for (const item of leftovers) {
        if (!active[item.id] && (await abandoned(item)))
          await removeSummary(session, item.id, join(writerDirectory(), item.id)).catch(() => undefined)
      }
    }
    cursor = page.cursor.next ?? undefined
  } while (cursor)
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
// and nowhere else.
export async function writeSummary({
  client,
  location,
  lines,
  option,
  sessionModel,
}: Omit<SummaryOptions, "sessionID" | "from" | "edit">): Promise<string> {
  const model = pickModel(option, await smallModel(client, location), sessionModel)
  await cleanUpSummaries(client.session, location.directory).catch(() => undefined)
  const id = `ses_${crypto.randomUUID()}`
  const marker = join(writerDirectory(), id)
  const server = await client.server?.info().catch(() => undefined)
  const owner = server?.hostname === hostname() && !exited(server.pid) ? server.pid : 0
  mkdirSync(writerDirectory(), { recursive: true, mode: 0o700 })
  writeFileSync(marker, `${process.pid} ${owner}`, { flag: "wx", mode: 0o600 })
  const scratch = await client.session
    .create({
      id,
      metadata: { "together.summary": id },
      location: { directory: location.directory },
      title: SUMMARY_TITLE,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      ...(model ? { model } : {}),
    })
    .catch((error) => {
      rmSync(marker, { force: true })
      throw error
    })
  let finished = false
  try {
    await client.session.prompt({ sessionID: scratch.id, text: summaryPrompt(lines) })
    await client.experimental.session.wait({ sessionID: scratch.id })
    finished = true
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
    const busy =
      !finished &&
      (await client.session
        .active?.()
        .then((runs) => runs[scratch.id])
        .catch(() => true))
    if (!busy) await removeSummary(client.session, scratch.id, marker).catch(() => undefined)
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
