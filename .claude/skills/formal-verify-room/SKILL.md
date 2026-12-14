---

name: formal-verify-room
description: Model-check the room protocol with TLA+ and TLC (tla/Room.tla). Use when a change touches src/presence.ts, src/chat.ts, src/server.ts, src/rpc.ts, src/tui/seat.ts, src/tui/view.ts or the room loop and mergeMessages in src/desktop.cjs, when a change edits tla/, or when the TLA+ workflow fails. Covers running TLC, reading a counterexample, extending the model and writing a mutant.
---

# Formally verify the room protocol

`tla/Room.tla` is a small model of one `opencode serve` acting as a shared room. TLC checks every order of steps in it: people joining, beating, saying, dropping off, reconnecting, closing without leave, closing while a join is in flight, the clock, the sweeps, someone calling with the wrong secret, and what each client shows as snapshots and chat events reach it. A test checks the orders someone wrote down. This checks all of them, within the bounds below.

## Run it

```sh
tla/check.sh          # everything: 12 passing runs, then 72 mutants that must fail
tla/check.sh spec     # only the passing runs
tla/check.sh mutant   # only the mutants
```

Four of those runs and four of those mutants are the room checks in the table below. One run and seven mutants are the durable edit-log spec. Two runs and 18 mutants check retry evidence. One run and 21 mutants check Send delivery through cancellation. The other four runs and 22 mutants are the summary and lifetime specs.

It needs Java 11 or later on `PATH` and `curl`. It downloads `tla2tools.jar` v1.7.4 once to `~/.cache/opencode-together/` and checks its SHA-256. With no system Java, a user-local JRE works:

```sh
mkdir -p ~/.local/jre && cd ~/.local/jre
curl -fsSL -o jre.tgz "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse"
tar xzf jre.tgz && export PATH="$(echo ~/.local/jre/jdk*/bin):$PATH" && cd -
```

CI runs `spec` and `mutant` as two steps of `.github/workflows/tla.yml` (15 minute timeout).

## What passing looks like

Each run prints `Model checking completed. No error has been found.`, each mutant prints `OK: TLC caught the mutant (<Rule> violated).`, and the script exits 0. Counts at the sync commit below; times on a 2-worker run:

| Config                    | Sized for                                                                                   | Distinct states | Depth | Time  |
| ------------------------- | ------------------------------------------------------------------------------------------- | --------------- | ----- | ----- |
| `Room.cfg`                | presence and secrets: 2 clients + intruder, 2 rooms, 2 joins each, 1 message, stop races on | 460,276         | 20    | ~15 s |
| `RoomChat.cfg`            | chat storage: 1 room, 4 messages against a cap of 3                                         | 641,639         | 25    | ~25 s |
| `RoomView.cfg`            | what clients show: 1 room, 1 join each, 3 messages against a cap of 2                       | 428,207         | 28    | ~11 s |
| `RoomLiveness.cfg`        | `SilentMemberRemoved`, no symmetry, no chat                                                 | 52,481          | 16–17 | ~25 s |
| `RoomMutant*.cfg` (×4)    | each stops at its first violation                                                           | under 1,000     | 4–8   | ~1 s  |
| `EditLog.cfg`             | edit log: saved order, lost acks, retries, restart, checkpoint (capacity 3, 4 edits, 6 ops) | 44,532          | 11    | ~1 s  |
| `EditLogMutant*.cfg` (×7) | each stops at its first violation; 2 workers make counts vary, so they are approximate      | varies          | 3–8   | ~1 s  |

The retry model uses two seats, two drafts and up to four requests. Each seat can use sequence numbers 1 through 3. With two workers and a 2 GB heap, expect these results.

| Config                | Record / reply limits | Distinct states | Depth |
| --------------------- | --------------------- | --------------- | ----- |
| `RetryEvidence21.cfg` | 2 / 1                 | 350,219         | 17    |
| `RetryEvidence12.cfg` | 1 / 2                 | 353,387         | 17    |

The Send delivery model (`tla/SendDelivery.tla`) uses two drafts, two seats and up to two edits per draft. With two workers and a 2 GB heap, `SendDelivery.cfg` explores 228,101 distinct states at depth 26 (~7 s). Its 21 mutants stop at their first violation.

If a count changes and you did not mean to change the model, find out why before you trust the pass.

## The rules

