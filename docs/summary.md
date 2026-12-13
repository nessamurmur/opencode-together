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
- An unknown version, invalid boundary, overlap, out-of-order range, or excess total returns `invalid_update`. OpenCode can reject malformed input or an individually oversized insert as `rpc.invalid_input` before the handler runs. A request with an `update` field returns `version_mismatch`.

The room applies all ranges together or none. When the room merges an edit on an older version, it preserves concurrent insertions. To require an unchanged draft, also set `expectedVersion` to the version you read. If that check fails, the room returns the current draft without editing it.

`send` takes the same seat, `draftID`, and optional `expectedVersion`. If Send wins the race, the room rejects the edit with `draft_sent`. If the edit wins, Send sees the entire change.

## Follow committed edits

Each `summary` event carries the full draft. A version-changing edit adds one `op` with the writer, optional `seq` and `requestID`, `previousVersion`, resulting `version` and effective `ranges`. All listeners receive `requestID`. Never put sensitive information in it.

Apply a live or catch-up operation only if `previousVersion` equals the version you hold. Otherwise, stop and [catch up from your last confirmed version](#catch-up-after-a-disconnect). Apply the ranges right to left in UTF-16 units, then advance to the operation's `version`. Use the opaque versions for replay. The numeric `committedVersion` counts version-changing edits.

If storage saves an edit but loses the acknowledgement, the server releases the room queue without a recovery read. The server replays the original reply while the reply is retained. Retry the same edit with the same valid seat, draft, and `seq`. After eviction, the retry returns `request_expired`.

That edit may have no live event and leave no gap in event order. The next operation's `previousVersion` reveals the miss. An idle subscriber can probe the version with `snapshot` or call `catchUp` periodically. Catch-up from the held version returns the missing operations or a snapshot.

Retries, rejected edits, missed conditions and no-ops add no operations. This change does not alter Send or editor departure.

## Catch up after a disconnect

The server provides catch-up. Clients must implement resynchronization. Each summary and presence event needs a room lifetime ID, a stream epoch and an order. OpenCode broadcasts the same `lifetime` and `order` to all listeners. The subscriber tags each event and catch-up reply with the local `epoch` of its subscription.

When a subscription closes, invalidate its epoch immediately and discard every outstanding catch-up reply. Before applying any reply, check that its subscription is still active. Never apply a reply from a closed or superseded subscription.

On any stream close, error, gap in order, epoch change, lifetime change or new draft, perform a full resync. Keep unsaved edits separate.

1. Subscribe with a fresh epoch. Buffer summary and presence events and wait for `server.connected`.
2. Call `rpc.catchUp({ ...seat, draftID, version }, { location })` with the last confirmed draft ID and version.
3. Replace the draft with the returned `summary` or apply `ops` in sequence from the version you hold. Use the returned editors and members. Record the reply's lifetime and order.
4. Process buffered and live events in order. Drop events from another lifetime or epoch. Ignore events at or below the last applied order. Check `previousVersion` before applying each operation, even when the order is consecutive. Apply newer editor snapshots even when the text version stays the same. Advance the order for each event.

The room keeps up to 64 edits in memory, including legacy writes, separate from retry replies. A failed save or lost save acknowledgement clears this history. So does a restart, a plugin reload or loss of the last seat, even before the expiry sweep. A sent or replaced draft, unknown version or missing history returns a snapshot. If the last seat expires between authentication and the roster check, the server returns a snapshot with a new lifetime, order zero, and no members or editors. After reset, replay resumes with the first new edit.

On `not_member`, rejoin first. If the room has no draft, `catchUp` returns `draft_sent`. Call `open` to start one. If a write returns `request_expired` or `stale_base`, [resync from a snapshot](#resume-an-offline-edit) before retrying.

## Recover a lost reply

Keep one counter for each `memberID` and `draftID` pair. Increment it before each new write. Use a nonnegative safe integer for `seq`. Gaps are allowed. Send writes in order. If the room accepts 7 before it sees 6, it will reject 6 as expired.

If a reply gets lost, retry while the reply is retained. Use the same valid seat, draft, `seq`, base version, condition, and ranges. A single range and a list containing that range are equivalent. The reply includes the original summary and these fields.

| Field              | Meaning                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `memberID`         | The seat that made the original write.                                                                 |
| `seq`              | The sequence number of the original write.                                                             |
| `requestID`        | Optional label of 1 to 128 characters. A retry returns the original label even if you change it.       |
| `committedVersion` | The edit log length after each write. A no-op keeps it. A failed `expectedVersion` check gives `null`. |
| `replayed`         | `false` on the first reply and `true` on a retry.                                                      |

The room saves the highest accepted `seq` per seat and the last 64 sequenced replies across the draft. No-ops and failed conditions count. Retries do not move the window. The room checks for retries before it checks the base version or whether someone sent the draft.

| Request                                                          | Result                                                                     |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Retained `seq`, same edit                                        | Replay the original reply, even after another edit or Send.                |
| Retained `seq`, different base, condition, or ranges             | `request_id_conflict`.                                                     |
| Evicted or skipped `seq` at or below the highest accepted number | `request_expired`, even if you change the edit or use the current version. |
| Higher `seq`, known base below the horizon                       | `stale_base`. The room rejected the edit.                                  |

None of these requests changes the draft. Send rejects new writes with `draft_sent`. Opening the next draft resets the counters, reply window, and horizon. Writes and Send for the previous draft then return `draft_sent`. A `catchUp` request for that draft returns the current snapshot.

## Which versions the room accepts

The horizon is the oldest base allowed for a new sequenced write. It starts at the empty version. After each eviction, it moves to the snapshot version in the oldest remaining reply. The room compares positions in the edit log. Treat version strings as opaque.

Without `seq` or `requestID`, legacy writes accept any known base and return a `Summary`. They use no reply slots. A duplicate logged edit returns the latest draft. If you supply `requestID` without `seq`, the room returns `invalid_update`.

## Resume an offline edit

On `stale_base`, read the latest draft with `snapshot`. Rebase the rejected ranges on that draft and submit them with a fresh `seq`.

On `request_expired`, check the snapshot first. The edit might have landed, missed its condition, or never arrived. Submit only the remaining changes with a fresh `seq`. Resubmitting the original edit could duplicate it.

If your seat expires or the server restarts, rejoin and check the snapshot before you resubmit anything. A new seat starts its own counter.
