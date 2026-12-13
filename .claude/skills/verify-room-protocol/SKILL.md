---

name: verify-room-protocol
description: Check a change to the room (roster and presence, chat, invite and address classification, the terminal UI seat and view, the server, RPC and client, the Desktop room loop) before calling it done. Runs lint and types, unit and Hegel property tests, the TLA+ model and Bombadil, says what each proves and how to add a property. Use when a change touches src/, test/, tests/property/, tla/ or bombadil/, or when a CI check fails.
---

# Verify the room protocol

Four layers. Each catches something the others miss, so run the ones the change touches, then all of them before a pull request.

| Layer             | Command                            | Catches                                                                     | Time       |
| ----------------- | ---------------------------------- | --------------------------------------------------------------------------- | ---------- |
| Static            | `bun run lint`                     | type errors in `src/`, `test/` and `tests/`, Biome lint and format          | ~5 s       |
| Unit and property | `bun test`                         | wrong behaviour of the real code on fixed and generated inputs              | ~5 s       |
| Model             | `tla/check.sh`                     | a bad order of steps between clients, server and clock, within small bounds | ~80 s      |
| End to end        | `TIME_LIMIT=30s bombadil/check.sh` | the real terminal UI breaking a room rule on screen                         | 30 s–2 min |

Run them from the repo root after `bun install --frozen-lockfile`. CI runs all four on every pull request (`.github/workflows/ci.yml`, `tla.yml`, `bombadil.yml`).

`tla/check.sh` needs Java 11+; the `formal-verify-room` skill covers it, including a user-local JRE. Bombadil needs OpenCode 2.5.1 on `PATH` and `(cd bombadil && bun install --frozen-lockfile)` once; `bombadil/README.md` covers reading its failures.

## What passing looks like

- `bun run lint`: `Checked N files in …ms. No fixes applied.` and no `error TS` lines.
- `bun test`: `0 fail`. Check skipped tests against the environment guidance below.
- `tla/check.sh`: five `Model checking completed. No error has been found.`, nine `OK: TLC caught the mutant`, exit 0.
- `bombadil/check.sh`: `Exited after time limit hit`, exit 0, and no property name above the last screen.

## Which checks a change needs

