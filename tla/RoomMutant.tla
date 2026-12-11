------------------------------ MODULE RoomMutant ------------------------------
(* A deliberately broken room: roster() forgets to filter out members who   *)
(* have been silent for 15 s. CI runs it to prove TLC can fail: the check   *)
(* passes only if TLC reports NoExpiredMemberShown violated.               *)
EXTENDS Room

RosterWithoutExpiry(r) == DOMAIN seats[r]
=============================================================================