| Rule                             | Config     | In plain words                                                                                                          | Harm if broken                                         |
| -------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `NoExpiredMemberShown`           | all safety | Nobody silent for 15 s or more is in a roster, presence event or snapshot.                                              | People see someone who has left.                       |
| `BeatingMemberStays`             | all safety | A connected client that beats on time stays in the roster.                                                              | People drop off while still there.                     |
| `StoppedClientHoldsNoSeat`       | Room       | A client that closed the room while its join was in flight holds no seat once it has given back the seat that join won. | A ghost sits in everyone's roster for 15 s.            |
| `ChatNeverReachesSession`        | all safety | Chat never enters the session's message list.                                                                           | Chat reaches the model and the shared transcript.      |
| `ChatWithinCap`                  | all safety | A snapshot's history has at most the cap and nothing past the age limit.                                                | Unbounded history; old chat shown.                     |
| `ChatOldestDroppedFirst`         | all safety | That history is exactly the newest messages slice 1 promises, oldest first.                                             | New messages lost instead of old ones.                 |
| `StoredChatWithinCap`            | all safety | Storage holds at most the cap per room, plus one per say still trimming.                                                | Storage grows without bound.                           |
| `MemberInOneRoom`                | all safety | A member id belongs to one room.                                                                                        | One seat shows in two sessions.                        |
| `OnlySecretHolderActs`           | all safety | Beat, say and leave work only with the member's own secret.                                                             | Anyone can talk as, keep alive or remove someone else. |
| `ChatShownOnce`                  | View       | A client shows each message once, though it can arrive in a snapshot and again as an event.                             | Repeated messages.                                     |
| `ChatShownInSendOrder`           | View       | A client shows messages in send order, though two says can send their events in the other order.                        | Clients disagree on the conversation.                  |
| `SilentMemberRemoved` (liveness) | Liveness   | A member whose client stops beating is eventually removed, unless it reconnects first.                                  | Ghosts stay forever.                                   |
| `Complete`                       | EditLog    | Each delta accepted by a save is stored exactly once: in the suffix or the checkpoint, not both.                        | A saved edit is lost or duplicated.                    |
| `Gapless`                        | EditLog    | Each record's order equals the edit prefix count, counting from the checkpoint order.                                   | Replay shows the wrong order or gaps.                  |
| `CheckpointFloor`                | EditLog    | The first record after the floor chains onto the checkpoint's version and order (log and memory).                       | Replay from the floor starts from the wrong state.     |
| `CheckpointHead`                 | EditLog    | Folding the suffix from the checkpoint gives the head; memory never trails storage unless a save is uncertain.          | History is truncated or a non-edit moves the version.  |
| `RestartPreservesA`              | EditLog    | After reloading from a lost save acknowledgement, every saved edit is in memory or the checkpoint.                      | A lost-ack edit vanishes after restart.                |

`TypeOK` runs in every safety config and only checks that variables have the shapes the model expects.

