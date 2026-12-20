---

name: verify-room-protocol
description: Check a change to the room (roster and presence, chat, invite and address classification, the terminal UI seat and view, the server, RPC and client, the Desktop room loop) before calling it done. Runs lint and types, unit and Hegel property tests, the Quint models and Bombadil, says what each proves and how to add a property. Use when a change touches src/, test/, tests/property/, quint/ or bombadil/, or when a CI check fails.
---

# Verify the room protocol

Four layers. Each catches something the others miss, so run the ones the change touches, then all of them before a pull request.

| Layer             | Command                            | Catches                                                                     | Time       |
| ----------------- | ---------------------------------- | --------------------------------------------------------------------------- | ---------- |
| Static            | `bun run lint`                     | type errors in `src/`, `test/` and `tests/`, Biome lint and format          | ~5 s       |
| Unit and property | `bun test`                         | wrong behaviour of the real code on fixed and generated inputs              | ~5 s       |
| Model             | `bash quint/check.sh`              | a bad order of steps between clients, server and clock, within small bounds | varies     |
| End to end        | `TIME_LIMIT=30s bombadil/check.sh` | the real terminal UI breaking a room rule on screen                         | 30 s–2 min |

Run them from the repo root after `bun install --frozen-lockfile`. CI runs all four on every pull request (`.github/workflows/ci.yml`, `quint.yml`, `quint-lifetime.yml`, `quint-delivery.yml`, `quint-summary-draft.yml`, `quint-jupiter.yml`, `bombadil.yml`).

`bash quint/check.sh` needs `npm ci --prefix quint`, Node 24 and Java 21; the `formal-verify-room` skill covers it, including running a single suite (`room`, `lifetime`, `delivery`, `summary-draft`, `jupiter`) and setting Java memory limits. Bombadil needs OpenCode 2.5.1 on `PATH` and `(cd bombadil && bun install --frozen-lockfile)` once; `bombadil/README.md` covers reading its failures.

## What passing looks like

- `bun run lint`: `Checked N files in …ms. No fixes applied.` and no `error TS` lines.
- `bun test`: `0 fail`. Check skipped tests against the environment guidance below.
- `bash quint/check.sh`: 14 passing configs checked and 96 mutants caught (`Totals: 14 passing configs checked, 96 mutants caught (110 total).`), exit 0. Each passing config runs `quint test`, `quint run` simulation with non-zero witness counts and `quint verify --backend tlc`. Each mutant must violate its target invariant by name in `quint run` and produce a TLC counterexample. `Room.qnt` covers presence, chat storage, client views and liveness (4 configs, 4 mutants in `RoomMutant.qnt`). `Summary.qnt`, `Lifetime.qnt`, `LifetimeOwner.qnt` and `LifetimeQueue.qnt` cover shared drafts, room lifetimes, multi-copy ownership and empty-room queue anchors (4 configs, 22 mutants across `SummaryMutant.qnt`, `LifetimeMutant.qnt`, `LifetimeCurrent.qnt`, `LifetimeOwnerMutant.qnt`, `LifetimeOwnerCurrent.qnt` and `LifetimeQueueMutant.qnt`). `LifetimeOwner.qnt` checks that a sweep which expires a seat of an occupied room is announced by home with the next order and that the cursor agrees (`I9SweepAnnounced`), with three mutants targeting silent sweep, deleted-position announce and teardown forgetting the owner. `EditLog.qnt` checks saved order, lost save acknowledgements, retries, restart and checkpoint replay with `Complete`, `Gapless`, `CheckpointFloor`, `CheckpointHead` and `RestartPreservesA` (7 mutants). `RetryEvidence.qnt` checks both 2/1 (`RetryEvidence21`) and 1/2 (`RetryEvidence12`) retention windows against durable history; its 18 mutants cover identity, retry fingerprints, expiry before the sent check, the horizon boundary, lookup, reload, lost RPC replies and resolve. `SendDelivery.qnt` checks member review, immutable freezes, claim ownership, reads, sweeps and leave during prompting, at most one call and acceptance per draft, confirmed delivery before `sentBy`, reconciliation of uncertain claims after the worker drains and replacement only after close; its 26 mutants each target one rule. `SummaryDraft.qnt` checks client pending edits against the server draft across lost wire replies, reconnect/rejoin after seat expiry and reviewed Send (1 config, 11 mutants in `SummaryDraftMutant.qnt`). `Jupiter.qnt` checks concurrent range-edit OT convergence across Jupiter server transforms and v2 condition refusals plus a 5,088-case comparison against `transformSummary` in `src/summary-ot.ts` (1 config, 8 mutants in `JupiterMutant.qnt`).
- `bombadil/check.sh`: `Exited after time limit hit`, exit 0, and no property name above the last screen.

## Which checks a change needs

