---

name: formal-verify-room
description: Model-check the room, summary, lifetime, edit-log, retry-evidence, Send-delivery, summary-draft and Jupiter OT protocols with Quint and TLC (quint/). Use when a change touches src/presence.ts, src/chat.ts, src/server.ts, src/rpc.ts, src/summary*.ts, src/shared-text.ts, src/tui/seat.ts, src/tui/view.ts, src/tui/summary-diff.ts, src/tui/summary.tsx, src/desktop/summary.js or the room loop and mergeMessages in src/desktop.cjs, when a change edits quint/, or when a Quint workflow fails. Covers running Quint checks, reading a simulator or TLC counterexample, extending a model and writing a mutant.
---

# Formally verify the room protocol

The Quint models in `quint/` describe one `opencode serve` acting as a shared room, along with summary drafts, room lifetimes, the durable edit log, retry evidence, Send delivery, client-server summary draft reconciliation (`SummaryDraft.qnt`) and Jupiter OT convergence (`Jupiter.qnt`). Quint runs unit-style `run` tests, randomized simulations with coverage witnesses and exhaustive model checking through the TLC backend (`quint verify --backend tlc`). A test checks the orders someone wrote down. Model checking explores every interleaving within the bounds below.

## Run it

Install the pinned Quint CLI once, then run the single entry point from the repository root:

```sh
npm ci --prefix quint
bash quint/check.sh                # everything: 16 passing configs, 101 mutants
bash quint/check.sh room           # Room suite only: 4 passing configs, 4 mutants
bash quint/check.sh lifetime       # Summary and lifetime suite: 4 passing configs, 22 mutants
bash quint/check.sh delivery       # EditLog, RetryEvidence and SendDelivery: 5 passing configs, 54 mutants
bash quint/check.sh summary-draft  # SummaryDraft lost-reply, rejoin, Send and convergence: 2 passing configs, 14 mutants
bash quint/check.sh jupiter        # Jupiter OT convergence and source comparison: 1 passing config, 8 mutants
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

CI runs the five suites in parallel so pull requests stay fast:

- `.github/workflows/quint.yml` (`quint-room`): `bash quint/check.sh room`
- `.github/workflows/quint-lifetime.yml` (`quint-lifetime`): `bash quint/check-lifetime.sh`
- `.github/workflows/quint-delivery.yml` (`quint-delivery`): `bash quint/check-delivery.sh`
- `.github/workflows/quint-summary-draft.yml` (`quint-summary-draft`): `bash quint/check.sh summary-draft`
- `.github/workflows/quint-jupiter.yml` (`quint-jupiter`): `bash quint/check.sh jupiter`

You can also invoke Quint directly for fast iteration while editing a model:

```sh
npx --prefix quint quint typecheck quint/Room.qnt
npx --prefix quint quint test quint/Room.qnt --main RoomSafety
npx --prefix quint quint run quint/Room.qnt --main RoomView --seed=42 --max-samples=1000 --max-steps=40 --invariants ChatShownOnce ChatShownInSendOrder
npx --prefix quint quint verify quint/Room.qnt --main Room --backend tlc --temporal=SilentMemberRemoved --no-invariant < /dev/null
npx --prefix quint quint verify quint/SummaryDraft.qnt --main SummaryDraftLiveness --backend tlc --temporal=DraftConverges --no-invariant < /dev/null
npx --prefix quint quint verify quint/SendDelivery.qnt --main SendDelivery --backend tlc --temporal=SendEnds --no-invariant < /dev/null
```

Always close stdin (`< /dev/null`) on a temporal check.

## What passing looks like

Each passing config runs `quint test`, `quint run` (checking all safety invariants and requiring every `observation` witness to fire in at least one trace) and `quint verify --backend tlc` (`No violation found`). The `jupiter` suite also requires every named witness to appear in at least one trace and runs `JupiterSource` (`quint/Jupiter_test.qnt`) to compare 5,088 enumerated transform cases against `transformSummary` in `src/summary-ot.ts`. The `delivery`, `summary-draft` and `lifetime` suites also generate `--mbt` ITF traces and replay them through the real TypeScript implementation via `bun tests/property/support/itf-replay.ts` (`0 mismatches`). Each mutant must fail both `quint run` (printing `❌ <Rule>`) and `quint verify --backend tlc` (printing `Error: Invariant q_inv is violated.` with only that rule selected). The simulator checks no temporal properties, so a progress mutant or fairness control (see [Liveness and fairness](#liveness-and-fairness)) runs only TLC, which must print `Error: Temporal property q_temporalProps was violated.`. These count as mutants in the totals. At the end, `bash quint/check.sh` verifies all counts and prints:

```text
Totals: 16 passing configs checked, 101 mutants caught (117 total).
```

Measured distinct states and depths on Quint 0.35.0 with the TLC backend (`_JAVA_OPTIONS="-Xmx1536m -XX:ActiveProcessorCount=2"`):

| File / module                                   | Sized for                                                                                    | Distinct states | Depth |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------: | ----: |
| `Room.qnt` :: `RoomSafety`                      | presence and secrets: 2 clients + intruder, 2 rooms, 2 joins each, 1 message, stop races on  |       1,838,030 |    20 |
| `Room.qnt` :: `RoomChat`                        | chat storage: 1 room, 4 messages against a cap of 3                                          |       1,273,043 |    26 |
| `Room.qnt` :: `RoomView`                        | what clients show: 1 room, 1 join each, 3 messages against a cap of 2                        |         854,509 |    28 |
| `Room.qnt` :: `Room` (liveness)                 | `SilentMemberRemoved`, no chat                                                               |          52,481 |    17 |
| `Summary.qnt` :: `Summary`                      | one room, two clients, two drafts                                                            |             691 |    13 |
| `Lifetime.qnt` :: `Lifetime`                    | one cached draft, one join and one request racing a preceding save (3 changes)               |         164,123 |    23 |
| `LifetimeOwner.qnt` :: `LifetimeOwner`          | one room shared by two plugin copies (8 steps)                                               |         250,273 |    19 |
| `LifetimeQueue.qnt` :: `LifetimeQueue`          | seat map and queue tail anchors for an empty room (9 steps)                                  |           3,629 |    19 |
| `EditLog.qnt` :: `EditLog`                      | edit log: saved order, lost acks, retries, restart, checkpoint (capacity 3, 4 edits, 6 ops)  |          44,532 |    11 |
| `RetryEvidence.qnt` :: `RetryEvidence12`        | 2 seats, 2 drafts, up to 4 requests, seq 1..3, record/reply limits 1 / 2                     |         353,387 |    17 |
| `RetryEvidence.qnt` :: `RetryEvidence21`        | 2 seats, 2 drafts, up to 4 requests, seq 1..3, record/reply limits 2 / 1                     |         350,219 |    17 |
| `SendDelivery.qnt` :: `SendDelivery`            | 2 drafts, 2 seats, up to 2 edits per draft                                                   |         315,317 |    27 |
| `SendDelivery.qnt` :: `SendDelivery` (liveness) | `SendEnds` on the same instance                                                              |         315,317 |    27 |
| `SummaryDraft.qnt` :: `SummaryDraft`            | 2 clients, 2 drafts, 2 seat generations: lost replies, reconnect/rejoin and reviewed Send    |         499,279 |    29 |
| `SummaryDraft.qnt` :: `SummaryDraftLiveness`    | `DraftConverges`: 2 clients, 1 draft, 2 seat generations                                     |          27,557 |    19 |
| `Jupiter.qnt` :: `Jupiter`                      | 2 clients (2 and 1 edits), 2-char initial text, concurrent range edits (Jupiter + v2 refuse) |         319,394 |    24 |

The 101 mutants are 4 in `RoomMutant.qnt`, 5 in `SummaryMutant.qnt`, 8 across `LifetimeMutant.qnt` and `LifetimeCurrent.qnt`, 7 across `LifetimeOwnerMutant.qnt` and `LifetimeOwnerCurrent.qnt`, 2 in `LifetimeQueueMutant.qnt`, 7 in `EditLogMutant.qnt`, 18 in `RetryEvidenceMutant.qnt`, 27 in `SendDeliveryMutant.qnt`, 12 in `SummaryDraftMutant.qnt`, 8 in `JupiterMutant.qnt` and 4 fairness controls. The 97 safety mutants stop at their first violation in both simulation and TLC. The 2 progress mutants and 4 fairness controls fail their temporal property in TLC.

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
- `SendEnds` (temporal) requires every stored freeze to end as `delivered` or `delivery_unknown`, so no Send stays pending forever.

### Summary draft (`SummaryDraft.qnt`)

- `TypeOK` keeps drafts, phases, logs, seat generations, request keys, client states and oracle maps within bounds.
- `AckedEditNeverLost` checks that every acknowledged edit stays in the server draft, frozen text and delivered text.
- `NoDuplicateEdits` forbids duplicate edits in the server log, frozen text or delivered text across lost-reply retries and seat-expiry rejoins.
- `RejoinReconciles` requires reconnected and rejoined clients to match server state without duplicating edits, prunes expired seats from active editors and keeps every synced client log a prefix of the server log.
- `SendFreezesReviewedText` requires a frozen or delivered draft to be non-empty and match the exact text the sender reviewed, with no edits accepted after freeze.
- `DraftConverges` (temporal) requires that once edits stop, every client with a live seat ends up with no pending edit and the server's draft, log and phase.

### Jupiter OT (`Jupiter.qnt`)

- `TypeOK` keeps log records, client revisions, sequence numbers, absorbed sets, local batches and in-flight requests within bounds.
- `InBounds` checks that every range in the log, local batches and in-flight requests starts and ends inside the text it applies to, with no overlapping ranges in a batch.
- `ExactlyOnce` requires each typed edit to be pending, absorbed or committed once in the log, never two of those and never twice.
- `Gapless` requires each client's logged sequence numbers to count without gaps, with `nextSeq` equal to its logged records plus any in-flight request.
- `OneInFlight` allows at most one unanswered request per client (in the channel or unread in the log), always covering the oldest local batch.
- `ClientView` checks that the text a client shows equals the server text at its revision with its local batches applied on top.
- `OwnRecordMatches` checks that when a client reaches its own edit record, applying its in-flight local batch produces the same text as the record.
- `Converged` checks that once nothing is in flight and every client has read the log, all clients and the server hold the same text.

### Liveness and fairness

A temporal property holds only under the fairness written into its model, so each property states its fairness as the premise of an implication, as `SilentMemberRemoved` does. Each assumption is as weak as the property allows. A control property with one assumption dropped or weakened must fail, which shows the property is not vacuous.

| Property              | Fairness                                                                       | Why it is a fair assumption                                                                                                            | Control that fails without it                                                                                                |
| --------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `SilentMemberRemoved` | strong `Tick` and `Beat`, weak `Expire` and `SayTrim`                          | Time passes and connected clients beat.                                                                                                | none                                                                                                                         |
| `DraftConverges`      | weak `Sync(c)`                                                                 | A connected client that is behind the server eventually catches up (`catchUp` or `snapshot`).                                          | `DraftConvergesWithoutSync`: a client stays behind forever.                                                                  |
| `DraftConverges`      | strong `SubmitEdit(c, false)`                                                  | A client keeps resending its pending edit while connected, and some send gets an answer.                                               | `DraftConvergesWeakSubmit`: a client disconnects and reconnects forever with its edit pending.                               |
| `SendEnds`            | weak claim, prompt start, prompt answer, close write and receipt retry         | The Send worker keeps going while it can. `src/` has no v2 Send worker yet (see the replay gaps), so this is what that worker must do. | none                                                                                                                         |
| `SendEnds`            | weak reload after a lost storage acknowledgement, weak reopen of an empty room | Recovery reads storage. A Send whose worker stopped can only be closed by a member.                                                    | none                                                                                                                         |
| `SendEnds`            | strong `Reconcile` by some member                                              | A member reconciles an unresolved Send when it opens the room (`prepareOpen` does so for an imported Send), and members come and go.   | `SendEndsWithoutReconcile`: an imported legacy Send stays frozen. `SendEndsWeakReconcile`: members leave and rejoin forever. |

`DraftConverges` needs no assumption that the users stop editing: `TypeEdit` allows one edit per client per draft, and there are at most `MaxDrafts` drafts, so every behaviour has a last edit. Disconnects, seat expiry, review and Send need no fairness. `SummaryDraftLiveness` uses one draft so the check and its controls take seconds. With two drafts, `DraftConverges` also holds, over the same 499,279 states as `SummaryDraft`, in about 100 seconds.

The progress mutants are `SummaryDraftMutantSyncIgnoresPeerEdits` (`Sync` notices only a new draft or phase, so a client never fetches a peer's edit -> `DraftConverges`) and `SendDeliveryMutantReconcileLegacyOnly` (reconcile closes only imported legacy Sends, so a claimed Send whose worker stopped stays frozen -> `SendEnds`).

## Read a failure

A failure can come from the Quint simulator (`quint run`) or from TLC (`quint verify --backend tlc`):

- **Simulator (`quint run`)**: prints `[violation] Found an issue`, the violated invariant name (`❌ <Rule>`), the reproducing `--seed=...`, and the trace (`[State 0]`, `[State 1]`, …) with the `s` state record at each step. Rerun with `--seed=<seed> --verbosity=3` to inspect the full trace.
- **TLC (`quint verify --backend tlc`)**: Quint compiles all selected invariants into a single TLC predicate named `q_inv`. When TLC finds a counterexample, it prints `Error: Invariant q_inv is violated.` (or `Error: Temporal property q_temporalProps was violated.`), followed by `State 1`, `State 2`, … showing the shortest path to the break. A temporal counterexample ends in `Stuttering` (the system stops) or `Back to state <n>` (it loops forever). Pass `--invariant=<Rule>` (or run `quint run --invariants ...`) to identify which individual rule failed.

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

Note: Quint 0.35 expands every module instance in a file even when `--main` selects one. For large mutant files (`EditLogMutant.qnt`, `RetryEvidenceMutant.qnt`, `SendDeliveryMutant.qnt`, `SummaryDraftMutant.qnt`, `JupiterMutant.qnt`), `check-delivery.sh` and `quint/check.sh` extract only the selected `module <Name> { ... }` block into a temporary file so compilation stays fast.

The Room mutants are `RoomMutant` (roster keeps expired members -> `NoExpiredMemberShown`), `RoomMutantGiveBack` (seat won after stop kept -> `StoppedClientHoldsNoSeat`), `RoomMutantRepeats` (merge keeps repeats -> `ChatShownOnce`) and `RoomMutantOrder` (merge appends in arrival order -> `ChatShownInSendOrder`). The durable edit-log mutants are `EditLogMutantDropLostAck` (restart after a lost ack keeps the pre-save view and drops the saved edit -> `RestartPreservesA`), `EditLogMutantPresenceOrder` (presence advances order -> `Gapless`), `EditLogMutantClearHistory` (restart clears the log -> `RestartPreservesA`), `EditLogMutantRegressHead` (restart truncates the newest record -> `CheckpointHead`), `EditLogMutantCorruptFloor` (checkpoint floor order is off by one -> `CheckpointFloor`), `EditLogMutantPresenceVersion` (presence advances the version -> `CheckpointFloor`) and `EditLogMutantDuplicateDelta` (a retry of a held delta is appended again -> `Complete`).

In `RetryEvidenceMutant.qnt`, `RetryEvidenceMutantStaleAtHorizon` rejects the oldest allowed base after eviction, and `RetryEvidenceMutantDraftSentFirst` returns `draft_sent` for a covered sequence with no evidence on the active frozen or closed draft (the caller should get `request_expired`). `NoFalseRefusal` catches both.

In `SummaryDraftMutant.qnt` (12 mutants, with `SummaryDraftMutantSyncIgnoresPeerEdits` under [Liveness and fairness](#liveness-and-fairness)): `SummaryDraftMutantDropLostReply` (drops edit when wire reply is lost -> `AckedEditNeverLost`), `SummaryDraftMutantOverwriteAcked` (overwrites server log from stale client base -> `AckedEditNeverLost`), `SummaryDraftMutantDuplicateOnRetry` (appends again on lost-reply retry -> `NoDuplicateEdits`), `SummaryDraftMutantDuplicateOnRejoin` (skips dedup on seat-expiry rejoin -> `NoDuplicateEdits`), `SummaryDraftMutantStaleViewOnRejoin` (keeps stale view on rejoin -> `RejoinReconciles`), `SummaryDraftMutantStaleViewOnReconnect` (keeps stale view on reconnect -> `RejoinReconciles`), `SummaryDraftMutantKeepExpiredEditor` (leaves expired seat in active editors -> `RejoinReconciles`), `SummaryDraftMutantSendUnreviewed` (ignores `expectedVersion` and freezes unreviewed peer edits -> `SendFreezesReviewedText`), `SummaryDraftMutantSendWithoutReview` (sends without explicit review -> `SendFreezesReviewedText`), `SummaryDraftMutantEditAfterFreeze` (accepts late edit on frozen draft -> `SendFreezesReviewedText`) and `SummaryDraftMutantSendStaleText` (freezes stale text missing the newest edit -> `SendFreezesReviewedText`).

In `JupiterMutant.qnt` (8 mutants): `JupiterMutantFlipTie` (client places own insertion before peer insertion at same position -> `Converged`), `JupiterMutantWrongShift` (peer deletion stops shifting later positions -> `InBounds`), `JupiterMutantSkipServerTransform` (server applies stale request untransformed -> `OwnRecordMatches`), `JupiterMutantKeepAcked` (keeps acknowledged batch pending and resends -> `ExactlyOnce`), `JupiterMutantDropOnCondition` (drops refused batch on condition record -> `ExactlyOnce`), `JupiterMutantEvictLast` (ack evicts newest batch instead of covered batch -> `ClientView`), `JupiterMutantSendTwice` (sends second request while one is open -> `OneInFlight`) and `JupiterMutantReuseSeq` (reuses one sequence number -> `Gapless`).

## Coverage record

Synced with `src/` at commit `e7baf48` (`main`).

| Quint (`quint/`)                                                                                     | Code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Gone`, `Roster`, `Prune`                                                                            | `src/presence.ts` `gone`, `roster`, `prune`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Authenticate`, `LeaveAccepted`                                                                      | `src/presence.ts` `authenticate` (with `sameSecret`), the check at the top of `leave`                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Join(c, r)`, `SeatFresh`                                                                            | `src/server.ts` `join` handler: `presence.ts` `join`, `announce`, `snapshot` (runs `history`); the client shows the snapshot                                                                                                                                                                                                                                                                                                                                                                              |
| `StopWhileJoining`, `LateJoin`, `GiveBack`, `GiveBackSeat`                                           | `src/tui/seat.ts` `rejoin` (the `stale` branch that calls `leave`) and `stop`; `src/desktop.cjs` `createRoom` `join` (`if (stopped) return void rpc.leave(...)`)                                                                                                                                                                                                                                                                                                                                          |
| `Leave(c)`                                                                                           | `src/server.ts` `leave` handler, `presence.ts` `leave`; client side `seat.ts` `release`, `createRoom` `stop`                                                                                                                                                                                                                                                                                                                                                                                              |
| `Beat(c)`                                                                                            | `src/server.ts` `beat` handler, `presence.ts` `beat`; client side heartbeat (on `not_member`, join again)                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Say(c)`, `DoSay`                                                                                    | `src/server.ts` `say` handler up to `ctx.storage.set`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SayTrim(a)`                                                                                         | `src/server.ts` `say` handler after `storage.set`: `history`, then the `chat` event, merged by every client in the room                                                                                                                                                                                                                                                                                                                                                                                   |
| `Retain`, `TooOld`, `History`                                                                        | `src/chat.ts` `retain`, `tooOld`; `src/server.ts` `history`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Merge`, `Newest`, `view`                                                                            | `src/tui/view.ts` `merge` (by id, sorted by time then id, newest 500); `src/desktop.cjs` `mergeMessages`                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Snapshot(c)`                                                                                        | reconnect: beat, then the `snapshot` handler, merged into the view; on `not_member` the client joins again                                                                                                                                                                                                                                                                                                                                                                                                |
| `Disconnect(c)`, `Crash(c)`                                                                          | the client's calls stop reaching the host; the process ends without `leave`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Prompt(c)`                                                                                          | a person prompting the model, including the text they edited in `/summary` (`src/summary.ts` `forAgent`); the only step that writes `session`                                                                                                                                                                                                                                                                                                                                                             |
| `Intrude`                                                                                            | any caller of `beat`, `say` or `leave` with a member id from a roster and a wrong secret                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Expire`, `ChatSweep`                                                                                | `src/server.ts` sweep intervals: `presence.ts` `expire` then `announce`; removing `tooOld` chat in every room                                                                                                                                                                                                                                                                                                                                                                                             |
| `Edit`, `Save`, `Checkpoint`, `Restart`                                                              | durable edit log: edits and retries, saves that can lose the ack, checkpoint and restart (`quint/EditLog.qnt`)                                                                                                                                                                                                                                                                                                                                                                                            |
| `Submit`, `Resolve`, `RPC`, `Lifecycle`, `Reload`                                                    | Bounded retry protocol in `quint/RetryEvidence.qnt`. Offsets count decisions. A failed or incomplete save leaves the previous generation intact.                                                                                                                                                                                                                                                                                                                                                          |
| `Review`, `Freeze`, `ClaimAttempt`, `Reconcile`                                                      | Send lifecycle through explicit review, cancel, revert, crash, lost ack, receipt retry, legacy missing receipt and replacement (`quint/SendDelivery.qnt`).                                                                                                                                                                                                                                                                                                                                                |
| `SummaryDraft.qnt`: `TypeEdit`, `SubmitEdit`, `Sync`, `Disconnect`, `Reconnect`                      | `src/summary-ot.ts` (`followSummary.type`, `update`, `read`, `replay`, `rebaseLocal`, `bindSummary.dispatch`, `watch`), `src/tui/summary-diff.ts` (`change`, `save`, `resync`), `src/desktop/summary.js`, `src/summary-draft.ts` (`stageDecision`, `update`, `catchUp`, `snapshot`), `src/shared-text.ts` (`SharedText.append`). Guarded by `AckedEditNeverLost`, `NoDuplicateEdits` and `RejoinReconciles` (mutants `DropLostReply`, `OverwriteAcked`, `DuplicateOnRetry`, `StaleViewOnReconnect`).      |
| `SummaryDraft.qnt`: `ExpireSeat`, `RejectExpiredSeat`, `Rejoin`                                      | `src/presence.ts` (`expire`, `authenticate`), `src/server.ts` (`sweep`, `join`, `open`), `src/summary-draft.ts` (`prune`, `prepareOpen`, `openReply`), `src/summary-ot.ts` (`dispose`), `src/tui/seat.ts` (`openSeat.rejoin`, `asMember`), `src/tui/summary.tsx` (`ensureOpen`), `src/desktop/summary.js`. Guarded by `NoDuplicateEdits` and `RejoinReconciles` (mutants `DuplicateOnRejoin`, `StaleViewOnRejoin`, `KeepExpiredEditor`).                                                                  |
| `SummaryDraft.qnt`: `Review`, `Send`, `Deliver`, `OpenNextDraft`                                     | `src/tui/summary-diff.ts` (`review`, `send`, `submittedSend`, `afterSend`), `src/desktop/summary.js` (`send.onclick`, `requestNext`, `recoverSent`, `movedOn`), `src/summary-draft.ts` (`stageDecision` freeze branch, `deliver`, `prepareOpen`, `createRecord`), `src/summary-storage.ts` (`advanceSend`). Guarded by `SendFreezesReviewedText` (mutants `SendUnreviewed`, `SendWithoutReview`, `EditAfterFreeze`, `SendStaleText`).                                                                     |
| `Jupiter.qnt`: `applyRanges`, `validBatch`, `advance`, `at`, `transformRange`, `transform`, `rebase` | `src/summary-ot.ts` (`applyRanges`, `ranges`, `transform` and its `project`, `transformSummary`); `JupiterSource` in `quint/Jupiter_test.qnt` compares 5,088 cases directly against `transformSummary`. Guarded by `InBounds` and `Converged` (mutants `FlipTie`, `WrongShift`).                                                                                                                                                                                                                          |
| `Jupiter.qnt`: `Type`, `Send`, `Absorb`, `Commit`, `Refuse`, `Receive`                               | `src/summary-ot.ts` (`followSummary.type`, `update`, `writable`, `read`, `replay`, `rebaseLocal`, `bindSummary.dispatch`), `src/summary-draft.ts` (`stageDecision` edit and `condition` records). Stale-base `Commit` models the Jupiter server transform alongside the `main` v2 `Refuse` path. Guarded by `ExactlyOnce`, `Gapless`, `OneInFlight`, `ClientView`, `OwnRecordMatches`, `Converged` (mutants `SkipServerTransform`, `KeepAcked`, `DropOnCondition`, `EvictLast`, `SendTwice`, `ReuseSeq`). |
| `Tick`                                                                                               | time; `BEAT_MS`, `EXPIRY_MS` in `src/presence.ts`, `MAX_MESSAGES`, `MAX_AGE_MS` in `src/chat.ts`                                                                                                                                                                                                                                                                                                                                                                                                          |

Time is a discrete clock: one tick is 5 s, so the 15 s expiry is 3 ticks. The chat cap (500) and age (7 days) are scaled down per module instance. The model keeps ages capped at the limit they are compared with, so the clock is finite without cutting off behaviour.

## ITF trace replay against TypeScript

`tests/property/support/itf-driver.ts` parses Informal Trace Format traces generated with `quint run --mbt --out-itf=...`, decodes `#bigint`, `#map`, `#set` and `#tup` values safely, dispatches each step's `mbt::actionTaken` and `mbt::nondetPicks` to a per-model adapter, and compares projected model state against real code state after every step. On a mismatch it throws `ItfMismatchError` with the trace path, step index, action, picks, expected vs actual projection and per-field diff.

