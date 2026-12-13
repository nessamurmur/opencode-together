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
    const request = { ...edit, ...seat, draftID, version }
    const summary = (await rpc.update(request, options)) as SummaryAck
    if (
      typeof summary?.memberID === "string" &&
      summary.draftID === draftID &&
      summary.memberID === request.memberID &&
      summary.seq === request.seq &&
      Number.isSafeInteger(summary.seq) &&
      summary.seq >= 0
    ) {
      const { committedVersion } = summary
      const { expectedVersion } = request
      if (typeof committedVersion === "number" && Number.isInteger(committedVersion) && committedVersion >= 0)
        return { status: "acknowledged", summary } as const
      if (committedVersion === null && expectedVersion !== undefined && expectedVersion !== summary.version)
        return { status: "condition_failed", summary } as const
    }
    throw { type: "unrecognized_server", message: "The server did not confirm this summary edit" }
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
