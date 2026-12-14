--------------------------- MODULE RetryEvidence ---------------------------
EXTENDS Naturals, FiniteSets, Sequences

\* Models retry evidence, seat ceilings, unequal suffix/reply windows, horizon
\* transitions, failed saves, and resolve fences across two seats and drafts.
\* Single server writer; crashes, failed saves and lost acks happen, while
\* power loss and hand-edited storage are out of scope.
CONSTANTS RecordCap, ReplyCap, MaxSeq, MaxSteps

Seats == {1, 2}
Drafts == {1, 2}
Fingerprints == {1, 2}
Key == [draft : Drafts, seat : Seats, seq : 1..MaxSeq]
CanonicalID(k) == <<k.draft, k.seat, k.seq>>
Kinds == {"ok", "stale_base", "fenced"}

Entry == [id : Nat, key : Key, reqId : Drafts \X Seats \X (1..MaxSeq), fp : Fingerprints, kind : Kinds, ver : Nat]
RoomState == [draft : Drafts, version : Nat, suffix : Seq(Entry), replies : Seq(Entry), ceilings : [Seats -> 0..MaxSeq], horizon : Nat]
VARIABLES store, mem, uncertain, history, fencedKeys, lastReply, steps
vars == <<store, mem, uncertain, history, fencedKeys, lastReply, steps>>

\* Default helpers overridden by RetryEvidenceMutant.
CeilingSeat(s) == s
StoredKey(k) == k
StoredID(k) == CanonicalID(k)
MatchKey(e, k) == e.key = k
MatchID(e, rid) == e.reqId = rid
CheckExpired(st, k) == k.seq <= st.ceilings[CeilingSeat(k.seat)]
NextHorizon(newReplies, newVer) == newReplies[1].ver
FailedSaveState(cur, nxt) == cur
CanFence(st, k) ==
  /\ ~\E i \in 1..Len(st.suffix) : st.suffix[i].key = k
  /\ ~\E i \in 1..Len(st.replies) : st.replies[i].key = k
  /\ k.draft = st.draft /\ k.seq > st.ceilings[CeilingSeat(k.seat)]
FenceCeilings(cs, k) == [cs EXCEPT ![CeilingSeat(k.seat)] = k.seq]
ReloadMem(durable, current, lostAck) == durable
LookupSuffix(st, k) == \E i \in 1..Len(st.suffix) : st.suffix[i].key = k
LookupReplies(st, k) == \E i \in 1..Len(st.replies) : st.replies[i].key = k
LookupSuffixID(st, rid) == \E i \in 1..Len(st.suffix) : MatchID(st.suffix[i], rid)
LookupRepliesID(st, rid) == \E i \in 1..Len(st.replies) : MatchID(st.replies[i], rid)

ZeroCeilings == [s \in Seats |-> 0]
InitState == [draft |-> 1, version |-> 0, suffix |-> <<>>, replies |-> <<>>, ceilings |-> ZeroCeilings, horizon |-> 0]
NoReply == [status |-> "none", reqKey |-> [draft |-> 1, seat |-> 1, seq |-> 1], base |-> 0, matchedKey |-> [draft |-> 1, seat |-> 1, seq |-> 1]]

Init ==
  /\ store = InitState /\ mem = InitState /\ uncertain = FALSE
  /\ history = <<>> /\ fencedKeys = {} /\ lastReply = NoReply /\ steps = 0

TypeOK ==
  /\ store \in RoomState /\ mem \in RoomState /\ uncertain \in BOOLEAN
  /\ Len(store.suffix) <= RecordCap /\ Len(store.replies) <= ReplyCap
  /\ Len(mem.suffix) <= RecordCap /\ Len(mem.replies) <= ReplyCap
  /\ fencedKeys \subseteq Key /\ steps \in 0..MaxSteps

Trim(seq, cap) == IF Len(seq) > cap THEN SubSeq(seq, Len(seq) - cap + 1, Len(seq)) ELSE seq

