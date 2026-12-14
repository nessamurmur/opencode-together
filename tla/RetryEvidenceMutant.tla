------------------------ MODULE RetryEvidenceMutant ------------------------
EXTENDS RetryEvidence

\* Ignore seat ceilings for evicted keys, allowing a second decision.
SkipCeilingCheck(st, k) == FALSE

\* Attribute stored entries to the other seat while advancing version identically.
FlipStoredKey(k) == [draft |-> k.draft, seat |-> 3 - k.seat, seq |-> k.seq]
FlipStoredID(k) == <<k.draft, 3 - k.seat, k.seq>>

\* Match retries by draft and seq alone, aliasing seats.
MatchWithoutSeat(e, k) == e.key.draft = k.draft /\ e.key.seq = k.seq

\* Leak the advanced seat ceiling on a failed save, causing false request_expired.
LeakCeilingOnFail(cur, nxt) == [cur EXCEPT !.ceilings = nxt.ceilings]

\* Advance horizon to newest version on eviction, causing false stale_base.
EagerHorizon(newReplies, newVer) == newVer

\* Search only replies during outcome lookup (false negative after reply eviction).
IgnoreSuffix(st, k) == \E i \in 1..Len(st.replies) : st.replies[i].key = k

\* Search only suffix during outcome lookup (false negative after suffix eviction).
IgnoreReplies(st, k) == FALSE

\* Append a resolve fence without advancing ceiling, admitting delayed edits.
NoCeilingOnFence(cs, k) == cs

\* Allow resolve to fence without checking ceiling, fencing over evicted success.
FenceIgnoresCeiling(st, k) ==
  /\ ~\E i \in 1..Len(st.suffix) : st.suffix[i].key = k
  /\ ~\E i \in 1..Len(st.replies) : st.replies[i].key = k
  /\ k.draft = st.draft

\* Reload stale pre-save view after a lost save ack, dropping retry evidence.
DropLostAckReload(durable, current, lostAck) == IF lostAck THEN current ELSE durable
=============================================================================
