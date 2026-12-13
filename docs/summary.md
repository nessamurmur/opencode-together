# Shared summary API

Call Together's `join` method for the room. Pass the returned `memberID` and `secret` with `room` to `open`. Use the session's location for every call. The draft includes `draftID`, `version`, `text`, `editors`, and a read-only Yjs `update`.

## Edit one version

`update` accepts one range or a nonempty list of ranges. This call changes `d!og` to `!cat` in one write.

```ts
let seq = 0 // Initialize once per seat and draft.
const edit = {
  ...seat,
  draftID: draft.draftID,
  version: draft.version,
  seq: ++seq,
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
- A malformed version, invalid boundary, overlap, out-of-order range, or excess total returns `invalid_update`. OpenCode can reject malformed input or an individually oversized insert as `rpc.invalid_input` before the handler runs. A request with an `update` field returns `version_mismatch`.

The room applies all ranges together or none. When the room merges an edit on an older version, it preserves concurrent insertions. To require an unchanged draft, also set `expectedVersion` to the version you read. If that check fails, the room returns the current draft without editing it.

`send` takes the same seat, `draftID`, and optional `expectedVersion`. If Send wins the race, the room rejects the edit with `draft_sent`. If the edit wins, Send sees the entire change.

## Recover a lost reply

Keep one counter for each `memberID` and `draftID` pair. Increment it before each new write. Use a nonnegative safe integer for `seq`. Gaps are allowed. Send writes in order. If the room accepts 7 before it sees 6, it will reject 6 as expired.

If a reply gets lost, retry the same edit with the **same** `seq`, base version, condition, and ranges. A single range and a list containing that range are equivalent. The reply includes the original summary and these fields.

| Field              | Meaning                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `memberID`         | The seat that made the original write.                                                                 |
| `seq`              | The sequence number of the original write.                                                             |
| `requestID`        | Optional label of 1 to 128 characters. A retry returns the original label even if you change it.       |
| `committedVersion` | The number of edits after this write. A no-op keeps it. A failed `expectedVersion` check gives `null`. |
| `replayed`         | `false` on the first reply and `true` on a retry.                                                      |

The room keeps the highest accepted `seq` per seat and the newest 64 sequenced replies across the draft. No-ops and failed conditions count. Retries do not move the window. The room checks retries before the base version or Send. Replay and conflict checks require the original request hash in memory. Without it, the room returns `request_expired`.

| Request                                                          | Result                                                                     |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Retained `seq`, same edit                                        | Replay the original reply, even after another edit or Send.                |
| Retained `seq`, different base, condition, or ranges             | `request_id_conflict`.                                                     |
| Evicted or skipped `seq` at or below the highest accepted number | `request_expired`, even if you change the edit or use the current version. |
| Higher `seq`, known base below the horizon                       | `stale_base`. The room rejected the edit.                                  |

None of these requests changes the draft. Send rejects new writes with `draft_sent`. Opening the next draft resets the counters, reply window, and horizon. Requests for the previous draft then return `draft_sent`.

## Which versions the room accepts

The horizon is the oldest base allowed for a new sequenced write. The room uses the later of two limits on save and on successful reload. A base can be at most 64 edits behind the current version and no older than the oldest retained reply. Treat version strings as opaque.

Every edit needs a base the room still has in memory. After a restart, that history starts at the current snapshot. An earlier base returns `stale_base`.

Without `seq` or `requestID`, legacy writes accept any available base and return a `Summary`. They use no reply slots. A duplicate in the live log returns the latest draft. If you supply `requestID` without `seq`, the room returns `invalid_update`.

## What happens on reload

For each draft, the room saves the plain text snapshot, edit count, seat counters and up to 64 replies. Each reply has a checksum over its full contents. The operation log and request hashes live only in memory. After a restart, catch up with a fresh snapshot. Replace the previous Yjs document with the one in the snapshot.

If decoding fails, the room keeps the readable text and version, clears replies and counters, and sets the horizon to the current version. Unknown fields, including old log and request fields, trigger this fallback. There is no migration. An old draft that stores its text only in a log opens empty.

## Resume an offline edit

On `stale_base`, read the latest draft with `snapshot`. Rebase the rejected ranges on that draft and submit them with a fresh `seq`.

On `request_expired`, check the snapshot first. The edit might have landed, missed its condition, or never arrived. Submit only the remaining changes with a fresh `seq`. Resubmitting the original edit could duplicate it.

If your seat expires or the server restarts, rejoin and check the snapshot before you resubmit anything. A new seat starts its own counter.
