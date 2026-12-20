---

name: formal-verify-room
description: Model-check the room, summary, lifetime, edit-log, retry-evidence and Send-delivery protocols with Quint and TLC (quint/). Use when a change touches src/presence.ts, src/chat.ts, src/server.ts, src/rpc.ts, src/summary*.ts, src/shared-text.ts, src/tui/seat.ts, src/tui/view.ts or the room loop and mergeMessages in src/desktop.cjs, when a change edits quint/, or when a Quint workflow fails. Covers running Quint checks, reading a simulator or TLC counterexample, extending a model and writing a mutant.
---

# Formally verify the room protocol

The Quint models in `quint/` describe one `opencode serve` acting as a shared room, along with summary drafts, room lifetimes, the durable edit log, retry evidence and Send delivery. Quint runs unit-style `run` tests, randomized simulations with coverage witnesses and exhaustive model checking through the TLC backend (`quint verify --backend tlc`). A test checks the orders someone wrote down. Model checking explores every interleaving within the bounds below.

## Run it

Install the pinned Quint CLI once, then run the single entry point from the repository root:

```sh
npm ci --prefix quint
bash quint/check.sh           # everything: 12 passing configs, 77 mutants
bash quint/check.sh room      # Room suite only: 4 passing configs, 4 mutants
bash quint/check.sh lifetime  # Summary and lifetime suite: 4 passing configs, 22 mutants
bash quint/check.sh delivery  # EditLog, RetryEvidence and SendDelivery: 4 passing configs, 51 mutants
```

It needs Node 24 and Java 21 on `PATH`. Quint downloads its Rust evaluator and TLC distribution on first use. On memory-constrained machines, cap the JVM heap and workers before running:

```sh
export _JAVA_OPTIONS="-Xmx1536m -XX:ActiveProcessorCount=2"
```

With no system Java, a user-local JRE works:

```sh
mkdir -p ~/.local/jre && cd ~/.local/jre
curl -fsSL -o jre.tgz "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse"
tar xzf jre.tgz && export PATH="$(echo ~/.local/jre/jdk*/bin):$PATH" && cd -
```

CI runs the three suites in parallel so pull requests stay fast:

- `.github/workflows/quint.yml` (`quint-room`): `bash quint/check.sh room`
- `.github/workflows/quint-lifetime.yml` (`quint-lifetime`): `bash quint/check-lifetime.sh`
- `.github/workflows/quint-delivery.yml` (`quint-delivery`): `bash quint/check-delivery.sh`

You can also invoke Quint directly for fast iteration while editing a model:

```sh
npx --prefix quint quint typecheck quint/Room.qnt
npx --prefix quint quint test quint/Room.qnt --main RoomSafety
npx --prefix quint quint run quint/Room.qnt --main RoomView --seed=42 --max-samples=1000 --max-steps=40 --invariants ChatShownOnce ChatShownInSendOrder
npx --prefix quint quint verify quint/Room.qnt --main Room --backend tlc --temporal=SilentMemberRemoved --no-invariant < /dev/null
```

## What passing looks like

Each passing config runs `quint test`, `quint run` (checking all safety invariants and requiring every `observation` witness to fire in at least one trace) and `quint verify --backend tlc` (`No violation found`). Each mutant must fail both `quint run` (printing `❌ <Rule>`) and `quint verify --backend tlc` (printing `Error: Invariant q_inv is violated.` with only that rule selected). At the end, `bash quint/check.sh` verifies all counts and prints:

```text
Totals: 12 passing configs checked, 77 mutants caught (89 total).
```

Measured distinct states and depths on Quint 0.35.0 with the TLC backend (`_JAVA_OPTIONS="-Xmx1536m -XX:ActiveProcessorCount=2"`):