Two constants switch parts of the model on, so each config pays only for what it checks: `StopRaces` (the close-while-joining path) and `ShowChat` (each client's view). With `ShowChat = FALSE` every view stays empty and `ChatShownOnce`/`ChatShownInSendOrder` hold trivially, so list them only in a config with `ShowChat = TRUE`.

### Retry evidence

- `UniqueDecision`, `IdentityBinding` and `NoSeatAlias` check one decision per key, its stored identity and the seat that receives a retry result.
- `FingerprintBinding` checks changed inputs for conflict. An identical retry gets the original reply while retained and historical proof after reply eviction if other evidence survives.
- `LookupAgreement` compares tuple and ID lookups with records, replies and the latest Send pin derived from durable history.
- `HorizonCorrect` checks the oldest remaining reply's log length after eviction, monotonicity within a draft and rejection of bases below the horizon. `NoFalseRefusal` catches premature expiry and stale refusals at or above the horizon.
- `ReloadPreservesEvidence` checks memory and ceilings after recovery. `LostReplyDurable` checks that dropping an RPC reply preserves the stored effect and evidence.
- `ResolveAgreement` checks proof before fencing and unknown results with a barrier. A miss alone cannot authorize resubmission. Replay must cover the interval from before dispatch through the barrier and exclude the key. `FenceIrreversible` forbids both a fence and a successful edit for the same key.

### Send delivery

- `ImmutableFreeze` checks that a frozen draft records the independently tracked committed version and explicit member review, keeps sender, version, text, message ID and request proof unchanged, blocks edits after freeze and retains the frozen text on `delivery_unknown`.
- `AtMostOnePrompt` checks at most one prompt call and one historical acceptance per draft across crash, cancel, revert, lost close acknowledgement and prompt error, and that historical acceptance is never erased on cancel or revert.
- `ClaimBeforePrompt` checks that only the worker observing its own durable claim may prompt (including across recovery), never on a legacy missing receipt, and that reads, sweeps and leave remain enabled while prompting without calling prompt.
- `DeliveredCloseBeforeSentBy` checks that a `delivered` close persists against the freeze before publishing `sentBy`, and `delivery_unknown` never publishes `sentBy`.
- `SingleClosePerFreeze` checks at most one close write per freeze, receipt retry checking storage for close first, and explicit retirement only after the worker drains by a current member recorded as reconciler.
- `NoReplacementBeforeClose` checks that draft 2 is created only after draft 1 closes, starts blank with draft 1 as predecessor and requires fresh edit and explicit review before a new Send.

## Read a failure

TLC prints `Error: Invariant <Rule> is violated.` (or `Temporal properties were violated.`), then `State 1`, `State 2`, … with the step name (`<Join line …>`, `<SayTrim line …>`) and every variable. It is the shortest path to the break. Read it with the `/statechart` skill if you have it: it tells the path in plain words, and on a pass draws how the system moves between states.

Then tell the path in the code's words. `RoomMutantOrder.cfg` gives, for example:

1. `Join(c1, r1)`, `Join(c2, r1)`: both clients are in the room.
2. `Say(c1)` stores message 1; `Say(c2)` stores message 2. Both are between `ctx.storage.set` and `history()` in the `say` handler.
3. `SayTrim(c2)` finishes first and emits the chat event for 2; then `SayTrim(c1)` emits 1.
4. A merge that appends in arrival order shows `<<2, 1>>`.

The variables to watch: `seats` (room → member id → ticks since last seen), `client` (status, room, joins), `pending` (says stored and not yet trimmed), `stored`, `said` (ages of every message), `view` (client → message indexes it shows).

## Real bug or modelling error

Replay the path against the real code one step at a time before you call it a bug. A `bun test` case with an injected clock reproduces most paths: `tests/property/support/room.ts` `startRoom(now)` runs the real server on a fake host, and `test/tui-seat.test.ts` drives a seat with a fake RPC.

- **Real bug**: the replay breaks the same way. Report it with the path in the code's words. Do not weaken the rule or the model to make it pass. Add a skipped test that shows it and fix the code only when asked. The Desktop ordering test runs and ties sort by id (`test/desktop-chat-order.test.ts`).
- **Modelling error**: the replay does not break. Common causes:
  - a step that is atomic in the model but has an `await` in the middle in the code, or the other way round;
  - a step the model allows that no caller makes, or a guard the code has and the model lacks;
  - fairness that lets the model stop time (`Tick` and `Beat` need strong fairness);
  - a fairness condition on an action not in `Next`, which makes a liveness property pass for no reason.
- **TLC exits 75 or more** with an evaluation error: the model compares values of different shapes or reads a missing field. That is a modelling error.
- **A run is much slower or the counts jump**: the state space grew. Shrink the `.cfg` constants or put the new part behind a constant like `StopRaces`, before raising any time limit. Each run should stay under 2 minutes.

## Extend the model

1. Change `tla/Room.tla`. Keep step names, add the new variable to `vars` and to every `UNCHANGED` list that does not set it, and add a line to the coverage record below naming the code the step follows.
2. Add the rule as a named operator under `Rules`, with a one-line comment in plain words, and list it under `INVARIANTS` in the configs sized for it.
3. Run `tla/check.sh spec`. Note the new distinct-state counts.
4. Write a mutant (next section). A rule you have never seen fail proves nothing.
5. Update the tables above and move the sync commit only after you confirm the model describes the code at the new commit.

## Write a mutant

A mutant is one operator in `tla/RoomMutant.tla` that breaks one rule, swapped in by a config:

1. In `tla/RoomMutant.tla`, define the broken operator with the same arity as the one it replaces, for example `KeepWonSeat(r, m) == UNCHANGED seats` for `GiveBackSeat(r, m)`. Comment which rule it breaks.
2. Copy the config it should run against to `tla/RoomMutant<Name>.cfg`, add `GiveBackSeat <- KeepWonSeat` (or yours) at the end of `CONSTANTS`, and keep only `INVARIANT <Rule>`.
3. Add `"RoomMutant<Name>.cfg <Rule>"` to `MUTANTS` in `tla/check.sh`.
4. Run `tla/check.sh mutant`. It must print `OK: TLC caught the mutant (<Rule> violated).`

The mutants now: `RoomMutant.cfg` (roster keeps expired members → `NoExpiredMemberShown`), `RoomMutantGiveBack.cfg` (seat won after stop kept → `StoppedClientHoldsNoSeat`), `RoomMutantRepeats.cfg` (merge keeps repeats → `ChatShownOnce`), `RoomMutantOrder.cfg` (merge appends in arrival order → `ChatShownInSendOrder`). The durable edit-log mutants are `EditLogMutantDropLostAck.cfg` (restart after a lost ack keeps the pre-save view and drops the saved edit → `RestartPreservesA`), `EditLogMutantPresenceOrder.cfg` (presence advances order → `Gapless`), `EditLogMutantClearHistory.cfg` (restart clears the log → `RestartPreservesA`), `EditLogMutantRegressHead.cfg` (restart truncates the newest record → `CheckpointHead`), `EditLogMutantCorruptFloor.cfg` (checkpoint floor order is off by one → `CheckpointFloor`), `EditLogMutantPresenceVersion.cfg` (presence advances the version → `CheckpointFloor`) and `EditLogMutantDuplicateDelta.cfg` (a retry of a held delta is appended again → `Complete`).

`StaleAtHorizon` rejects the oldest allowed base after eviction. `DraftSentFirst` returns `draft_sent` for a covered sequence with no evidence on the active frozen or closed draft. The caller should get `request_expired`. `NoFalseRefusal` must catch both mutants.

## Coverage record

Synced with `src/` at commit `2ec5799` (`main`).

| TLA+                                                       | Code                                                                                                                                                             |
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
| `Edit`, `Save`, `Checkpoint`, `Restart`                    | durable edit log: edits and retries, saves that can lose the ack, checkpoint and restart (`tla/EditLog.tla`)                                                     |
| `Submit`, `Resolve`, `RPC`, `Lifecycle`, `Reload`          | Bounded retry protocol in `tla/RetryEvidence.tla`. Offsets count decisions. A failed or incomplete save leaves the previous generation intact.                   |
| `Review`, `Freeze`, `ClaimAttempt`, `Reconcile`            | Send lifecycle through explicit review, cancel, revert, crash, lost ack, receipt retry, legacy missing receipt and replacement (`tla/SendDelivery.tla`).         |
| `Tick`                                                     | time; `BEAT_MS`, `EXPIRY_MS` in `src/presence.ts`, `MAX_MESSAGES`, `MAX_AGE_MS` in `src/chat.ts`                                                                 |

Time is a discrete clock: one tick is 5 s, so the 15 s expiry is 3 ticks. The chat cap (500) and age (7 days) are scaled down per config. The model keeps ages capped at the limit they are compared with, so the clock is finite without cutting off behaviour.

## What the model leaves out

The retry model fixes one room and protocol. It uses representative normalized ranges, counts edits for versions and keeps the latest Send proof through replacement. It abstracts away byte recovery, release changes, permissions and prompt delivery.

- It checks the model, not the TypeScript. A code change the model does not mirror is unchecked until someone updates the model.
- `history` scans, retains and removes across several `await`s; the model makes each `history` call one step. `join` and `snapshot` are one step each.
- Message order in the model is send order. Time ties are not modelled: `Merge` sorts by send order, as `view.ts` does by time then id. The Desktop ordering test runs and ties sort by id (`src/desktop/room.js`).
- A client closing while its join is in flight is modelled for stop only; a rename in flight follows the same `stale` branch and is covered by `tests/property/seat-races.test.ts`. A crash while a join is in flight is not modelled.
- Member ids and secrets are fresh values. Names, palette slots, text parsing, storage paging, the `globalThis` presence shared between plugin copies, and the invite flow are not modelled (see the property tests).
- Bounds are those in the table above. Bugs that need more clients, rooms, joins or messages are not covered.
