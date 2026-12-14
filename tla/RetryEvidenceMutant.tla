------------------------ MODULE RetryEvidenceMutant ------------------------
EXTENDS RetryEvidence

SkipCeilingCheck(st, k) == FALSE
DraftSentFirst(st, k) == Writable(k) /\ k.seq <= st.ceilings[k.seat]
FlipStoredKey(k) == [k EXCEPT !.seat = 3 - @]
MatchWithoutSeat(e, k) == e.key.draft = k.draft /\ e.key.seq = k.seq
LeakCeilingOnFail(cur, nxt) == [cur EXCEPT !.ceilings = nxt.ceilings]
EagerHorizon(rs) == rs[Len(rs)].ver
StaleAtHorizon(b, horizon) == b <= horizon
IgnoreSuffix(st, k) == Find(st.suffix, k) \cap Find(st.replies, k)
IgnoreReplies(st, k) == {}
NoCeilingOnFence(cs, k) == cs
FenceIgnoresCeiling(st, k) == TRUE
DropLostAckReload(durable, current, lostAck) == IF lostAck THEN current ELSE durable

AlwaysSame(a, b) == TRUE
ReplyAsUnknown(s, r) == IF s = {} THEN "unknown" ELSE "record"
JustOne(s) == Trim(s, 1)
HoldZero(rs) == 0
ForgetDecision(st) ==
  IF st.replies[Len(st.replies)].kind = "ok" THEN
    [st EXCEPT !.replies = SubSeq(@, 1, Len(@)-1), !.suffix = SubSeq(@, 1, Len(@)-1)]
  ELSE st
MissProof(status) == IF lastReply.status = "lost" THEN "unknown" ELSE status
=============================================================================
