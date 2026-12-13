# Shared summary API

Call Together's `join` method for the room. Pass the returned `memberID` and `secret` with `room` to `open`. Use the session's location for every call. The draft includes `draftID`, `version`, `text`, `editors`, and a read-only Yjs `update`.

## Edit one version

`update` accepts one range or a nonempty list of ranges. This call changes `d!og` to `!cat` in one write.

```ts
const edit = {
  ...seat,
  draftID: draft.draftID,
  version: draft.version,
  requestID: crypto.randomUUID(),
  diff: [
    { start: 0, remove: 1, insert: "" },
    { start: 2, remove: 2, insert: "cat" },
  ],
}
const reply = await rpc.update(edit, { location })
```

- Every range refers to the text at `version`. Replace the half-open interval `[start, start + remove)` with `insert`. Both numbers count UTF-16 code units and must be nonnegative integers. Neither boundary can split a surrogate pair.
- Each `start` must be at least the previous range's end. Adjacent ranges are valid. Insertions at the same offset appear in list order.
- All inserts together can contain up to 65,536 Unicode code points. Each string must be well formed.
- An unknown version, invalid boundary, overlap, out-of-order range, or excess total returns `invalid_update`. OpenCode can reject malformed input or an individually oversized insert as `rpc.invalid_input` before the handler runs. A request with an `update` field returns `version_mismatch`.

The room applies all ranges together or none. When the room merges an edit on an older version, it preserves concurrent insertions. To require an unchanged draft, also set `expectedVersion` to the version you read. If that check fails, the room returns the current draft without editing it.

`send` takes the same seat, `draftID`, and optional `expectedVersion`. If Send wins the race, the room rejects the edit with `draft_sent`. If the edit wins, Send sees the entire change.

## Recover a lost reply

Use a new `requestID` of 1 to 128 characters for each write. Retry the same request with the same member and draft. The reply includes the original summary and three fields.

| Field              | Meaning                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `requestID`        | The ID supplied by the writer.                                                                         |
| `committedVersion` | The version after the write. A no-op keeps the version. A failed `expectedVersion` check gives `null`. |
| `replayed`         | `false` on the first reply and `true` on a retry.                                                      |

The room saves the last 64 replies to requests with IDs across all members of the draft. No-ops and failed `expectedVersion` checks count. Retries do not move the window.

| Request                                                        | Result                                                                                    |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Exact retry within the window                                  | The room replays the original reply, even after another edit or Send.                     |
| Exact retry after eviction                                     | `request_expired`. The room processed the request. Read `snapshot` before editing again.  |
| Same member and ID with a different base, condition, or ranges | `request_id_conflict`, even after eviction. A single range equals a list with that range. |
| New ID on a known base older than the horizon                  | `stale_base`. The room rejected the edit. Rebase it on the latest snapshot.               |

None of these requests changes the draft. Send preserves retry history and rejects new writes with `draft_sent`. Opening the next draft resets the window and the horizon. Requests for the previous draft then return `draft_sent`.

## Which versions the room accepts

The room orders versions by their position in the edit log. The empty version has position zero. Version strings are opaque. The horizon starts at zero. After each eviction, it is the log position of the snapshot in the oldest remaining reply.

Every new write with a `requestID` must have a base at or above the horizon. The room checks known IDs first. A saved change has a base strictly before its commit. When its reply leaves the window, that commit is at or before the horizon. An exact retry therefore has a base below the horizon.

A no-op or a failed condition can share a version with the oldest reply. A changed request can also supply a newer base. The horizon alone cannot detect either case. For each active member, the room keeps the ID and request hash of each evicted reply in memory. This costs one entry per eviction until the member leaves, the seat expires, or the next draft opens. IDs are independent across members and drafts.

Without `requestID`, the room accepts any known base and returns a `Summary`. A duplicate logged edit returns the latest draft. These writes do not consume reply slots.

## Resume an offline edit

Keep the original draft and ranges until the room acknowledges the request. The `saveSummaryEdit` helper returns an acknowledgement as `result.summary` with status `acknowledged`. It reads `snapshot` on `stale_base` or `request_expired`. Only `stale_base` produces a pending edit. The helper preserves concurrent insertions and the original `expectedVersion` condition.

```ts
import { saveSummaryEdit } from "opencode-together/summary"

const change = { requestID: edit.requestID, diff: edit.diff }
let result = await saveSummaryEdit(rpc, seat, draft, change, { location })
if (result.status === "stale_base") {
  result = await saveSummaryEdit(rpc, seat, result.summary, result.pending, { location })
}
```

Keep the rebased request for transport retries. If the horizon moves again, repeat the same step. On `request_expired`, use `result.summary` and check the text before making another edit. The original reply could have reported a failed condition.

If your seat expires or the server restarts, rejoin and read the draft. The new member ID has separate retry history. Check whether the edit already landed before you submit it under the new ID.
