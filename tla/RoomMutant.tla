------------------------------ MODULE RoomMutant ------------------------------
(* Deliberately broken rooms. CI runs each one to prove TLC can fail: a     *)
(* mutant passes only if TLC reports the rule its config names violated.    *)
EXTENDS Room

(* RoomMutant.cfg: roster() forgets to filter out members who have been    *)
(* silent for 15 s. Breaks NoExpiredMemberShown.                           *)
RosterWithoutExpiry(r) == DOMAIN seats[r]

(* RoomMutantGiveBack.cfg: a seat won after stop is kept, as if seat.ts    *)
(* dropped the leave in its stale branch. Breaks StoppedClientHoldsNoSeat. *)
KeepWonSeat(r, m) == UNCHANGED seats

(* RoomMutantRepeats.cfg: merge sorts but keeps both copies of a message   *)
(* that came in a snapshot and again as an event. Breaks ChatShownOnce.    *)
MergeKeepingRepeats(v, S) == Newest(SortSeq(v \o Ascending(S), LAMBDA x, y : x < y))

(* RoomMutantOrder.cfg: merge drops repeats but appends in arrival order   *)
(* instead of sorting. Breaks ChatShownInSendOrder.                        *)
MergeInArrivalOrder(v, S) == Newest(v \o Ascending(S \ Range(v)))
=============================================================================
