# Shared summary API

Together's `join` method returns the `memberID` and `secret` that `open` accepts with `room`. The draft includes `draftID`, `version`, `text`, `editors`, and a read-only Yjs `update`.

## Editing together

In a default room, Desktop and the terminal keep your selection and queued edits as teammates type. Both editors retry a lost save reply with the same seat and sequence. If you leave the session while saving, the editor tries to finish the queue before leaving the room.

If a save is unconfirmed, reopen Summary to retry. If the retry has expired, copy your edits before leaving. The editor stops retrying because the room can no longer confirm whether it saved that edit. When you switch away and back, the same running client can restore unsaved text for that session and location if the original draft and version still match. If the draft advanced or two visits left unsaved copies, review the shared text and copy any missing edits from the recovery message. You can switch away and return again to see the copies, including saves that failed after you reopened Summary. Copy your work before restarting the client. The recovery copy lives in memory.

Press Enter to send the text you reviewed. If a teammate edits it or a paste is rejected, review the restored draft and press Enter again. If you type during Send, only the new text moves to the next draft. Undoing a change leaves the sent words out of the next draft.

If you delete or replace part of the draft during Send, the editor applies the revision to the text the room actually sent. It puts the result after any text a teammate has already written in the next draft. If the editor can no longer check what was sent, look for your revision in the recovery message. Moving or recovering edits never sends a second prompt.

Paste up to 65,536 characters at a time. Both editors keep separate pastes within the limit when retrying a save, including pastes that replace selected text.

## Opt in to the summary edit log

The log is off by default. **Send is unavailable in a logged room**, including from Desktop. Use a room where you only need to edit and copy the draft. Finish any pending Send before you switch.

If an earlier Send has no receipt, the server closes it as `delivery_unknown` on `open` without prompting again. The draft in v1 `open`, snapshot, and catch-up replies includes `sendUncertain: true`. When you open the editor or reconnect, the terminal and Desktop show **Earlier Send unconfirmed** and the saved text is read-only. Check the session before copying it elsewhere. There is no automatic resend or replacement.

If the earlier Send has a matching receipt, v1 snapshots and catch-up replies include `sentBy` for that draft. The terminal and Desktop show who sent it and lock the editor. If a late edit gets `draft_sent`, the editor moves the edit to the next draft.

Start the server with `OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS` set to a comma-separated list of exact OpenCode session IDs. For example, replace the sample ID in `OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS=ses_example opencode serve`. The plugin reads this setting at startup. Joining or reading the room can migrate its existing draft. **Keep the ID in the list on restart.** Removing it blocks access to the migrated room. It does not undo the migration.

In the terminal, open **Summary** and look for **Edit log · Send off**. If you see **Save unconfirmed**, reconnect with the same seat and press Ctrl+R. In Desktop, reopen Summary on the same seat to retry a failed save. The editor retries the original typed edit before saving later typing. If your seat changed, copy your edits before leaving. A teammate who missed the edit can press Ctrl+R in their editor to refresh, then continue typing.

Existing clients still use the v1 API. Logged draft replies include `logged: true`. Send returns `send_disabled`. A v1 catch-up can return up to 64 edits from the current draft and lifetime when the log covers the whole interval. Otherwise it returns a snapshot. A lost save acknowledgement can still leave live listeners without an event.

For durable replay, use `protocol: "v2"` on `join` and `open`. Save the returned `cursor` and pass it as `after` to `catchUp` with the same protocol and current seat credentials. A matching cursor at or above the retained floor can replay records across restarts. The room keeps 256 records. Each record advances the offset. Only edits advance the cursor's order. Check for a snapshot response when replay is unavailable.

The storage and replay rules below describe rooms with the log off unless stated otherwise.

## Session location

Call Together with the session's `location`. The plugin there handles the room's draft reads, edits, summary events and Send, even when another project runs the presence sweep. If that plugin is unavailable, requests fail before accessing draft storage. Joining also fails because the reply contains a snapshot. Open the session at its own location and rejoin.

If you move the session to another worktree, the old location stays in use while anyone holds a seat or a save or Send is pending. The server refuses draft requests and joins while the locations disagree. Have everyone close the room, let pending work finish and wait for the last seat to expire before rejoining at the new location. Each heartbeat or join attempt can extend that wait by 15 seconds.

A reload drops the live edit history. A save already in progress can still finish before the new plugin handles the next request. Check the snapshot for the saved text. A retained sequenced reply can still replay after a reload.

## Edit one version

`update` requires `room`, `memberID`, `secret`, `draftID`, `version`, and `diff`. The optional fields are `seq`, `requestID`, and `expectedVersion`. The server accepts one range or a nonempty list of ranges in `diff`.

For example, on the draft `d!og`, the server applies `[{ start: 0, remove: 1, insert: "" }, { start: 2, remove: 2, insert: "cat" }]` in one write and returns `!cat`.

