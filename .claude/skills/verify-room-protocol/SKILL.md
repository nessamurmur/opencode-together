---

name: verify-room-protocol
description: Model-check the room protocol (presence, heartbeats, expiry, chat cap, secrets) with TLA+ and TLC. Use when a change touches src/presence.ts, src/chat.ts, src/server.ts, src/rpc.ts or the room loop in src/desktop.cjs, when a change edits tla/, or when the TLA+ workflow fails.
---

# Verify the room protocol

`tla/Room.tla` is a small model of one `opencode serve` acting as a shared room. TLC checks every order of steps in it: people joining, beating, saying, dropping off, reconnecting, closing without leave, the clock, the sweeps, and someone calling with the wrong secret. A test checks the orders someone wrote down. This checks all of them, within the bounds below.

## When to use it

- A change touches any file or function in the coverage record below. Rerun the check, then compare the change with the model step it maps to.
- The TLA+ workflow failed on a pull request.
- You are changing a room rule on purpose. Update the model first, then the code.

## The one command

```sh
tla/check.sh
```

It needs Java 11 or later on `PATH` and `curl`. It downloads `tla2tools.jar` v1.7.4 once to `~/.cache/opencode-together/`, checks its SHA-256, then runs:

| Run                                 | What it checks                                                                                                           | Size                         | Time on a laptop |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ---------------- |
| `Room.tla` + `Room.cfg`             | every rule, sized for presence and secrets: 2 clients plus the wrong-secret actor, 2 rooms, 2 joins each, 1 message said | 222,847 states               | ~10 s            |
| `Room.tla` + `RoomChat.cfg`         | every rule, sized for chat: 1 room, 4 messages said against a cap of 3, two says racing their trims                      | 641,639 states               | ~25 s            |
| `Room.tla` + `RoomLiveness.cfg`     | a member who stops beating is eventually removed (no symmetry, no chat)                                                  | 52,481 states                | ~30 s            |
| `RoomMutant.tla` + `RoomMutant.cfg` | a broken roster that keeps expired members; passes only if TLC reports `NoExpiredMemberShown` violated                   | stops at the first violation | ~1 s             |

`tla/check.sh spec` runs the first three and `tla/check.sh mutant` runs the last. CI runs both as separate steps in `.github/workflows/tla.yml`.

Time is a discrete clock: one tick is 5 s, so the 15 s expiry is 3 ticks, the same ratio as `BEAT_MS` and `EXPIRY_MS`. The chat cap (500) and age limit (7 days) are scaled down to 3 messages and 2 ticks. The model keeps ages capped at the limit they are compared with, not timestamps, so the clock is finite without cutting off any behaviour.

## The rules

| Rule                             | In plain words                                                                         | Harm if broken                                                              |
| -------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `NoExpiredMemberShown`           | Nobody silent for 15 s or more is in a roster, presence event or snapshot.             | People see someone who has left.                                            |
| `BeatingMemberStays`             | A connected client that beats on time stays in the roster.                             | People drop off while still there.                                          |
| `ChatNeverReachesSession`        | Chat never enters the session's message list.                                          | Chat reaches the model and the shared transcript.                           |
| `ChatWithinCap`                  | A snapshot's history has at most the cap and nothing past the age limit.               | Unbounded history; old chat shown.                                          |
| `ChatOldestDroppedFirst`         | That history is exactly the newest messages slice 1 promises, oldest first.            | New messages lost instead of old ones.                                      |
| `StoredChatWithinCap`            | Storage holds at most the cap per room, plus one per say still trimming.               | Storage grows without bound.                                                |
| `MemberInOneRoom`                | A member id belongs to one room.                                                       | One seat shows in two sessions.                                             |
| `OnlySecretHolderActs`           | Beat, say and leave work only with the member's own secret.                            | Anyone who reads the roster can talk as, keep alive or remove someone else. |
| `SilentMemberRemoved` (liveness) | A member whose client stops beating is eventually removed, unless it reconnects first. | Ghosts stay in the roster forever.                                          |

## Reading a result

- **Pass**: each run ends with `Model checking completed. No error has been found.` and `tla/check.sh` exits 0.
- **Fail**: TLC prints `Invariant <Rule> is violated` or `Temporal properties were violated`, then the steps that lead there. Read the result with the `/statechart` skill: it shows a violation as its shortest path in plain words, and when the check passes it draws how the system moves between states.

Tell the counterexample as short steps in the code's words, for example: "c1 joins r1; the connection drops; 15 s pass with no beat; r1's roster still shows c1".

## Real bug or modelling error

Before you call it a bug, replay the path against the real code one step at a time: a `bun test` case with an injected `now` (see `test/presence.test.ts` and `test/server.test.ts`) reproduces most paths.