| You changed                                           | Run at least                                                                                                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/tui/address.ts`, `src/tui/invite.ts`             | `bun test test/address.test.ts test/tui-invite.test.ts tests/property/invite.test.ts tests/property/address-forms.test.ts tests/property/invite-choice.test.ts`                       |
| `src/presence.ts`, `src/palette.ts`                   | `bun test test/presence.test.ts tests/property/presence.test.ts tests/property/names.test.ts tests/property/palette.test.ts tests/property/room-traffic.test.ts`, then `tla/check.sh` |
| `src/chat.ts`, `src/server.ts`, `src/rpc.ts`          | `bun test test/server.test.ts test/chat.test.ts tests/property`, then `tla/check.sh`                                                                                                  |
| `src/tui/seat.ts`, `src/tui/view.ts`, `src/client.ts` | `bun test test/tui-seat.test.ts test/tui-view.test.ts test/client.test.ts tests/property/seat-races.test.ts`, then `tla/check.sh` and Bombadil                                        |
| `src/desktop.cjs`                                     | `bun test test/desktop.test.ts test/desktop-chat-order.test.ts`, then `tla/check.sh`                                                                                                  |
| `src/summary.ts`, `src/tui/summarize.ts`              | `bun test test/summary.test.ts tests/property/summary.test.ts`                                                                                                                        |
| `src/tui/plugin.tsx`                                  | `bun test test/tui-*.test.ts`, then Bombadil                                                                                                                                          |
| `tla/`                                                | `tla/check.sh`                                                                                                                                                                        |

## What the property tests prove

Hegel draws inputs (100 cases per property by default), runs the real code, and shrinks any failure to a small example.

| File (`tests/property/`)           | Promise                                                                                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `presence.test.ts`                 | silent 15 s → off the roster, beat within 15 s → on it, leave is at once; a secret works only in its own room                                                                                     |
| `room.test.ts`                     | the same through the real server: snapshots and presence events never show a silent member or mix rooms                                                                                           |
| `room-traffic.test.ts`             | same-name joiners keep separate seats; a secret leaves the server only in its own join reply; an accepted say is announced once in its room and kept in send order, a refused say changes nothing |
| `seat-races.test.ts`               | however renames, resyncs, expiry and stop overlap, a settled seat holds exactly one place under its latest name, none once stopped                                                                |
| `chat.test.ts`                     | retention keeps the newest 500 under 7 days in send order; chat never touches the session; long text refused                                                                                      |
| `names.test.ts`, `palette.test.ts` | names are clean, short and never empty; joiners get free icons and colours; the palette is readable                                                                                               |
| `invite.test.ts`                   | well-formed IPs classify as Node's `BlockList` says; plain HTTP to a public or unknown address needs `--insecure`                                                                                 |
| `address-forms.test.ts`            | leading zeros, octets over 255, hex parts, credentials and `ts.net` look-alikes are `unknown`                                                                                                     |
| `summary.test.ts`                  | whatever the chat and the edit, the coding session gets the framed edit or nothing, never the chat                                                                                                |
| `summary-delivery.test.ts`         | Subscribers agree on text, version, editors and members across room lifetimes, storage failures and stream gaps.                                                                                  |
| `summary-ops.test.ts`              | Catch-up returns up to 64 edits from one lifetime or a snapshot, even during expiry. `previousVersion` exposes silent misses.                                                                     |
| `summary-lifetimes.test.ts`        | Catch-up never replays edits from a previous room lifetime, even when a save fails or loses its reply. The reader reconstructs the text across seat changes.                                      |
| `summary-ranges.test.ts`           | Unicode ranges commit together. Retries after HTTP 503 replay while the reply is retained. The draft keeps 64 replies.                                                                            |
| `invite-choice.test.ts`            | an invite opens a safe address whenever one is listed, and redeems its code on that same server; a refusal names no address or code                                                               |
| `vm.test.ts`                       | On each available VM backend, check command output, exit codes and readiness after each command.                                                                                                  |

## Environment skips

Desktop chat ordering runs. A missing or inaccessible KVM device can skip real guest checks locally. The fake backend still runs. CI requires a real boot. Investigate any other skips.

## Read a property failure

Hegel prints the smallest failing input as JavaScript, then the notes the test made, then the assertion:

```text
const labels_1 = ["a"];
const form_1 = "trailing dot";
To reproduce this failure, replay it with the Hegel builder:
    .reproduceFailure("AXicY2dgYGAEAgYuRgYQEwghTCZGBgACgQAn")
error: expect(received).toBe(expected)
Expected: "unknown"
Received: "private"
```

Turn it into a sentence in the code's words ("`classify('http://a.ts.net.:4096')` says private") and check it against the requirement, not against the code. To replay exactly, swap `hegel.test((tc) => …)` for `new hegel.Hegel((tc) => …).reproduceFailure("<blob>").runSync()` (`.run()` for async) in a scratch copy of the test, and delete the copy afterwards.

## Common failures

- **A server property fails only when run with others**: live presence is shared through `globalThis`. Use `freshRoom()` from `tests/property/support/room.ts` for every room.
- **A test times out at 5 s**: a seat or server was left running, or a `setInterval` was started without a stop. Stop seats and servers in `finally`.
- **`error TS…` in `tests/`**: `bun run lint` type-checks tests too; `bun test` alone does not.
- **TLC fails or slows down**: see the `formal-verify-room` skill.

## Add a property

1. Put it in a new or existing file under `tests/property/`. Drive the code through its public interface: `startRoom(now)` for the real server on a fake host, `openSeat` with an RPC that calls it (see `seat-races.test.ts`), or the pure functions.
2. Write the expected value from the requirement. Write limits out (`15_000`, `500`), do not import them, so the test fails if someone changes the code. Use only documentation addresses (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`, `example.com`, `example.ts.net`) for public hosts, and private ranges only where classification needs them.
3. Prove it can fail: break the code it guards with one small edit, run it, and keep the counterexample for the pull request. Make the break in a scratch copy of your working tree, so cleanup cannot throw away source edits you have not committed:

   ```sh
   scratch=$(mktemp -d)
   git ls-files -z --cached --others --exclude-standard | xargs -0 cp --parents -t "$scratch"
   # Make the break and run the property inside "$scratch". Your working tree stays as it is.
   rm -rf "$scratch"
   ```

   A property no small break can make fail is not worth keeping. Sharpen it or drop it.