AppendDecision(st, k, fp, kind, newVer) ==
  LET entry == [id |-> Len(history) + 1, key |-> StoredKey(k), reqId |-> StoredID(k),
                fp |-> fp, kind |-> kind, ver |-> newVer]
      rawReplies == Append(st.replies, entry)
      newReplies == Trim(rawReplies, ReplyCap)
  IN [st EXCEPT
        !.version  = newVer,
        !.suffix   = Trim(Append(st.suffix, entry), RecordCap),
        !.replies  = newReplies,
        !.horizon  = IF Len(rawReplies) > ReplyCap THEN NextHorizon(newReplies, newVer) ELSE st.horizon,
        !.ceilings = IF kind = "fenced" THEN FenceCeilings(st.ceilings, k)
                     ELSE [st.ceilings EXCEPT ![CeilingSeat(k.seat)] = k.seq]]

Reply(status, k, base, mk) == [status |-> status, reqKey |-> k, base |-> base, matchedKey |-> mk]
SameState == UNCHANGED <<store, mem, uncertain, history, fencedKeys>>
CommitRecord(k, fp, kind, newVer) ==
  [id |-> Len(history) + 1, reqKey |-> k, reqId |-> CanonicalID(k), fp |-> fp, kind |-> kind, ver |-> newVer]

\* Atomic save: ack commits both store and mem; lost ack commits store and sets
\* uncertain until Reload; failed save leaves durable storage unchanged.
SaveMutation(nxt, k, fp, kind, newVer, ackReply) ==
  LET nextHist == Append(history, CommitRecord(k, fp, kind, newVer))
      nextFenced == IF kind = "fenced" THEN fencedKeys \cup {k} ELSE fencedKeys
  IN \/ /\ store' = nxt /\ mem' = nxt /\ uncertain' = FALSE
        /\ history' = nextHist /\ fencedKeys' = nextFenced /\ lastReply' = ackReply
     \/ /\ store' = nxt /\ UNCHANGED mem /\ uncertain' = TRUE
        /\ history' = nextHist /\ fencedKeys' = nextFenced /\ lastReply' = NoReply
     \/ /\ UNCHANGED <<uncertain, history, fencedKeys>>
        /\ store' = FailedSaveState(store, nxt)
        /\ mem' = FailedSaveState(mem, nxt) /\ lastReply' = NoReply

\* Submit a sequenced edit or retry. Checks evidence before draft, ceiling, or base.
Submit ==
  /\ ~uncertain /\ steps < MaxSteps
  /\ \E k \in Key, fp \in Fingerprints :
       /\ k.draft <= mem.draft
       /\ \E base \in (IF k.draft = mem.draft THEN 0..mem.version ELSE {0}) :
            LET inRep == {i \in 1..Len(mem.replies) : MatchKey(mem.replies[i], k)}
                inSuf == {i \in 1..Len(mem.suffix)  : MatchKey(mem.suffix[i], k)}
            IN IF inRep # {} THEN
                 LET e == mem.replies[CHOOSE i \in inRep : TRUE]
                 IN lastReply' = Reply(IF e.fp = fp THEN "replay" ELSE "conflict", k, base, e.key) /\ SameState
               ELSE IF inSuf # {} THEN
                 LET e == mem.suffix[CHOOSE i \in inSuf : TRUE]
                 IN lastReply' = Reply(IF e.fp = fp THEN "historical" ELSE "conflict", k, base, e.key) /\ SameState
               ELSE IF k.draft # mem.draft THEN
                 lastReply' = Reply("draft_sent", k, base, k) /\ SameState
               ELSE IF CheckExpired(mem, k) THEN
                 lastReply' = Reply("request_expired", k, base, k) /\ SameState
               ELSE
                 LET kind == IF base < mem.horizon THEN "stale_base" ELSE "ok"
                     newVer == IF kind = "ok" THEN mem.version + 1 ELSE mem.version
                 IN SaveMutation(AppendDecision(mem, k, fp, kind, newVer), k, fp, kind, newVer, Reply(kind, k, base, k))
  /\ steps' = steps + 1

\* Serialized resolve fences an unseen writable-draft key above the seat ceiling.
Resolve ==
  /\ ~uncertain /\ steps < MaxSteps
  /\ \E k \in Key, fp \in Fingerprints :
       /\ CanFence(mem, k)
       /\ SaveMutation(AppendDecision(mem, k, fp, "fenced", mem.version),
                       k, fp, "fenced", mem.version, NoReply)
  /\ steps' = steps + 1

