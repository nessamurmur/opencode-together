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

Subscribe to `rpc.events.on("summary", ...)` and filter by `room`. Every event still contains the full `summary` for clients that read snapshots. Each write that advances the version adds one `op` to that event, in commit order.

- `writer` is the room member at commit time. Match your own write by `summary.draftID`, `writer.memberID`, and `seq`. The optional `requestID` is the original label. Anyone who receives the event can see it. Legacy writes omit both `seq` and `requestID`.
- `previousVersion` identifies the text immediately before the commit. `version` equals `summary.version` after the commit. Use these opaque strings for replay. The acknowledgement's numeric `committedVersion` counts writes.
- `ranges` contains the changes the room actually made, in order. All offsets count UTF-16 units in the same preceding text. Apply the list from right to left.

For example, a writer deletes `abc` while a teammate inserts 🦊 after `a`. If the insertion commits first, the deletion applies to `a🦊bc`. Its two ranges keep the emoji intact.

```ts
const ranges = [
  { start: 0, remove: 1, insert: "" },
  { start: 3, remove: 2, insert: "" },
]
```

An event without `op` is a snapshot. Send sets `summary.sentBy` and freezes the draft. Opening the next draft resets the text and version to `""` under a new `draftID`. A change of editors, including a rename or seat expiry, refreshes `summary.editors` and leaves the text version alone. Retries, rejected writes, no-ops, and missed conditions emit no edit.

## Catch up after a disconnect

`events.on` can return before the stream connects. If you request catch-up immediately, an edit can fall between the reply and the start of live delivery.

1. Register `rpc.events.on("summary", ...)` and buffer events for your room.
2. Wait for `server.connected` from `client.event.subscribe()` on the same OpenCode client. Keep the summary listener active.
3. Call `catchUp` with the last confirmed draft ID and version, even if the version is the empty string.

```ts
const reply = await rpc.catchUp({ ...seat, draftID, version }, { location })
```

- `{ draftID, version, editors, ops }` gives every operation after your version through the returned version, oldest first. An empty list means you have the current text.
- `{ summary }` gives the current snapshot if the draft was sent or replaced, the version is unknown, or any required operation is missing. Replace your confirmed state with that snapshot. Keep unsaved edits separate.

The room keeps the last **64 version-changing writes** per live draft in memory only. Legacy edits count. This log is independent of the 64 sequenced replies. A restart clears the log. So does the last member leaving or expiring, even before the next sweep. A save that finishes later cannot restore the old log. Until another edit commits, `catchUp` returns the current snapshot even for the current version. Later edits can replay from that snapshot's version. Earlier versions still get a snapshot.

Use [`summaryReplay`](../src/client.ts) to combine the confirmed text, the reply, and the events buffered for this room.

```ts
const replay = summaryReplay(confirmed, reply, buffered)
```

Start with `replay.base` and apply `replay.ops` in order. Use `replay.editors` and `replay.sentBy` for the final editor list and Send status. If the helper returns `undefined`, keep your confirmed state, start a fresh buffer, and call `catchUp` again.

To implement the same rule in another client, apply the reply first. Let V be the resulting version.

1. If the buffer contains the operation that produced V in this draft, skip everything through that operation. Skip any earlier versions covered by the reply, including editor snapshots.
2. Starting at V, apply only operations whose preceding version is V or later in the commit chain. Each `previousVersion` must equal your current version. Advance to the operation's `version` after each edit. Never sort or compare version strings by magnitude.
3. A snapshot at your current version can refresh the editors or freeze the draft on Send. Keep the confirmed text. Ignore duplicates and never undo Send. If an event belongs to another draft or you cannot place it in the chain, repeat catch-up.

For example, you have `A` and catch-up returns the insertion of `B`. The buffer holds an editor snapshot at `A`, the same insertion of `B`, then an insertion of `C`. Keep `AB` from the reply, skip the snapshot and the duplicate edit, then apply `C` to get `ABC`.

On `not_member`, rejoin first. If the room has no draft, `catchUp` returns `draft_sent`. Call `open` to start one. If a write returns `request_expired` or `stale_base`, [resync from a snapshot](#resume-an-offline-edit) before retrying.

## Recover a lost reply

Keep one counter for each `memberID` and `draftID` pair. Increment it before each new write. Use a nonnegative safe integer for `seq`. Gaps are allowed. Send writes in order. If the room accepts 7 before it sees 6, it will reject 6 as expired.

If a reply gets lost, retry the same edit with the **same** `seq`, base version, condition, and ranges. A single range and a list containing that range are equivalent. The reply includes the original summary and these fields.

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