### Run the replay

`bash quint/check.sh delivery` runs `RetryEvidence12`, `RetryEvidence21` and `SendDelivery` trace generation and replay automatically; `bash quint/check.sh summary-draft` runs `SummaryDraft` trace generation and replay; `bash quint/check.sh lifetime` runs `Lifetime`, `LifetimeOwner` and `LifetimeQueue` trace generation and replay (600 traces each, seed 42). All require `npm ci --prefix quint` and `bun install --frozen-lockfile`.

To generate and replay one model standalone:

```sh
tmp=$(mktemp -d)
npx --prefix quint quint run quint/SendDelivery.qnt --main SendDelivery --mbt \
  --n-threads=1 --max-samples=120 --n-traces=120 --max-steps=60 --seed=42 \
  --out-itf="$tmp/trace{seq}.itf.json"
bun tests/property/support/itf-replay.ts SendDelivery "$tmp"
rm -rf "$tmp"
```

Valid model names for `tests/property/support/itf-replay.ts` are `SendDelivery`, `RetryEvidence12`, `RetryEvidence21`, `SummaryDraft`, `Lifetime`, `LifetimeOwner` and `LifetimeQueue`. `LifetimeOwner` traces come from `quint/LifetimeReplay.qnt` (`--main LifetimeOwnerReplay --step replayStep`), which leaves out the two interleavings listed under the gaps below. The lifetime runners also print how many non-stutter actions ran, how many traces had at least 10, and a line per named scenario (`ok: ...` or `MISSING: ...`); a missing scenario fails the run.