\* Draft replacement keeps suffix and resets replies, ceilings, horizon and version.
OpenNextDraft ==
  /\ ~uncertain /\ steps < MaxSteps /\ mem.draft = 1
  /\ LET nxt == [draft |-> 2, version |-> 0, suffix |-> mem.suffix,
                 replies |-> <<>>, ceilings |-> ZeroCeilings, horizon |-> 0]
     IN store' = nxt /\ mem' = nxt
  /\ lastReply' = NoReply /\ steps' = steps + 1
  /\ UNCHANGED <<uncertain, history, fencedKeys>>

\* Crash or reload restores memory from durable storage.
Reload ==
  /\ mem' = ReloadMem(store, mem, uncertain) /\ uncertain' = FALSE
  /\ lastReply' = NoReply /\ UNCHANGED <<store, history, fencedKeys, steps>>

Next == Submit \/ Resolve \/ OpenNextDraft \/ Reload
Spec == Init /\ [][Next]_vars

DraftHistOf(h, d) == SelectSeq(h, LAMBDA x : x.reqKey.draft = d)
TrueHorizonOf(h, d) ==
  LET dh == DraftHistOf(h, d)
  IN IF Len(dh) <= ReplyCap THEN 0 ELSE dh[Len(dh) - ReplyCap + 1].ver
Classify(inSuf, inRep) == IF inSuf THEN "record" ELSE IF inRep THEN "historical" ELSE "unknown"
ExpectedOutcome(k) ==
  Classify(\E i \in 1..Len(store.suffix) : store.suffix[i].key = k,
           \E i \in 1..Len(store.replies) : store.replies[i].key = k)

\* No key is decided more than once in durable history.
UniqueDecision ==
  \A i, j \in 1..Len(history) : history[i].reqKey = history[j].reqKey => i = j

\* Every suffix record and retained reply matches its true commit's identity and payload.
IdentityBinding ==
  \A e \in {store.suffix[i] : i \in 1..Len(store.suffix)} \cup {store.replies[i] : i \in 1..Len(store.replies)} :
    /\ e.id \in 1..Len(history)
    /\ LET h == history[e.id] IN e.key = h.reqKey /\ e.reqId = h.reqId /\ e.fp = h.fp /\ e.kind = h.kind /\ e.ver = h.ver

\* Seats never alias: a replay, historical match or conflict matches the caller's key.
NoSeatAlias ==
  lastReply.status \in {"replay", "historical", "conflict"} => lastReply.matchedKey = lastReply.reqKey

\* Failed saves never cause expiry, stale_base fires only below true horizon, and
\* retained evidence beats draft_sent and request_expired.
NoFalseRefusal ==
  /\ lastReply.status = "request_expired" =>
       /\ ExpectedOutcome(lastReply.reqKey) = "unknown"
       /\ \E i \in 1..Len(history) :
            history[i].reqKey.draft = lastReply.reqKey.draft /\ history[i].reqKey.seat = lastReply.reqKey.seat /\ history[i].reqKey.seq >= lastReply.reqKey.seq
  /\ lastReply.status = "stale_base" =>
       Len(history) > 0 /\ lastReply.base < TrueHorizonOf(SubSeq(history, 1, Len(history) - 1), store.draft)
  /\ lastReply.status = "draft_sent" =>
       ExpectedOutcome(lastReply.reqKey) = "unknown" /\ lastReply.reqKey.draft # store.draft

\* Tuple and canonical-ID lookups agree with the four-case union of suffix and replies.
LookupAgreement ==
  ~uncertain =>
    \A k \in Key :
      /\ Classify(LookupSuffix(mem, k), LookupReplies(mem, k)) = ExpectedOutcome(k)
      /\ Classify(LookupSuffixID(mem, CanonicalID(k)), LookupRepliesID(mem, CanonicalID(k))) = ExpectedOutcome(k)

\* A fenced key is never admitted, and an evicted success is never fenced over.
FenceIrreversible ==
  \A k \in fencedKeys : ~\E i \in 1..Len(history) : history[i].reqKey = k /\ history[i].kind = "ok"

\* After reload or acked save, memory equals storage and ceilings cover active-draft commits.
ReloadPreservesEvidence ==
  ~uncertain =>
    /\ mem = store
    /\ \A i \in 1..Len(history) :
         history[i].reqKey.draft = store.draft => store.ceilings[history[i].reqKey.seat] >= history[i].reqKey.seq
=============================================================================