| You changed                                           | Run at least                                                                                                                                                                                 |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/tui/address.ts`, `src/tui/invite.ts`             | `bun test test/address.test.ts test/tui-invite.test.ts tests/property/invite.test.ts tests/property/address-forms.test.ts tests/property/invite-choice.test.ts`                              |
| `src/presence.ts`, `src/palette.ts`                   | `bun test test/presence.test.ts tests/property/presence.test.ts tests/property/names.test.ts tests/property/palette.test.ts tests/property/room-traffic.test.ts`, then `bash quint/check.sh` |
| `src/chat.ts`, `src/server.ts`, `src/rpc.ts`          | `bun test test/server.test.ts test/chat.test.ts tests/property`, then `bash quint/check.sh`                                                                                                  |
| `src/tui/seat.ts`, `src/tui/view.ts`, `src/client.ts` | `bun test test/tui-seat.test.ts test/tui-view.test.ts test/client.test.ts tests/property/seat-races.test.ts`, then `bash quint/check.sh` and Bombadil                                        |
| `src/desktop.cjs`                                     | `bun test test/desktop.test.ts test/desktop-chat-order.test.ts`, then `bash quint/check.sh`                                                                                                  |
| `src/summary.ts`, `src/tui/summarize.ts`              | `bun test test/summary.test.ts tests/property/summary.test.ts`                                                                                                                               |
| `src/tui/plugin.tsx`                                  | `bun test test/tui-*.test.ts`, then Bombadil                                                                                                                                                 |
| `quint/`                                              | `bash quint/check.sh`                                                                                                                                                                        |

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
| `summary-delivery.test.ts`         | At authentication, queue waits, loads and roster reads, compare events and replies to the roster and order at each stamp.                                                                         |
| `summary-conformance.test.ts`      | Hegel drives the real handlers through project loads, reloads and held saves. Compare events and replies with `quint/Lifetime.qnt` and bound owner entries by active rooms.                       |
| `summary-ops.test.ts`              | Catch-up returns up to 64 edits from one lifetime or a snapshot, even during expiry. `previousVersion` exposes silent misses.                                                                     |
| `summary-lifetimes.test.ts`        | Catch-up never replays edits from an earlier lifetime. A caller who loses their seat during the draft load while another seat remains gets `not_member`.                                          |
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
- **Quint or TLC fails or slows down**: see the `formal-verify-room` skill.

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

Run `bun test tests/property/summary-conformance.test.ts` to compare the handlers with [Lifetime.qnt](../../../quint/Lifetime.qnt). Presence and summary events advance the order in occupied rooms. Replies read that order. If the last seat expires between presence and the join reply after reload, the reply has a new lifetime at order zero if the roster remains empty. An idle empty room can forget its lifetime after the queue drains.

Run `bun test tests/property/summary-*.test.ts -t "room lifetime at|queued behind|queued catch-up|join after plugin|catchUp waiting"`. For an authenticated [catch-up](../../../docs/summary.md#catch-up), an empty roster at reply time gives an order-zero snapshot if a draft exists, otherwise `draft_sent`. A nonempty roster without the caller gives `not_member`. If the seat expires while Send loads an unsent draft, Send returns `not_member` without prompting the session or marking the draft sent.

The server keeps up to 64 operations in memory. A failed save, a lost storage acknowledgement, a reload of the plugin that owns the room, or loss of the last seat clears the history. An edit that commits across that boundary has no live or replayed operation. Each live or replayed operation carries `previousVersion`.

A lost storage acknowledgement clears operation history. A lost RPC reply leaves it intact. In both cases, the server replays the same committed sequenced edit's reply while retained. After eviction, the retry returns `request_expired`. Run `bun test test/summary-delivery.test.ts -t "a lost edit acknowledgement"` to check that the server releases the queue without a recovery read. The test forces 500 consecutive summary reads to fail, then allows the normal draft load on retry.

Check all sixteen server mutants. Apply one change per scratch copy after `bun install --frozen-lockfile`. Each must fail its test. For this group, run `bun test tests/property/summary-*.test.ts -t "pattern"` with the pattern in the comment.

```sh
sed -i 's/\.slice(-MAX_OPS)//' src/shared-text.ts # live log never
sed -i '/^export class SharedText/i let stale: readonly SummaryOp[] = []
  /if (log.length) this.current/a\    if (log.length) this.ops = stale
  s/this.ops = \[\.\.\.this.ops, op\]/this.ops = stale = [...this.ops, op]/' src/shared-text.ts # restart returns
sed -i '/return op ? announce/i\    if (op) await announce(room, draft, op)' src/summary-draft.ts # replay from every version
sed -i 's/previousVersion: previous.version/previousVersion: change.version/' src/shared-text.ts # replay from every version
sed -i 's/if (!seats?.size)/if (!seats)/' src/presence.ts # delayed saves
sed -i '/if (!members.includes(seat.member)/d' src/summary-draft.ts # waiting for the draft
sed -i 's/const ops = seats && cached?.doc.ops/const ops = cached?.doc.ops/' src/summary-draft.ts # expiry during catch-up
sed -i '/await emit({ room, .*summary, .*op/i\    if (op) { op = { ...op }; delete op.previousVersion }' src/summary-draft.ts # silent miss
sed -i 's/(!op || op === ops?.at(-1))/true/' src/summary-draft.ts # delayed saves never emit
sed -i '/^    prune:/a\      const stale = positions.get(room)?.cursor
  /const { at } = stamp(room, !!notify)/a\        if (stale) at.lifetime = stale.lifetime' src/summary-draft.ts # join after plugin reload
sed -i '/^    prune:/,/return serial/{ /^      stamp(room)$/d; }' src/summary-draft.ts # lifetime reuse during
sed -i 's/ && positions.get(room) === saving//' src/summary-draft.ts # reload race with a held
sed -i '/^      positions.delete(room)$/d' src/summary-draft.ts # owner entries never
sed -i '/if (cached && !(cached.doc instanceof rooms.implementation)) {/a\        position = undefined' src/summary-draft.ts # another project loads
sed -i 's/const owner = (owners.has(room) ? owners.get(room) : directory) ?? directory/owners.set(room, directory); const owner = directory/' src/summary-draft.ts # foreign sweep then reload
sed -i '/owners.get(room) !== directory/d' src/summary-draft.ts # foreign sweep then reload of the sweeping
```

## Keeping this skill true

When a check, file or command above changes, change this skill in the same pull request. The Quint coverage record and state counts live in `formal-verify-room`.
