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

The room applies all ranges together or none. It merges edits based on older versions and preserves concurrent insertions. To require an unchanged draft, also set `expectedVersion` to the version you read. If that check fails, the room returns the current draft without editing it.

`send` takes the same seat, `draftID`, and optional `expectedVersion`. If Send wins the race, the room rejects the edit with `draft_sent`. If the edit wins, Send sees the entire change.

## Recover a lost reply

Use a new `requestID` of 1 to 128 characters for each write. Retry the same request with the same member and draft. The reply includes the original summary and three fields.

| Field              | Meaning                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `requestID`        | The ID supplied by the writer.                                                                         |
| `committedVersion` | The version after the write. A no-op keeps the version. A failed `expectedVersion` check gives `null`. |
| `replayed`         | `false` on the first reply and `true` on a retry.                                                      |

The room tracks the last 320 accepted requests with a `requestID` across all members of the current draft. Two members can use the same ID independently. No-ops and failed `expectedVersion` checks count toward the limit. Retries do not extend it.

While the room tracks an ID, changing the base, condition, or ranges returns `request_id_conflict` and leaves the draft unchanged. A range and a list containing just that range are equivalent.

| Newer identified requests | Result of an exact retry                                                         |
| ------------------------- | -------------------------------------------------------------------------------- |
| 0 to 63                   | The room replays the original reply, even after another edit or Send.            |
| 64 to 319                 | The room keeps a fingerprint instead of the reply and returns `request_expired`. |
| 320 or more               | Only an exact retry of a logged change still returns `request_expired`.          |

After 320 newer requests with IDs, the room can accept a different edit under the old ID. Always choose a fresh ID for a new edit.

Use the replayed version for your next pending edit. After `request_expired`, call `snapshot` and check the current text before editing again. Opening a new draft clears the history. Requests for the previous draft return `draft_sent`.

Without `requestID`, the reply keeps the original `Summary` shape. A duplicate logged edit returns the latest draft. It cannot recover the original reply.
