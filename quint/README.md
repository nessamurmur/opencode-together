# Check the Room model with Quint

[Room.qnt](Room.qnt) translates [Room.tla](../tla/Room.tla). Two clients join rooms, beat, disconnect, and reconnect. An intruder tries other members' secrets. A chat write and its trim are separate steps, so a snapshot can show a message before its event arrives.

Run these commands from the repository root with Node 24 and Java 21. Quint downloads its evaluator and TLC distribution on first use.

```sh
npm ci --prefix quint
bash quint/check.sh
```

The script typechecks both files, runs the scenario tests and simulations, then checks each finite model with TLC. [RoomMutant.qnt](RoomMutant.qnt) selects the four replacements from [RoomMutant.tla](../tla/RoomMutant.tla). Quint 0.35.0 calls the selected invariant `q_inv` in TLC. For each mutant the script requires a named violation in the simulator and a TLC counterexample with only that rule enabled.

## Distinct states

| TLA+ config      | Quint module |     TLC | TLC without symmetry | Quint with TLC |
| ---------------- | ------------ | ------: | -------------------: | -------------: |
| Room.cfg         | RoomSafety   | 460,276 |            1,838,030 |      1,838,030 |
| RoomChat.cfg     | RoomChat     | 641,639 |            1,273,043 |      1,273,043 |
| RoomView.cfg     | RoomView     | 428,207 |              854,509 |        854,509 |
| RoomLiveness.cfg | Room         |  52,481 |               52,481 |         52,481 |

The safety configs identify states that differ only by permutations of clients or rooms. Quint explores those states separately. Removing just `SYMMETRY Symmetry` from temporary copies of the three safety configs reproduced the Quint counts in TLC. Neither liveness run uses symmetry.

The default module uses the liveness bounds so this command checks all rooms and member IDs without chat.

```sh
npx --prefix quint quint verify quint/Room.qnt --backend tlc --temporal=SilentMemberRemoved --no-invariant < /dev/null
```

`SilentMemberRemoved` requires a silent member to disappear or reconnect eventually. As in `Room.tla`, the clock and each heartbeat have strong fairness. Each sweep of expired seats and each pending trim have weak fairness. Quint makes these assumptions the premise of the temporal property.

## Safety rules

Each name matches its TLA+ operator. The first nine apply to all safety configs.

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
| `StoppedClientHoldsNoSeat` | Room checks that a late join gives its seat back after stop.                                        |
| `ChatShownOnce`            | RoomView checks that a snapshot and an event cannot duplicate a message.                            |
| `ChatShownInSendOrder`     | RoomView checks that clients show send order even when trims finish out of order.                   |

These checks cover the model within the original config bounds. They abstract away network transport, message text, wall-clock ties, and the implementation of storage. Keep both models in sync when the protocol changes.

## Simulation coverage

On 2026-12-19, each instance ran with `--seed=42 --n-threads=1 --max-samples=1000 --max-steps=40` and the invariant lists in [check.sh](check.sh). For example, run RoomView with the following command.

```sh
npx --prefix quint quint run quint/Room.qnt --main RoomView --seed=42 --n-threads=1 --max-samples=1000 --max-steps=40 \
  --invariants TypeOK NoExpiredMemberShown ChatNeverReachesSession ChatWithinCap ChatOldestDroppedFirst \
  StoredChatWithinCap MemberInOneRoom OnlySecretHolderActs BeatingMemberStays ChatShownOnce ChatShownInSendOrder
```

All four runs reported `[ok] No violation found` and `Trace length statistics: max=41, min=41, average=41.00`. The observations below are simulation witnesses added for coverage. They count traces that reached a state at least once. Only TLC checks the temporal property.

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
