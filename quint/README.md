# Formal models in Quint

This directory holds the Quint specifications for the room protocol, shared summary drafts, room lifetimes, durable edit log, retry evidence and Send delivery.

Run these commands from the repository root with Node 24 and Java 21. Quint downloads its Rust evaluator and TLC distribution on first use.

```sh
npm ci --prefix quint
bash quint/check.sh
```

`bash quint/check.sh` runs all three suites in sequence and verifies the combined counts (12 passing configs and 77 mutants). You can also run a single suite:

```sh
bash quint/check.sh room      # Room.qnt and RoomMutant.qnt (4 configs, 4 mutants)
bash quint/check.sh lifetime  # Summary and Lifetime models (4 configs, 22 mutants)
bash quint/check.sh delivery  # EditLog, RetryEvidence and SendDelivery (4 configs, 51 mutants)
```

In CI, `.github/workflows/quint.yml`, `.github/workflows/quint-lifetime.yml` and `.github/workflows/quint-delivery.yml` run the three suites in parallel so pull requests cover all 12 configs and 77 mutants without waiting sequentially.

For each passing config, the scripts run `quint typecheck`, `quint test`, `quint run` (1,000 simulated traces checking safety invariants and non-zero witness observations), and `quint verify --backend tlc`. Quint 0.35.0 names the combined invariant `q_inv` in TLC. For each mutant, the scripts require both a named invariant violation in `quint run` and a TLC counterexample with only that rule enabled.

On memory-constrained hosts, cap the JVM heap and worker count before running:

```sh
export _JAVA_OPTIONS="-Xmx1536m -XX:ActiveProcessorCount=2"
```

## Models and distinct states

Measured with Quint 0.35.0 and the TLC backend:

| Suite    | File                | Module            | Distinct states | Depth | Mutants |
| -------- | ------------------- | ----------------- | --------------: | ----: | ------: |
| Room     | `Room.qnt`          | `RoomSafety`      |       1,838,030 |    20 |       2 |
| Room     | `Room.qnt`          | `RoomChat`        |       1,273,043 |    26 |       0 |
| Room     | `Room.qnt`          | `RoomView`        |         854,509 |    28 |       2 |
| Room     | `Room.qnt`          | `Room` (liveness) |          52,481 |    17 |       0 |
| Lifetime | `Summary.qnt`       | `Summary`         |             691 |    13 |       5 |
| Lifetime | `Lifetime.qnt`      | `Lifetime`        |         164,123 |    23 |       8 |
| Lifetime | `LifetimeOwner.qnt` | `LifetimeOwner`   |         250,273 |    19 |       7 |
| Lifetime | `LifetimeQueue.qnt` | `LifetimeQueue`   |           3,629 |    19 |       2 |
| Delivery | `EditLog.qnt`       | `EditLog`         |          44,532 |    11 |       7 |
| Delivery | `RetryEvidence.qnt` | `RetryEvidence12` |         353,387 |    17 |       6 |
| Delivery | `RetryEvidence.qnt` | `RetryEvidence21` |         350,219 |    17 |      12 |
| Delivery | `SendDelivery.qnt`  | `SendDelivery`    |         315,317 |    27 |      26 |

Total: **12 passing configs** and **77 mutants** (`RoomMutant.qnt`: 4, `SummaryMutant.qnt`: 5, `LifetimeMutant.qnt` + `LifetimeCurrent.qnt`: 8, `LifetimeOwnerMutant.qnt` + `LifetimeOwnerCurrent.qnt`: 7, `LifetimeQueueMutant.qnt`: 2, `EditLogMutant.qnt`: 7, `RetryEvidenceMutant.qnt`: 18, `SendDeliveryMutant.qnt`: 26).

## Room liveness

The default module `Room` in [Room.qnt](Room.qnt) uses the liveness bounds (two rooms, two clients, no chat) so this command checks `SilentMemberRemoved` directly:

```sh
npx --prefix quint quint verify quint/Room.qnt --backend tlc --temporal=SilentMemberRemoved --no-invariant < /dev/null
```

`SilentMemberRemoved` requires a silent member to disappear or reconnect eventually. The clock (`Tick`) and each heartbeat (`Beat`) have strong fairness; each sweep of expired seats (`Expire`) and each pending trim (`SayTrim`) have weak fairness. Quint checks these fairness assumptions as the premise of the temporal property.

## Room safety rules

The first nine invariants apply to all three safety modules (`RoomSafety`, `RoomChat`, `RoomView`):

| Rule                       | What it checks                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `TypeOK`                   | Seat IDs, ages, statuses, stored and pending indexes, breach flag, and view lengths stay in bounds. |
| `NoExpiredMemberShown`     | Rosters exclude expired seats.                                                                      |
| `ChatNeverReachesSession`  | Only prompts enter the session.                                                                     |
| `ChatWithinCap`            | Snapshot history stays within the cap and age limit.                                                |
| `ChatOldestDroppedFirst`   | History contains exactly the newest eligible messages in send order.                                |
| `StoredChatWithinCap`      | Each pending trim permits one extra stored message.                                                 |
| `MemberInOneRoom`          | A member ID occupies at most one room.                                                              |
| `OnlySecretHolderActs`     | A wrong secret cannot authorize a beat, say, or leave.                                              |
| `BeatingMemberStays`       | Connected members remain on the roster.                                                             |
| `StoppedClientHoldsNoSeat` | `RoomSafety` checks that a late join gives its seat back after stop.                                |
| `ChatShownOnce`            | `RoomView` checks that a snapshot and an event cannot duplicate a message.                          |
| `ChatShownInSendOrder`     | `RoomView` checks that clients show send order even when trims finish out of order.                 |

These checks cover the models within their configured bounds. They abstract away network transport, message text, wall-clock ties, and storage implementation details. Keep the models and code in sync when the protocol changes; see `.claude/skills/formal-verify-room/SKILL.md` for the full coverage record and instructions for extending models and adding mutants.

## Simulation coverage

Each passing config runs with `--seed=42 --n-threads=1 --max-samples=1000 --max-steps=40` and its invariant list. For example, run `RoomView` directly:

```sh
npx --prefix quint quint run quint/Room.qnt --main RoomView --seed=42 --n-threads=1 --max-samples=1000 --max-steps=40 \
  --invariants TypeOK NoExpiredMemberShown ChatNeverReachesSession ChatWithinCap ChatOldestDroppedFirst \
  StoredChatWithinCap MemberInOneRoom OnlySecretHolderActs BeatingMemberStays ChatShownOnce ChatShownInSendOrder
```

All Room `observation` witnesses are checked for non-zero trace counts (a witness observed in `0` traces fails the script). Only TLC checks `SilentMemberRemoved`.

| Witness      | State reached                               | Traces |
| ------------ | ------------------------------------------- | -----: |
| joined       | A client connected                          |    924 |
| beatDue      | A connected client owed a heartbeat         |    811 |
| offline      | A connection dropped                        |    502 |
| silent       | A seat had no connected client              |    999 |
| expired      | A seat reached the expiry threshold         |    856 |
| lateSeat     | A join succeeded after stop                 |    950 |
| gaveBack     | A client completed the stop sequence        |    947 |
| prompted     | A prompt entered the session                |    437 |
| overCap      | Storage exceeded the cap before a trim      |     11 |
| swept        | Storage emptied after a chat write          |    708 |
| racing       | Two chat trims were pending together        |     23 |
| displayed    | A client filled its view                    |     96 |
| silentMember | A seat was silent under the liveness bounds |    993 |