- Every range refers to the text at `version`. A range replaces the half-open interval `[start, start + remove)` with `insert`. Both numbers count UTF-16 code units and must be nonnegative integers. Neither boundary can split a surrogate pair.
- Each `start` must be at least the previous range's end. Adjacent ranges are valid. Insertions at the same offset appear in list order.
- All inserts together can contain up to 65,536 Unicode code points. Each string must be well formed.
- An unknown version, invalid boundary, overlap, out-of-order range, or excess total returns `invalid_update`. OpenCode can reject malformed input or an individually oversized insert as `rpc.invalid_input` before the handler runs. A request with an `update` field returns `version_mismatch`.

The room applies all ranges together or none. When the room merges an edit on an older version, it preserves concurrent insertions. The optional `expectedVersion` condition requires the draft to match that version. If that check fails, the room returns the current draft without editing it.

`send` takes the same seat, `draftID`, and optional `expectedVersion`. If the seat expires while Send loads an unsent draft, Send returns `not_member` without prompting the session or marking the draft sent. If Send commits first, the room rejects a new edit with `draft_sent`. If the edit commits first, Send sees the entire change.

## If Send is interrupted

The room saves the sender and freezes the draft before it prompts the session. If Send fails after that save, the session may already have received the summary. The `sentBy` field identifies who pressed Send. It does not confirm delivery.

The server never prompts again for that draft, even after a restart. Retrying Send returns `draft_sent`. Check the session and copy any text you still need before calling `open`, which starts a new draft.

## Changing server versions

Unlisted rooms keep the existing storage format. If storage shows a migration, the server refuses to load or change the draft without the opt-in. Joining also fails because the join reply includes a snapshot. Restart OpenCode with a compatible release and the room listed.

Stop the whole OpenCode process when switching to or from a release without this check. Reloading the plugin can leave older code with a cached draft. Keep older releases away from rooms with a migration in progress. They can overwrite a prepared draft before the marker exists.

## Committed edits

Summary and presence events, room snapshots, and catch-up replies carry a room lifetime ID (`lifetime`) and an `order` within that lifetime. Each summary event includes the full draft. Every draft snapshot includes its `version`.

Only events in an occupied room advance the order. Reloading the room's plugin or losing the last seat starts a new lifetime. Loading another project's plugin copy preserves the room's lifetime and edit history. These rules describe one OpenCode process. The server is the only writer to storage. Several OpenCode processes at once are outside this description. If all seats expire between the presence event and the join snapshot, the snapshot has a new lifetime at order zero if the roster remains empty. Once an empty room has no queued work, a later snapshot can have a fresh ID.

Each live or replayed `op` includes the writer, the draft's `previousVersion` immediately before the edit, the resulting `version`, and the effective UTF-16 `ranges`. The operation also includes `seq` and `requestID` when supplied. Every listener can see the optional `requestID`.

Replays of committed edits add no operations. A retry after a failed save can commit without a live event. If the lifetime changes during the save, the server suppresses the old operation and excludes it from replay. Rejected edits, missed conditions, and no-ops add no operations.

If storage saves an edit but loses the acknowledgement, the server releases the room queue without a recovery read. The edit can have no live event and leave no gap in `order`. The next operation's `previousVersion` still identifies the saved version.

## Catch-up

`catchUp` requires `room`, `memberID`, `secret`, `draftID`, and `version`. The server reads the lifetime, order, roster, and operations together. For a live draft with retained history after `version`, the reply contains those operations in order, the current draft ID, version, editors, and members. Requesting the current version with retained history returns `ops: []`. If the draft exists but the history is incomplete, the reply contains a snapshot with the current members.

The room keeps up to 64 edits in memory, including legacy writes, separate from retry replies. A failed save, a lost storage acknowledgement, a reload of the plugin that owns the room, or loss of the last seat clears that history. Losing the RPC reply after storage acknowledges the save leaves the history intact.

After a restart, catch-up for an existing draft returns a snapshot until a new edit starts the replay history. A sent or replaced draft or an unknown version also yields a snapshot. If the room has no draft, the server returns `draft_sent`.

The server authenticates the caller before queuing catch-up. It checks the live roster when it assigns the reply's lifetime and order. If the roster is empty at that step, an existing draft gives a snapshot at order zero with no members or editors. Without a draft the reply is `draft_sent`. If the roster is nonempty and the caller has no seat, the server returns `not_member`.

## Retry replies

The server tracks `seq` per seat and draft. It accepts nonnegative safe integers and allows gaps. If the room accepts 7 before it sees 6, it rejects 6 as expired.

If the edit committed but the RPC reply or storage acknowledgement was lost, the server replays the original reply for the same edit, valid seat, draft, and `seq` while the reply is retained. After eviction, that retry returns `request_expired`. A single range and a list containing that range are equivalent. The reply includes the original summary and these fields.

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

The horizon is the oldest base allowed for a new sequenced write. It starts at the empty version. After each eviction, it moves to the snapshot version in the oldest remaining reply. The room compares positions in the edit log. Version strings are opaque.

Without `seq` or `requestID`, legacy writes accept any known base and return a `Summary`. They use no reply slots. A duplicate logged edit returns the latest draft. A `requestID` without `seq` returns `invalid_update`.
