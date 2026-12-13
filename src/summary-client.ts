import type { RpcCallOptions, RpcClient } from "@opencode/client"
import type { Credentials } from "./presence.ts"
import type { DraftChange, Snapshot, Summary, SummaryAck, Together } from "./rpc.ts"
import { rebase } from "./shared-text.ts"

export { Together } from "./rpc.ts"

type Edit = Omit<DraftChange, "version"> & { seq: number }

export async function saveSummaryEdit(
  rpc: Pick<RpcClient<typeof Together>, "update" | "snapshot">,
  seat: Credentials,
  base: Summary,
  edit: Edit,
  options?: RpcCallOptions,
) {
  const { draftID, version } = base
  try {
    const summary = (await rpc.update({ ...edit, ...seat, draftID, version }, options)) as SummaryAck
    return { status: "acknowledged", summary } as const
  } catch (error) {
    if (typeof error !== "object" || !error || !("type" in error)) throw error
    if (error.type !== "request_expired" && error.type !== "stale_base") throw error
    const { summary } = (await rpc.snapshot(seat, options)) as Snapshot
    if (!summary || summary.draftID !== draftID) throw { type: "draft_sent", message: "The draft was replaced" }
    if (error.type === "request_expired") return { status: "request_expired", summary } as const
    if (summary.sentBy) throw { type: "draft_sent", message: "The draft was sent" }
    const { seq, ...change } = edit
    const pending = { ...change, diff: rebase(base, summary, edit.diff) }
    return { status: "stale_base", summary, pending } as const
  }
}