### Action-to-code mapping

| Model           | Action                                                            | Code driven (file and function)                                                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SendDelivery`  | `Edit(seat)`                                                      | `src/summary-draft.ts` `summaryDrafts.commit` -> `stageDecision` (`method: "update"`), `src/summary-storage.ts` `summaryStorage.append` / `fold`                                                                                                       |
| `SendDelivery`  | `Review(seat)`                                                    | Adapter client review state (records current `head.version` from `summaryStorage.read` and supplies it as `expectedVersion` to `Freeze`)                                                                                                               |
| `SendDelivery`  | `ImportLegacy`                                                    | `src/summary-draft.ts` `summaryDrafts.act` (v1 `open`, `update`, `send`) + `summaryDrafts.activate` -> `src/summary-storage.ts` `summaryStorage.migrate` / `importDraft`                                                                               |
| `SendDelivery`  | `Freeze(seat, lost)`                                              | `src/summary-draft.ts` `summaryDrafts.commit` -> `stageDecision` (`method: "send"`, `kind: "freeze"`), `src/summary-storage.ts` `advanceSend` (`frozen`), optional post-write storage ack throw                                                        |
| `SendDelivery`  | `ClaimAttempt(lost)`                                              | `src/summary-draft.ts` `summaryDrafts.append` -> `src/summary-storage.ts` `summaryStorage.append` / `advanceSend` (`kind: "attempt"`, `frozen -> attempted`)                                                                                           |
| `SendDelivery`  | `PersistDeliveredClose(result)`                                   | `src/summary-draft.ts` `summaryDrafts.append` (freeze link + `sendStatus`) -> `src/summary-storage.ts` `advanceSend` (`kind: "close"`, `attempted -> delivered`), with pre/post-write storage fault injection                                          |
| `SendDelivery`  | `RetryReceipt`                                                    | `src/summary-storage.ts` `summaryStorage.read` + conditional `src/summary-draft.ts` `summaryDrafts.append` (skips duplicate close when already `delivered`)                                                                                            |
| `SendDelivery`  | `Reconcile(seat, lost)`                                           | Legacy: `src/summary-draft.ts` `summaryDrafts.commit` (`method: "open"`) -> `prepareOpen` / `closeLegacyRecord`. Non-legacy: `summaryDrafts.append` (`kind: "close"`, `result: "delivery_unknown"`)                                                    |
| `SendDelivery`  | `ReplaceDraft`                                                    | Non-legacy with live member: `src/summary-draft.ts` `summaryDrafts.commit` (`method: "open"`) -> `prepareOpen` / `createRecord`. Legacy `delivery_unknown` or empty room: `summaryDrafts.append` (`kind: "create"`) -> `src/summary-storage.ts` `fold` |
| `SendDelivery`  | `CrashOrReload`                                                   | `src/summary-draft.ts` `summaryDrafts.stop`, fresh `summaryDrafts(...)` instance, `summaryDrafts.recover`                                                                                                                                              |
| `SendDelivery`  | `Join(seat)`                                                      | `src/presence.ts` `join`                                                                                                                                                                                                                               |
| `SendDelivery`  | `roomSteps` (`""`: Leave, Sweep, Read)                            | `src/presence.ts` `leave` + `src/summary-draft.ts` `summaryDrafts.prune`, `summaryDrafts.sweep`, `summaryDrafts.snapshotLog`                                                                                                                           |
| `SendDelivery`  | `StartPrompt`, `PromptOutcome`, `CancelOrRevert`, `PublishSentBy` | Unmapped (see gaps below); `PublishSentBy` verifies durable `head.send.status === "delivered"`                                                                                                                                                         |
| `RetryEvidence` | `Admit` (`ok` / `stale_base` / `freeze`)                          | `src/summary-draft.ts` `summaryDrafts.commit` -> `stageDecision`, `src/shared-text.ts` `SharedText.append` (with `horizon`), paused at pre-write storage gate                                                                                          |
| `RetryEvidence` | `Admit` (`fenced`, via `Resolve`)                                 | `src/summary-draft.ts` `summaryDrafts.resolve` -> `inspect` -> `stageDecision` (`mode: "fence"`), paused at pre-write storage gate                                                                                                                     |
| `RetryEvidence` | `SaveResult(written)`                                             | `src/summary-storage.ts` `summaryStorage.append` / `save` (commits slot on `true`, throws before write on `false`)                                                                                                                                     |
| `RetryEvidence` | `ReceiveAck` / lost ack (`""`)                                    | Releases or throws post-write storage gate; triggers `saveRecord` `repairFrom` catch path on lost ack                                                                                                                                                  |
| `RetryEvidence` | `Delivered` (`""`) / `LoseReply`                                  | Observes or drops the real `commit` / `resolve` reply while durable storage stays intact                                                                                                                                                               |
| `RetryEvidence` | `Reload`                                                          | `src/summary-draft.ts` `summaryDrafts.stop`, fresh `summaryDrafts(...)`, `summaryDrafts.recover`                                                                                                                                                       |
| `RetryEvidence` | `Submit` (`Retried`, `RequestExpired`, `DraftSent`)               | `src/summary-draft.ts` `summaryDrafts.commit` -> `stageDecision` (`lookup`, `decisionHash` conflict check, `recent` replay, `historical`, `highestV2` ceiling, `draft_sent`)                                                                           |
| `RetryEvidence` | `Resolve` (`Resolved`, `Barrier`)                                 | `src/summary-draft.ts` `summaryDrafts.outcome` (both `requestID` and tuple key), `summaryDrafts.resolve` (barrier), `summaryDrafts.act("catchUp", { protocol: "v2", after })` (`replay`)                                                               |
| `RetryEvidence` | `replaceGeneration` (`Lifecycle`)                                 | `src/summary-draft.ts` `summaryDrafts.append` (`attempt` + `close`) and `summaryDrafts.commit` (`method: "open"` -> `prepareOpen` / `createRecord` + `retry.pin`)                                                                                      |
| `SummaryDraft`  | `TypeEdit(c)`                                                     | Client pending edit state in adapter (unique per-`(draft, author)` token)                                                                                                                                                                              |
| `SummaryDraft`  | `SubmitEdit(c, lost)`                                             | `src/server.ts` `update` handler -> `src/summary-draft.ts` `act("update")` -> `update` (`recent` dedup, `draft_sent`), `src/shared-text.ts` `SharedText.append`, `src/server.ts` `snapshot`                                                            |
| `SummaryDraft`  | `Sync(c)`                                                         | `src/server.ts` `catchUp` and `snapshot` handlers -> `src/summary-draft.ts` `act("catchUp")`, `snapshot`                                                                                                                                               |
| `SummaryDraft`  | `Disconnect(c)`                                                   | Client-side disconnect state (seat stays live on server)                                                                                                                                                                                               |
| `SummaryDraft`  | `Reconnect(c)`                                                    | `src/server.ts` `beat` and `snapshot` handlers -> `src/presence.ts` `beat`, `src/summary-draft.ts` `snapshot`                                                                                                                                          |
| `SummaryDraft`  | `ExpireSeat(c)`                                                   | Test clock advance + `src/server.ts` `beat` (keepalive for live peer) + `src/presence.ts` `expire`                                                                                                                                                     |
| `SummaryDraft`  | `RejectExpiredSeat(c)`                                            | `src/server.ts` `beat` handler returning `not_member` (`src/presence.ts` `beat`)                                                                                                                                                                       |
| `SummaryDraft`  | `Rejoin(c)`                                                       | `src/server.ts` `join` handler (`src/presence.ts` `join`) + `open` handler when draft is open (`src/summary-draft.ts` `act("open")`)                                                                                                                   |
| `SummaryDraft`  | `Review(c)`                                                       | Client-side review state (captures `knownVersion` for `expectedVersion`)                                                                                                                                                                               |
| `SummaryDraft`  | `Send(c, lost)`                                                   | `src/server.ts` `send` handler -> `src/summary-draft.ts` `act("send")` (`expectedVersion` check, `save`, `deliver` -> `ctx.session.prompt` + receipt)                                                                                                  |
| `SummaryDraft`  | `Deliver`                                                         | Verifies the real `ctx.session.prompt` call (`src/summary.ts` `forAgent`) and durable `sent/<room>/<draftID>` receipt                                                                                                                                  |
| `SummaryDraft`  | `OpenNextDraft(c)`                                                | `src/server.ts` `open` handler -> `src/summary-draft.ts` `act("open")` (creates blank draft 2)                                                                                                                                                         |

| `Lifetime` | init | `tests/property/support/room.ts` `startRoom`; a first member opens the draft and leaves, then the initial seats join and `A` commits one edit through the `update` handler |
| `Lifetime` | `Join`, `Leave(m)`, `Heartbeat` | `src/presence.ts` `join`, `leave`; `src/server.ts` `beat` handler |
| `Lifetime` | `Expire` | Test clock advance so exactly the picked seats pass `EXPIRY_MS`; `src/presence.ts` `expire` runs at the next sweep or request |
| `Lifetime` | `Reload`, `LoadCopy` | `tests/property/support/room.ts` `reload` (alternating a fresh and a cached module) and a second `startRoom` with a fresh plugin copy |
| `Lifetime` | `ForgetIdle` | `src/presence.ts` `expire`, then the room queue drains (`src/summary-draft.ts` `serial`) |
| `Lifetime` | `EmitPresence` | The registered sweep announcer (`src/summary-draft.ts` `sweep` -> `prune` -> `stamp`), then the `presence` event |
| `Lifetime` | `JoinReply` | `src/server.ts` `snapshot` handler (`src/summary-draft.ts` `snapshot`) |
| `Lifetime` | `DelaySave`, `Step` (`Uncache`, `Publish`) | `update` handler with the `summary/` storage write held; `Publish` releases it and reads the `summary` event. `Uncache` needs no action: the held write has already dropped the live document |
| `Lifetime` | `Request(kind)`, `EmitReply`, `EditReply` | `src/presence.ts` `authenticate` at `Request`; `update` or `catchUp` through the RPC (or `summaries.act` inside `serial` when the seat has gone) at `EmitReply`; the stored ack at `EditReply` |
| `Lifetime` | `Authenticate`, `Dequeue`, `ReadRoster`, `Restore` | No separate code step (see gaps) |
| `LifetimeOwner` | init, `Setup(c)`, `Stop(c)` | Two plugin copies (`home`, `other`) on one room, each `startRoom` with its own sweep timer; `stop` and `start(fresh)` on one copy |
| `LifetimeOwner` | `Join`, `Leave`, `Expire` | `src/server.ts` `join` and `leave` handlers, test clock and `src/presence.ts` `beat` so only the picked editors or non-editors expire |
| `LifetimeOwner` | `Sweep(c)`, `Announce`, `Cleanup` | Copy `c`'s sweep timer callback (`src/summary-draft.ts` `sweep` -> `route` -> `forward` -> `prune`), held at the session lookup until `Announce` and at the `summary-v2/` scan (editor cleanup in `load`) until `Cleanup` |
| `LifetimeOwner` | `AdmitEdit`, `ReleaseSave` | `update` handler with the `summary/` write held, then released |
| `LifetimeOwner` | `CatchUp`, `Snapshot` | `src/server.ts` `catchUp` handler from the version before the first expected op, or `snapshot` when no seat is live |
| `LifetimeQueue` | `Leave`, `Sweep`, `Join`, `Enqueue` | `src/server.ts` `leave` handler, the sweep timer, the `join` handler and an empty-room `snapshot`, each queued on the room queue and held at the presence emit, session lookup or `summary-v2/` scan |
| `LifetimeQueue` | `Drain`, `Expire` | Releases the oldest held job; test clock past `EXPIRY_MS` |

### Replay gaps and abstractions

- **Test-only seams in `src/`:** `createPlugin`, `summaryDrafts`, `createHome`, `stageDecision` and `summaryStorage` accept optional `maxReplies` (default `64`) and `window` (default `256`) parameters so `RetryEvidence12` (`window=1, maxReplies=2`) and `RetryEvidence21` (`window=2, maxReplies=1`) exercise real eviction and horizon logic without changing production behavior.
- **`SendDelivery` unmapped worker/environment actions:** `StartPrompt`, `PromptOutcome`, `CancelOrRevert` and `PublishSentBy` have no v2 Send background worker or `sentBy` publisher in `src/summary-draft.ts` yet (`logged("send")` currently returns `send_disabled`, and `loggedSummary` only emits `sentBy` for legacy delivered sends). Worker state (`worker`, `oracle.calls`, `oracle.accepted`, `oracle.msg`, `oracle.sentBy`) is not observable from v2 server state.
- **`SendDelivery` legacy `delivery_unknown` replacement:** `SendDelivery.qnt` enables `ReplaceDraft` after `ImportLegacy` + `Reconcile`, whereas `prepareOpen` in `src/summary-draft.ts:919` deliberately requires `!("legacy" in send)` so revisiting an imported uncertain Send via `open` stays read-only. For that case (and when `s.members` is empty), the adapter calls `summaryDrafts.append` with a `create` record, which `src/summary-storage.ts:163` (`fold`) accepts.
- **`RetryEvidence` non-decision records in small windows:** `RetryEvidence.qnt` stores only decision records in `suffix`, whereas `src/summary-storage.ts` counts `create`, `attempt` and `close` in the same `window` ring buffer. Before `Lifecycle`, `suffix` matches strictly; after `Lifecycle` appends `attempt`/`close`/`create` into a 1- or 2-record window, a found `freeze` proof is served via `retry.pin` (`historical`) instead of `suffix` (`record`), and replay exclusion via `catchUp` is verified directly only before `Lifecycle`.
- **`RetryEvidence` flat `Fingerprint` abstraction:** `RetryEvidence.qnt` sets `expectedVersion = base` on `update` without modeling `condition` records, and `RetryInputs` perturbs `base` and `ranges` even on `method: "send"` (where real `decisionHash` rejects `version`/`diff` fields). The adapter omits `expectedVersion` on fresh `update` requests so `SharedText.append` exercises stale-base merge vs `stale_base` rejection, and maps `send`-retry fingerprint mutations onto `expectedVersion` so `decisionHash` tests conflict detection on schema-valid requests.
- **`SummaryDraft` atomic v1 freeze and delivery:** In the v1 `act("send")` path (`src/summary-draft.ts:574, 1006`), `save()` runs `deliver()` (`ctx.session.prompt` and receipt write) inside the same `serial(room)` turn as persisting `stored.sent`. `Send` executes freeze and prompt delivery together in the real server, and `Deliver` verifies the captured prompt text and storage receipt. Client-side UI state (`Disconnect`, `Review`, `TypeEdit` pending buffer) is modeled in the adapter and checked against server state on every RPC.
- **Lifetime projection:** the replay compares each output the model emits: its kind, status, lifetime and order, members, ops and version, through a bijection from server lifetime ids to model lifetime numbers. Op `source` is not compared (`SummaryOp` carries no lifetime), nor the cursor on an ack or refusal. Cursor state between outputs is checked through the next output that reads it.
- **Lifetime request phases:** `Authenticate`, `Dequeue` and `ReadRoster` are not separate code steps. The request holds the room queue from its draft load to its reply, and announcements wait behind it, so the adapter runs it whole at `EmitReply`. The roster checks inside `summaries.act` are covered; an authentication made at the wrong moment by the RPC wrapper is not. `Restore` has no code counterpart.
- **Not in `Lifetime.qnt`:** Send, rooms without a draft, editor lists, draft text, op sequence numbers and writers, `not_member` on heartbeat and the exact expiry boundaries. `tests/property/summary-conformance.test.ts` keeps literal tests for a queued catch-up without a draft, a retried save that commits after the lifetime ends, Send during expiry and the cap on cached positions.
- **LifetimeOwner projection:** `live` (roster count), `phys` (seat map size) and `out` (each event and reply). `owner`, `editors` and the oracle fields are not projected: the code keeps an owner entry for a room after its roster empties.
- **LifetimeOwner empty cursors:** the model keeps `elife` for an empty room, while the code drops an empty cursor that nothing anchors. An empty output may bind a new server lifetime to a model number already used. `LifetimeQueue` checks the anchors themselves.
- **LifetimeQueue projection:** `live`, `mapOn`, `q`, `mapCur` and `tailCur` (the cursors in the `empty` map on the seat map and the queue tail). `seenE`, `past`, `carried`, `dropped` and `kept` are the model's oracle for `I7` and `I8`; reusing a bound lifetime fails `mapCur` or `tailCur` instead.
- **Model and code disagree (LifetimeOwner):** `LifetimeReplay.qnt` keeps both out of the generated traces. Unrestricted `LifetimeOwner` traces (seed 42, 60 traces, 40 steps) fail in 34 of 60: 33 break the first guard, 1 the second, none anything else.
  1. A stopped copy's queued `Announce` or in-flight `Cleanup` still emits in the model. In the code `stop` deletes the copy's setup and sweep, so `route` throws `Summary home unavailable` and the job emits nothing; a cleanup already inside `prune` stops when `installed()` is false, even after the copy is set up again. Trace 12 (`Leave`, `Stop(home)`, `Announce`) expects a `presence` event via `home` at step 4 and gets none. Trace 50 expects the editor `summary` at step 12 `Cleanup`, after `Stop(home)` and `Setup(home)`, and gets none.
  2. After an empty-room `Snapshot` the model clears `owner`, so a later `Sweep("other")` announces through `other`. In the code the expired seats stay in the seat map until a sweep runs `expire`, so `releaseOwner` keeps the room's `owners` entry; `sweep` then routes through `home`, which emits the presence event and the editor summary together. Trace 34 step 8 `Announce` expects `presence` via `other` and gets `presence via home, summary via home`.

## What the model leaves out

The retry model fixes one room and protocol. It uses representative normalized ranges, counts edits for versions and keeps the latest Send proof through replacement. It abstracts away byte recovery, release changes, permissions and prompt delivery.

- It checks the model, not the TypeScript (except `JupiterSource`, which compares 5,088 enumerated `JupiterOT` cases against `transformSummary` in `src/summary-ot.ts` on a 3-character base text). A code change the model does not mirror is unchecked until someone updates the model.
- `Jupiter.qnt` sends only the oldest local batch per request (not `residual`/`splitBatches` composition), enables the Jupiter stale-base server transform alongside the `main` v2 `Refuse` path, and leaves out the v1 Yjs merge in `src/shared-text.ts`, lost replies, `resolve`/`outcome`, reconnects and Send (those live in `SummaryDraft.qnt`, `RetryEvidence.qnt` and `SendDelivery.qnt`).
- `history` scans, retains and removes across several `await`s; the model makes each `history` call one step. `join` and `snapshot` are one step each.
- Message order in the model is send order. Time ties are not modelled: `Merge` sorts by send order, as `view.ts` does by time then id. The Desktop ordering test runs and ties sort by id (`src/desktop/room.js`).
- A client closing while its join is in flight is modelled for stop only; a rename in flight follows the same `stale` branch and is covered by `tests/property/seat-races.test.ts`. A crash while a join is in flight is not modelled.
- Member ids and secrets are fresh values. Names, palette slots, text parsing, storage paging, the `globalThis` presence shared between plugin copies, and the invite flow are not modelled (see the property tests).
- Bounds are those in the table above. Bugs that need more clients, rooms, joins or messages are not covered.