| File / module                            | Sized for                                                                                   | Distinct states | Depth |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- | --------------: | ----: |
| `Room.qnt` :: `RoomSafety`               | presence and secrets: 2 clients + intruder, 2 rooms, 2 joins each, 1 message, stop races on |       1,838,030 |    20 |
| `Room.qnt` :: `RoomChat`                 | chat storage: 1 room, 4 messages against a cap of 3                                         |       1,273,043 |    26 |
| `Room.qnt` :: `RoomView`                 | what clients show: 1 room, 1 join each, 3 messages against a cap of 2                       |         854,509 |    28 |
| `Room.qnt` :: `Room` (liveness)          | `SilentMemberRemoved`, no chat                                                              |          52,481 |    17 |
| `Summary.qnt` :: `Summary`               | one room, two clients, two drafts                                                           |             691 |    13 |
| `Lifetime.qnt` :: `Lifetime`             | one cached draft, one join and one request racing a preceding save (3 changes)              |         164,123 |    23 |
| `LifetimeOwner.qnt` :: `LifetimeOwner`   | one room shared by two plugin copies (8 steps)                                              |         250,273 |    19 |
| `LifetimeQueue.qnt` :: `LifetimeQueue`   | seat map and queue tail anchors for an empty room (9 steps)                                 |           3,629 |    19 |
| `EditLog.qnt` :: `EditLog`               | edit log: saved order, lost acks, retries, restart, checkpoint (capacity 3, 4 edits, 6 ops) |          44,532 |    11 |
| `RetryEvidence.qnt` :: `RetryEvidence12` | 2 seats, 2 drafts, up to 4 requests, seq 1..3, record/reply limits 1 / 2                    |         353,387 |    17 |
| `RetryEvidence.qnt` :: `RetryEvidence21` | 2 seats, 2 drafts, up to 4 requests, seq 1..3, record/reply limits 2 / 1                    |         350,219 |    17 |
| `SendDelivery.qnt` :: `SendDelivery`     | 2 drafts, 2 seats, up to 2 edits per draft                                                  |         315,317 |    27 |

All 77 mutants stop at their first violation in both simulation and TLC: 4 in `RoomMutant.qnt`, 5 in `SummaryMutant.qnt`, 8 across `LifetimeMutant.qnt` and `LifetimeCurrent.qnt`, 7 across `LifetimeOwnerMutant.qnt` and `LifetimeOwnerCurrent.qnt`, 2 in `LifetimeQueueMutant.qnt`, 7 in `EditLogMutant.qnt`, 18 in `RetryEvidenceMutant.qnt` and 26 in `SendDeliveryMutant.qnt`.

If a distinct-state count changes and you did not mean to change the model, find out why before you trust the pass.

## The rules

| Rule                             | Module      | In plain words                                                                                                          | Harm if broken                                         |
| -------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `NoExpiredMemberShown`           | Room safety | Nobody silent for 15 s or more is in a roster, presence event or snapshot.                                              | People see someone who has left.                       |
| `BeatingMemberStays`             | Room safety | A connected client that beats on time stays in the roster.                                                              | People drop off while still there.                     |
| `StoppedClientHoldsNoSeat`       | RoomSafety  | A client that closed the room while its join was in flight holds no seat once it has given back the seat that join won. | A ghost sits in everyone's roster for 15 s.            |
| `ChatNeverReachesSession`        | Room safety | Chat never enters the session's message list.                                                                           | Chat reaches the model and the shared transcript.      |
| `ChatWithinCap`                  | Room safety | A snapshot's history has at most the cap and nothing past the age limit.                                                | Unbounded history; old chat shown.                     |
| `ChatOldestDroppedFirst`         | Room safety | That history is exactly the newest messages slice 1 promises, oldest first.                                             | New messages lost instead of old ones.                 |
| `StoredChatWithinCap`            | Room safety | Storage holds at most the cap per room, plus one per say still trimming.                                                | Storage grows without bound.                           |
| `MemberInOneRoom`                | Room safety | A member id belongs to one room.                                                                                        | One seat shows in two sessions.                        |
| `OnlySecretHolderActs`           | Room safety | Beat, say and leave work only with the member's own secret.                                                             | Anyone can talk as, keep alive or remove someone else. |
| `ChatShownOnce`                  | RoomView    | A client shows each message once, though it can arrive in a snapshot and again as an event.                             | Repeated messages.                                     |
| `ChatShownInSendOrder`           | RoomView    | A client shows messages in send order, though two says can send their events in the other order.                        | Clients disagree on the conversation.                  |
| `SilentMemberRemoved` (temporal) | Room        | A member whose client stops beating is eventually removed, unless it reconnects first.                                  | Ghosts stay forever.                                   |
| `Complete`                       | EditLog     | Each delta accepted by a save is stored exactly once: in the suffix or the checkpoint, not both.                        | A saved edit is lost or duplicated.                    |
| `Gapless`                        | EditLog     | Each record's order equals the edit prefix count, counting from the checkpoint order.                                   | Replay shows the wrong order or gaps.                  |
| `CheckpointFloor`                | EditLog     | The first record after the floor chains onto the checkpoint's version and order (log and memory).                       | Replay from the floor starts from the wrong state.     |
| `CheckpointHead`                 | EditLog     | Folding the suffix from the checkpoint gives the head; memory never trails storage unless a save is uncertain.          | History is truncated or a non-edit moves the version.  |
| `RestartPreservesA`              | EditLog     | After reloading from a lost save acknowledgement, every saved edit is in memory or the checkpoint.                      | A lost-ack edit vanishes after restart.                |