4. Run `bun run lint` and `bun test`, and add a row to the table above.

## Check the summary retry key

In the scratch copy, match replies by the optional label instead of `seq`. The duplicate in the gap test must fail because two edits without labels match the same reply.

```sh
bun install --frozen-lockfile
sed -i 's/r.seq === seq/r.requestID === requestID/' src/summary-draft.ts
bun test tests/property/summary-ranges.test.ts -t 'gaps expire'
```

## Check summary replay

The server stamps summary and presence events with a lifetime ID and order. This change does not alter Send or editor departure. Clients must implement [full resynchronization](../../../docs/summary.md#catch-up-after-a-disconnect). No client follower ships here.

After a lost edit acknowledgement, the server replays the original reply while the reply is retained. Retry the same edit with the same valid seat, draft, and `seq`. After eviction, the retry returns `request_expired`. The server can skip the live event without a gap in order. Run `bun test test/summary-delivery.test.ts -t "a lost edit acknowledgement"` to check that the server releases the queue without a recovery read. The test forces 500 consecutive summary reads to fail, then allows the normal draft load on retry.

Tag events and catch-up replies with the subscription epoch. Invalidate the epoch on closure. Discard replies from closed or superseded subscriptions. On a stream close, error, gap, epoch change, lifetime change or new draft, resubscribe with a fresh epoch. Buffer summary and presence events, wait for `server.connected`, then request catch-up. Apply the snapshot or replay operations from the confirmed version. Drop events from other epochs and lifetimes. Apply only events above the last applied order, including newer editor snapshots at the same text version.

Apply a live or replayed operation only when `previousVersion` equals the version you hold. Otherwise, catch up from the last confirmed version. Idle subscribers can probe the version or call `catchUp` periodically.

Check all eleven replay mutants. Apply one change per scratch copy after `bun install --frozen-lockfile`. Each must fail its test. For this group, run `bun test tests/property/summary-*.test.ts -t "pattern"` with the pattern in the comment.

```sh
sed -i 's/\.slice(-MAX_OPS)//' src/shared-text.ts # live log never
sed -i '/^export class SharedText/i let stale: readonly SummaryOp[] = []
  /if (log.length) this.current/a\    if (log.length) this.ops = stale
  s/this.ops = \[\.\.\.this.ops, op\]/this.ops = stale = [...this.ops, op]/' src/shared-text.ts # restart returns
sed -i '/return op ? announce/i\    if (op) await announce(room, draft, seats, op)' src/summary-draft.ts # replay from every version
sed -i 's/previousVersion: previous.version/previousVersion: change.version/' src/shared-text.ts # replay from every version
sed -i 's/if (!seats?.size)/if (!seats)/' src/presence.ts # delayed saves
sed -i '/!authenticate(presence, request, now())/d' src/summary-draft.ts # waiting for the draft
sed -i 's/const { at, ops } = position(room)/const { at } = position(room); const { ops } = draft.doc/' src/summary-draft.ts # expiry during catch-up
sed -i '/await emit({ room, .*summary, .*op/i\    if (op) { op = { ...op }; delete op.previousVersion }' src/summary-draft.ts # silent miss
```

For each change below, run `bun test tests/property/summary-delivery.test.ts`. Hegel runs the one-step examples before generating histories. The epoch check rejects a late reply that would replace `A!?` with `A`. The lifetime check rejects buffered events from before a reload on the same subscription.

```sh
sed -i 's/seats !== presence.get(room) || //' src/summary-draft.ts
sed -i '/if (subscription !== epoch) return/d' tests/property/summary-delivery.test.ts
sed -i 's/event.lifetime !== lifetime || //' tests/property/summary-delivery.test.ts
```

## Keeping this skill true

When a check, file or command above changes, change this skill in the same pull request. The TLA+ coverage record and state counts live in `formal-verify-room`.
