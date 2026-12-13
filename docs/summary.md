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

Each `summary` event still carries the full draft. A version-changing write adds one `op` with the writer, optional `seq` and public `requestID`, `previousVersion`, resulting `version` and effective `ranges`. Apply ranges right to left in the preceding text, in UTF-16 units. Use the opaque versions for replay. The numeric `committedVersion` counts writes.

The server emits each committed operation once while its room lifetime survives. After a lost storage acknowledgement it retries failed reads before processing the next draft request. It emits only if the saved version matches. If everyone leaves or expires first, the next reader gets a snapshot. Retries, rejected edits, missed conditions and no-ops add no operations.

Editor changes and Send publish snapshots without advancing the version. Send sets `sentBy` and freezes the draft. The next draft has a fresh `draftID` and empty text and version.

## Catch up after a disconnect

Use [`followSummary`](../src/client.ts) with the last confirmed draft. Keep unsaved edits separate. The helper waits for `server.connected` on each subscription before calling `catchUp`. Keep consuming the same stream so closure cancels even a pending reply.

```ts
const stop = new AbortController()
async function* subscribe(signal: AbortSignal) {
  for await (const event of client.event.subscribe({ signal })) {
    if (event.type === "server.connected" || event.type.startsWith("rpc.together.")) yield event
  }
}
const catchUp = (signal: AbortSignal, { draftID, version }: Pick<Summary, "draftID" | "version">) =>
  rpc.catchUp({ ...seat, draftID, version }, { location, signal }) as Promise<SummaryCatchUp>
await followSummary(room, confirmed, subscribe, catchUp, render, stop.signal) // Call stop.abort() to stop following.
```

OpenCode broadcasts one payload to all listeners. The server stamps summary and presence events and catch-up replies with `lifetime` and `order`. The helper adds a fresh local `epoch` to each subscription's events and reply. It drops other epochs and lifetimes. A close, stream error, lifetime change, new draft or gap restarts subscription and catch-up.

Both reply formats include the room's `members`. Render the returned `text`, `version`, `editors`, `members` and `sentBy` together. The helper applies `ops` in commit order or replaces the draft with `summary`. It ignores events through the reply's order, including earlier editor snapshots at the same text version. Later departures remove editors immediately.

The room keeps 64 edits in memory, including legacy writes, separate from retry replies. Restart, reusing a previous plugin's cached document or losing the last seat clears replay, even before the expiry sweep. A sent or replaced draft, unknown version or missing history returns a snapshot. After reset, replay resumes with the first new edit.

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