`TypeOK` runs in every safety module and checks that state values stay within bounds (Quint's type system checks enum variants and record shapes statically).

Two `const` parameters in `RoomModel` switch parts of the model on so each module instance pays only for what it checks: `StopRaces` (the close-while-joining path) and `ShowChat` (each client's view). With `ShowChat = false`, every view stays empty and `ChatShownOnce`/`ChatShownInSendOrder` hold trivially, so check them only in `RoomView` (`ShowChat = true`).

### Summary and lifetime

- `Summary.qnt`: `AtMostOneSendPerDraft`, `SentTextHasEveryAckedEdit`, `SenderShownToEveryClient`, `NoEditLostSilently`, `OneLiveDraftPerRoom`.
- `Lifetime.qnt`: `I1CurrentStamp`, `I2OrderResets`, `I3OneLifetime`, `I4RosterStatus`, `I5StableOwner`.
- `LifetimeOwner.qnt`: `I1Lifetime`, `I2OrderResets`, `I3OneLifetime`, `I5Published`, `I6PerRoomOwner`, `I9SweepAnnounced`.
- `LifetimeQueue.qnt`: `I7EmptyAnchored`, `I8NoReuse`.

### Retry evidence

- `UniqueDecision`, `IdentityBinding` and `NoSeatAlias` check one decision per key, its stored identity and the seat that receives a retry result.
- `FingerprintBinding` checks changed inputs for conflict. An identical retry gets the original reply while retained and historical proof after reply eviction if other evidence survives.
- `LookupAgreement` compares tuple and ID lookups with records, replies and the latest Send pin derived from durable history.
- `HorizonCorrect` checks the oldest remaining reply's log length after eviction, monotonicity within a draft and rejection of bases below the horizon. `NoFalseRefusal` catches premature expiry and stale refusals at or above the horizon.
- `ReloadPreservesEvidence` checks memory and ceilings after recovery. `LostReplyDurable` checks that dropping an RPC reply preserves the stored effect and evidence.
- `ResolveAgreement` checks proof before fencing and unknown results with a barrier. A miss alone cannot authorize resubmission. Replay must cover the interval from before dispatch through the barrier and exclude the key. `FenceIrreversible` forbids both a fence and a successful edit for the same key.

### Send delivery

- `ImmutableFreeze` requires a current member to review the edited version before freezing it. It checks the frozen sender, version, text, message ID and proof against the recorded freeze. An unknown close retains the text. Imported legacy freezes have no review history.
- `AtMostOnePrompt` bounds calls and acceptances to one per draft. Cancel and revert preserve historical acceptance.
- `ClaimBeforePrompt` compares the caller with the worker that observed the claim acknowledgement. While prompting, `step` must allow a read, a sweep and each member's leave without changing the worker or the call counts.
- `DeliveredCloseBeforeSentBy` requires confirmed acceptance for a delivered close and a delivered close for `sentBy`. Reconciliation always closes as `delivery_unknown`, even if the message exists.
- `SingleClosePerFreeze` allows one close write per freeze. A current member can reconcile an unresolved claim or missing legacy receipt only after the worker drains.
- `NoReplacementBeforeClose` checks that draft 2 is created only after draft 1 closes, starts blank with draft 1 as predecessor and requires fresh edit and explicit review before a new Send.

## Read a failure

A failure can come from the Quint simulator (`quint run`) or from TLC (`quint verify --backend tlc`):

- **Simulator (`quint run`)**: prints `[violation] Found an issue`, the violated invariant name (`❌ <Rule>`), the reproducing `--seed=...`, and the trace (`[State 0]`, `[State 1]`, …) with the `s` state record at each step. Rerun with `--seed=<seed> --verbosity=3` to inspect the full trace.
- **TLC (`quint verify --backend tlc`)**: Quint compiles all selected invariants into a single TLC predicate named `q_inv`. When TLC finds a counterexample, it prints `Error: Invariant q_inv is violated.` (or `Temporal properties were violated.`), followed by `State 1`, `State 2`, … showing the shortest path to the break. Pass `--invariant=<Rule>` (or run `quint run --invariants ...`) to identify which individual rule failed.

Translate the counterexample into the code's words. For example, `RoomMutantOrder` in `quint/RoomMutant.qnt` produces:

1. `Join("c1", "r1")`, `Join("c2", "r1")`: both clients are in the room.
2. `Say("c1")` stores message 1; `Say("c2")` stores message 2. Both are between `ctx.storage.set` and `history()` in the `say` handler.
3. `SayTrim("c2")` finishes first and emits the chat event for 2; then `SayTrim("c1")` emits 1.
4. A merge that appends in arrival order shows `[2, 1]`.

In `Room.qnt`, the fields of `s` to watch are `seats` (room -> member id -> ticks since last seen), `client` (status, room, joins), `pending` (says stored and not yet trimmed), `stored`, `said` (ages of every message), and `view` (client -> message indexes it shows).

## Real bug or modelling error

Replay the path against the real code one step at a time before you call it a bug. A `bun test` case with an injected clock reproduces most paths: `tests/property/support/room.ts` `startRoom(now)` runs the real server on a fake host, and `test/tui-seat.test.ts` drives a seat with a fake RPC.

- **Real bug**: the replay breaks the same way. Report it with the path in the code's words. Do not weaken the rule or the model to make it pass. Add a skipped test that shows it and fix the code only when asked. The Desktop ordering test runs and ties sort by id (`test/desktop-chat-order.test.ts`).
- **Modelling error**: the replay does not break. Common causes:
  - a step that is atomic in the model but has an `await` in the middle in the code, or the other way round;
  - a step the model allows that no caller makes, or a guard the code has and the model lacks;
  - a missing field update in a record spread (`{ ...s, ... }`) or a dead action whose `observation` witness fires in 0 traces;
  - fairness that lets the model stop time (`Tick` and `Beat` need `strongFair`);
  - a fairness condition on an action not enabled in `step`, which makes a temporal property pass vacuously.
- **Typecheck or runtime evaluation error**: `quint typecheck` catches shape and type mismatches statically; a runtime map `.get()` on an absent key fails during simulation or TLC. Fix the model so maps are pre-populated in `init`.
- **A run is much slower or the counts jump**: the state space grew. Shrink the instance `const` bounds or put the new part behind a `const` flag like `StopRaces` before raising any timeout. Each individual TLC run should stay under 2 minutes.

## Extend a model

1. Edit the model file in `quint/` (for example `quint/Room.qnt`). Keep action names clear, add new fields to the `State` record type, initialize them in `init`, update them in the relevant pure helpers/actions, and update the coverage record below with the code each action follows.
2. Add the rule as a named `val` invariant with a one-line comment in plain words, and include it in the `--invariants` list for the matching module in `quint/check.sh`, `quint/check-lifetime.sh` or `quint/check-delivery.sh`.
3. Add a `run` test and an `observation` witness for the new behavior so `quint test` and `quint run` prove the new path is reachable.
4. Run `npx --prefix quint quint typecheck`, `quint test`, `quint run`, and then the matching suite via `bash quint/check.sh <suite>`. Note the new distinct-state counts.
5. Write a mutant (next section). A rule you have never seen fail proves nothing.
6. Update the tables above and move the sync commit only after confirming the model describes the code at the new commit.

## Write a mutant

Each model takes a `const Mutant: str` parameter (`"none"` in the real model) that activates a single intentional bug:

1. In the base `.qnt` file (for example `quint/Room.qnt`), branch on `Mutant == "<BugName>"` inside the single helper or action that enforces the rule. Keep the branch narrow so only that rule breaks.
2. In the matching `*Mutant.qnt` file (for example `quint/RoomMutant.qnt`), add a module that instantiates the base model with `Mutant = "<BugName>"` and the same bounds as the passing config.
3. Register the mutant with its expected invariant in `quint/check.sh`, `quint/check-lifetime.sh` or `quint/check-delivery.sh`, and update the expected mutant count in that script and in `quint/check.sh` (`run_all`).
4. Run `bash quint/check.sh <suite>`. Both `quint run` and TLC must report a counterexample (`OK: <MutantModule> violated <Rule>.`). For rare interleavings where default `--seed=42` does not hit the bug within 1,000 samples, find a reproducing seed with `quint run` and pass it as the optional seed argument to `check_mutant` (TLC still searches exhaustively without relying on the seed).

Note: Quint 0.35 expands every module instance in a file even when `--main` selects one. For large mutant files (`EditLogMutant.qnt`, `RetryEvidenceMutant.qnt`, `SendDeliveryMutant.qnt`), `check-delivery.sh` extracts only the selected `module <Name> { ... }` block into a temporary file so compilation stays fast.

The Room mutants are `RoomMutant` (roster keeps expired members -> `NoExpiredMemberShown`), `RoomMutantGiveBack` (seat won after stop kept -> `StoppedClientHoldsNoSeat`), `RoomMutantRepeats` (merge keeps repeats -> `ChatShownOnce`) and `RoomMutantOrder` (merge appends in arrival order -> `ChatShownInSendOrder`). The durable edit-log mutants are `EditLogMutantDropLostAck` (restart after a lost ack keeps the pre-save view and drops the saved edit -> `RestartPreservesA`), `EditLogMutantPresenceOrder` (presence advances order -> `Gapless`), `EditLogMutantClearHistory` (restart clears the log -> `RestartPreservesA`), `EditLogMutantRegressHead` (restart truncates the newest record -> `CheckpointHead`), `EditLogMutantCorruptFloor` (checkpoint floor order is off by one -> `CheckpointFloor`), `EditLogMutantPresenceVersion` (presence advances the version -> `CheckpointFloor`) and `EditLogMutantDuplicateDelta` (a retry of a held delta is appended again -> `Complete`).

In `RetryEvidenceMutant.qnt`, `RetryEvidenceMutantStaleAtHorizon` rejects the oldest allowed base after eviction, and `RetryEvidenceMutantDraftSentFirst` returns `draft_sent` for a covered sequence with no evidence on the active frozen or closed draft (the caller should get `request_expired`). `NoFalseRefusal` catches both.

## Coverage record

Synced with `src/` at commit `2ec5799` (`main`).

| Quint (`quint/`)                                           | Code                                                                                                                                                             |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Gone`, `Roster`, `Prune`                                  | `src/presence.ts` `gone`, `roster`, `prune`                                                                                                                      |
| `Authenticate`, `LeaveAccepted`                            | `src/presence.ts` `authenticate` (with `sameSecret`), the check at the top of `leave`                                                                            |
| `Join(c, r)`, `SeatFresh`                                  | `src/server.ts` `join` handler: `presence.ts` `join`, `announce`, `snapshot` (runs `history`); the client shows the snapshot                                     |
| `StopWhileJoining`, `LateJoin`, `GiveBack`, `GiveBackSeat` | `src/tui/seat.ts` `rejoin` (the `stale` branch that calls `leave`) and `stop`; `src/desktop.cjs` `createRoom` `join` (`if (stopped) return void rpc.leave(...)`) |
| `Leave(c)`                                                 | `src/server.ts` `leave` handler, `presence.ts` `leave`; client side `seat.ts` `release`, `createRoom` `stop`                                                     |
| `Beat(c)`                                                  | `src/server.ts` `beat` handler, `presence.ts` `beat`; client side heartbeat (on `not_member`, join again)                                                        |
| `Say(c)`, `DoSay`                                          | `src/server.ts` `say` handler up to `ctx.storage.set`                                                                                                            |
| `SayTrim(a)`                                               | `src/server.ts` `say` handler after `storage.set`: `history`, then the `chat` event, merged by every client in the room                                          |
| `Retain`, `TooOld`, `History`                              | `src/chat.ts` `retain`, `tooOld`; `src/server.ts` `history`                                                                                                      |
| `Merge`, `Newest`, `view`                                  | `src/tui/view.ts` `merge` (by id, sorted by time then id, newest 500); `src/desktop.cjs` `mergeMessages`                                                         |
| `Snapshot(c)`                                              | reconnect: beat, then the `snapshot` handler, merged into the view; on `not_member` the client joins again                                                       |
| `Disconnect(c)`, `Crash(c)`                                | the client's calls stop reaching the host; the process ends without `leave`                                                                                      |
| `Prompt(c)`                                                | a person prompting the model, including the text they edited in `/summary` (`src/summary.ts` `forAgent`); the only step that writes `session`                    |
| `Intrude`                                                  | any caller of `beat`, `say` or `leave` with a member id from a roster and a wrong secret                                                                         |
| `Expire`, `ChatSweep`                                      | `src/server.ts` sweep intervals: `presence.ts` `expire` then `announce`; removing `tooOld` chat in every room                                                    |
| `Edit`, `Save`, `Checkpoint`, `Restart`                    | durable edit log: edits and retries, saves that can lose the ack, checkpoint and restart (`quint/EditLog.qnt`)                                                   |
| `Submit`, `Resolve`, `RPC`, `Lifecycle`, `Reload`          | Bounded retry protocol in `quint/RetryEvidence.qnt`. Offsets count decisions. A failed or incomplete save leaves the previous generation intact.                 |
| `Review`, `Freeze`, `ClaimAttempt`, `Reconcile`            | Send lifecycle through explicit review, cancel, revert, crash, lost ack, receipt retry, legacy missing receipt and replacement (`quint/SendDelivery.qnt`).       |
| `Tick`                                                     | time; `BEAT_MS`, `EXPIRY_MS` in `src/presence.ts`, `MAX_MESSAGES`, `MAX_AGE_MS` in `src/chat.ts`                                                                 |

Time is a discrete clock: one tick is 5 s, so the 15 s expiry is 3 ticks. The chat cap (500) and age (7 days) are scaled down per module instance. The model keeps ages capped at the limit they are compared with, so the clock is finite without cutting off behaviour.

## What the model leaves out

The retry model fixes one room and protocol. It uses representative normalized ranges, counts edits for versions and keeps the latest Send proof through replacement. It abstracts away byte recovery, release changes, permissions and prompt delivery.

- It checks the model, not the TypeScript. A code change the model does not mirror is unchecked until someone updates the model.
- `history` scans, retains and removes across several `await`s; the model makes each `history` call one step. `join` and `snapshot` are one step each.
- Message order in the model is send order. Time ties are not modelled: `Merge` sorts by send order, as `view.ts` does by time then id. The Desktop ordering test runs and ties sort by id (`src/desktop/room.js`).
- A client closing while its join is in flight is modelled for stop only; a rename in flight follows the same `stale` branch and is covered by `tests/property/seat-races.test.ts`. A crash while a join is in flight is not modelled.
- Member ids and secrets are fresh values. Names, palette slots, text parsing, storage paging, the `globalThis` presence shared between plugin copies, and the invite flow are not modelled (see the property tests).
- Bounds are those in the table above. Bugs that need more clients, rooms, joins or messages are not covered.
