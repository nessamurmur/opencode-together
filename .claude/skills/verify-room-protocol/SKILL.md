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
- `bun test`: `0 fail`. The only skips are the known bugs listed below. A new skip is a new bug: list it there.
- `tla/check.sh`: four `Model checking completed. No error has been found.`, four `OK: TLC caught the mutant`, exit 0.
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
| `summary-ranges.test.ts`           | Unicode ranges commit together. Retries survive lost replies and HTTP 503. Each live state survives normalization and restart with the same horizon, replies and seat counters.                   |
| `summary-load.test.ts`             | Reload bounds replay operations and replies independently at 64. Broken history forces a snapshot. Reloading twice and retrying a fresh write preserve the saved state.                           |
| `invite-choice.test.ts`            | an invite opens a safe address whenever one is listed, and redeems its code on that same server; a refusal names no address or code                                                               |
| `vm.test.ts`                       | On each available VM backend, check command output, exit codes and readiness after each command.                                                                                                  |

## Known bugs (skipped tests)

- `test/desktop-chat-order.test.ts`: Desktop shows two messages from one millisecond in arrival order, not send order, when their chat events arrive reversed. The terminal UI is right.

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

## Check draft recovery

With OpenCode 2.5.1 installed, run `bun test test/summary-ranges.test.ts -t SQLite`. The test seeds 65 replies and 66 operations in SQLite. It restarts OpenCode and checks both sides of the horizon, the counters and the first write.

In a scratch copy, make one change at a time in `src/summary-draft.ts` unless the row names `SharedText`. Run `bun test tests/property/summary-load.test.ts -t 'loading arbitrary'` after each change. Hegel should shrink each failure.

| Change                                                                                                             | Counterexample                                                              |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Return `snapshotAt` from `historyStart`                                                                            | 65 edits, no replies                                                        |
| Return all of `ordered` from `newest`                                                                              | 64 replies plus a fresh write                                               |
| In `retain`, set `horizon` to `start`                                                                              | First edit on an empty draft                                                |
| Replace the maximum in `counters.set` with `seq`                                                                   | Saved counter 2, reply 1                                                    |
| In `normalize`, raise the returned horizon to at least `(persisted.horizon ?? 0) + 1`                              | Empty draft changes on the second load                                      |
| In `replayHistory`, replace `start` with zero in the maximum                                                       | 65 saved operations                                                         |
| In `SharedText.validHistory`, omit the `op.previousVersion` check                                                  | Second operation names the empty draft                                      |
| For an out-of-range `snapshotAt`, return `retain({ ...persisted, snapshotAt: 0 })`                                 | Two edits and a boundary at 3                                               |
| In `SharedText.validHistory`, replace `!changed` with `log.slice(0, i).some((entry) => entry.version === version)` | 65 edits and a duplicate with a legacy hash. Retry 2 returns one character. |

For these changes, run `bun test tests/property/summary-ranges.test.ts -t 'live draft operations'`. Make each change after `update` computes `next`.

| Change                                                                     | Counterexample               |
| -------------------------------------------------------------------------- | ---------------------------- |
| Set `next.horizon = stored.horizon`                                        | First edit on an empty draft |
| Delete keys from `next.highest` for seats absent from `presence.get(room)` | Edit, leave and rejoin, edit |

## Keeping this skill true

When a check, file or command above changes, change this skill in the same pull request. The TLA+ coverage record and state counts live in `formal-verify-room`.