- **Real bug**: the replay shows the same broken outcome. Report it with the path in the code's words. Do not weaken the rule or the model to make it pass. Fix the code only when asked.
- **Modelling error**: the replay does not reproduce it. Common causes:
  - a step that is one atomic step in the model but has an `await` in the middle in the code, or the other way round;
  - a step the model allows that no caller makes, or a missing guard the code has;
  - fairness that lets the model stop time (the clock waits for due beats, so `Tick` and `Beat` need strong fairness);
  - a fairness condition on an action that is not in `Next`, which makes a liveness property pass for no reason.
    Fix the model, rerun, and say in the pull request what was wrong.
- **TLC crashes** with an evaluation error (exit 75 or more): the model compares values of different shapes, or reads a field that does not exist. That is a modelling error.
- **A run takes much longer** after a change: the state space grew. Shrink the constants in the `.cfg` before raising any time limit; each run should stay under 2 minutes.

## Changing the model on purpose

1. Change `tla/Room.tla` to match the new behaviour. Keep step names, and note the code function each step follows in the coverage record below.
2. Run `tla/check.sh`.
3. Break the new behaviour on purpose in a scratch copy (drop a guard, reorder a step) and confirm TLC reports the rule. A rule you have never seen fail proves nothing.
4. Update the coverage record and move the sync commit forward only after you confirm the model describes the code at the new commit.

## Coverage record

Synced with `src/` at commit `345fffd` (`main`). The server files `src/presence.ts`, `src/chat.ts`, `src/server.ts` and `src/rpc.ts` are unchanged there from `c992594`, the room server; `src/desktop.cjs` is the Desktop client added in `345fffd`.

| TLA+                            | Code                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Gone`, `Roster`, `Prune`       | `src/presence.ts` `gone`, `roster`, `prune`                                                                                                                                                            |
| `Authenticate`, `LeaveAccepted` | `src/presence.ts` `authenticate` (with `sameSecret`), the check at the top of `leave`                                                                                                                  |
| `Join(c, r)`                    | `src/server.ts` `join` handler: `presence.ts` `join` (prune, then seat a fresh member id and secret), `announce`, `snapshot` (which runs `history`); client side `src/desktop.cjs` `createRoom` `join` |
| `Leave(c)`                      | `src/server.ts` `leave` handler, `presence.ts` `leave`; client side `createRoom` `stop`                                                                                                                |
| `Beat(c)`                       | `src/server.ts` `beat` handler, `presence.ts` `beat`; client side `createRoom` `tick` (on `not_member`, join again)                                                                                    |
| `Say(c)`, `DoSay`               | `src/server.ts` `say` handler up to `ctx.storage.set`: `authenticate`, then store the message                                                                                                          |
| `SayTrim(a)`                    | `src/server.ts` `say` handler after `storage.set`: `history` (`chat.ts` `retain`, remove what it drops), then the `chat` event                                                                         |
| `Retain`, `TooOld`, `History`   | `src/chat.ts` `retain`, `tooOld`; `src/server.ts` `history`                                                                                                                                            |
| `Snapshot(c)`                   | reconnect: `createRoom` `tick` beats while offline, then `refresh` calls the `snapshot` handler; on `not_member` the client joins again                                                                |
| `Disconnect(c)`                 | the client's calls stop reaching the host (`createRoom` sets status `offline`)                                                                                                                         |
| `Crash(c)`                      | the client process ends without `stop`, so no `leave`                                                                                                                                                  |
| `Prompt(c)`                     | a person prompting the model in the session; the only step that writes `session`                                                                                                                       |
| `Intrude`                       | any caller of `beat`, `say` or `leave` with a member id read from a roster and a wrong secret                                                                                                          |
| `Expire`                        | `src/server.ts` sweep interval calling `presence.ts` `expire`, then `announce` per changed room                                                                                                        |
| `ChatSweep`                     | `src/server.ts` chat sweep interval removing `tooOld` messages in every room                                                                                                                           |
| `Tick`                          | time passing; `BEAT_MS` and `EXPIRY_MS` in `src/presence.ts`, `MAX_MESSAGES` and `MAX_AGE_MS` in `src/chat.ts`                                                                                         |

## What the model leaves out

- It checks the model, not the TypeScript. A code change that the model does not mirror is not checked until someone updates the model, which is why the coverage record exists.
- `history` scans, retains and removes across several `await`s; the model makes each `history` call one step. `join` and `snapshot` also run as one step each.
- Member ids and secrets are fresh values, not random strings. Guessing a secret is out of scope.
- Names, palette slots, text parsing, storage paging, the `globalThis` presence shared between plugin copies, and the invite flow are not modelled.
- Bounds: 2 clients, 2 rooms, 2 joins per client, 1 message said with presence at full size, 4 messages in 1 room for chat. Bugs that need more than that are not covered.
- A connected client always beats before the next tick. A client that beats late but within 15 s is not modelled.
