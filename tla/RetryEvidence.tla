--------------------------- MODULE RetryEvidence ---------------------------
EXTENDS Naturals, FiniteSets, Sequences
CONSTANTS RecordCap, ReplyCap, MaxSeq, MaxSteps
VARIABLES store, mem, uncertain, history, lastReply, steps
vars == <<store, mem, uncertain, history, lastReply, steps>>

\* One writer, one room. Offsets count decisions and versions count successful edits.
Seats == {1, 2}
Key == [draft : {1, 2}, seat : Seats, seq : 1..MaxSeq]
CanonicalID(k) == <<"v2", k.draft, k.seat, k.seq>>
Input(k, m, b) == [protocol |-> "v2", room |-> 1, method |-> m, draft |-> k.draft,
  seat |-> k.seat, seq |-> k.seq, base |-> b, expectedVersion |-> b, ranges |-> IF m = "send" THEN <<>> ELSE <<0, 0, "A">>]
Items(s) == {s[i] : i \in 1..Len(s)}
Trim(s, n) == IF Len(s) > n THEN Tail(s) ELSE s
Find(s, k) == {e \in Items(s) : e.key = k}
ByID(s, k) == {e \in Items(s) : e.reqId = CanonicalID(k)}

\* Single-rule substitutions in RetryEvidenceMutant.
StoredKey(k) == k
MatchKey(e, k) == e.key = k
SameInput(a, b) == a = b
CheckExpired(st, k) == k.draft = st.draft /\ k.seq <= st.ceilings[k.seat]
CanFence(st, k) == k.seq > st.ceilings[k.seat]
FenceCeilings(cs, k) == [cs EXCEPT ![k.seat] = k.seq]
NextHorizon(rs) == rs[1].ver
Stale(b, horizon) == b < horizon
KeepSuffix(s) == Trim(s, RecordCap)
FailedSaveState(cur, nxt) == cur
ReloadMem(durable, current, lostAck) == durable
AfterLoss(st) == st
LookupSuffix(st, k) == Find(st.suffix, k)
LookupReplies(st, k) == Find(st.replies, k)
Classify(s, r) == IF s # {} THEN "record" ELSE IF r # {} THEN "historical" ELSE "unknown"
ResolveProof(status) == status

\* A miss never authorizes another submission. Only complete replay through a
\* resolve barrier can exclude the key for a caller with a pre-dispatch offset.
Outcome(s, r) == [status |-> Classify(s, r), proof |-> s \cup r, retry |-> FALSE]
Lookup(st, k) == Outcome(LookupSuffix(st, k), LookupReplies(st, k) \cup Find(st.pin, k))
Blank(d) == [draft |-> d, version |-> 0, phase |-> "open", suffix |-> <<>>, replies |-> <<>>,
             pin |-> <<>>, ceilings |-> [s \in Seats |-> 0], horizon |-> 0, evicted |-> FALSE]
NoReply == [status |-> "none"]
Init ==
  /\ store = Blank(1) /\ mem = store /\ uncertain = FALSE
  /\ history = <<>> /\ lastReply = NoReply /\ steps = 0

AppendDecision(st, e) ==
  LET k == e.key
      rs == Trim(Append(st.replies, e), ReplyCap)
      full == Len(st.replies) = ReplyCap
  IN [st EXCEPT !.version = e.ver, !.suffix = KeepSuffix(Append(@, e)), !.replies = rs,
       !.horizon = IF full THEN NextHorizon(rs) ELSE @, !.evicted = full,
       !.ceilings = IF e.kind = "fenced" THEN FenceCeilings(@, k) ELSE [@ EXCEPT ![k.seat] = k.seq],
       !.phase = IF e.kind = "freeze" THEN "frozen" ELSE @,
       !.pin = IF e.kind = "freeze" THEN <<e>> ELSE @]

ReadOnly(r) == lastReply' = r /\ UNCHANGED <<store, mem, uncertain, history>>
Admit(k, fp, kind) ==
  ReadOnly([status |-> "admitted", entry |->
    [id |-> Len(history)+1, key |-> k, reqId |-> CanonicalID(k), fp |-> fp,
     kind |-> kind, ver |-> IF kind = "ok" THEN mem.version+1 ELSE mem.version]])

\* Only a complete generation enters history. While awaiting the storage ack,
\* a crash can recover it but the queue cannot serve stale memory.
Save ==
  /\ lastReply.status = "admitted" /\ UNCHANGED steps
  /\ LET e == lastReply.entry
         k == StoredKey(e.key)
         nxt == AppendDecision(mem, [e EXCEPT !.key = k, !.reqId = CanonicalID(k)])
     IN \/ /\ store' = nxt /\ history' = Append(history, e) /\ UNCHANGED mem
           /\ uncertain' = TRUE /\ lastReply' = [status |-> "written"]
        \/ /\ store' = FailedSaveState(store, nxt) /\ mem' = store'
           /\ UNCHANGED <<uncertain, history>> /\ lastReply' = NoReply

StorageAck ==
  /\ lastReply.status = "written" /\ UNCHANGED <<store, history, steps>>
  /\ \/ mem' = store /\ uncertain' = FALSE /\ lastReply' = [status |-> "pending"]
     \/ UNCHANGED <<mem, uncertain>> /\ lastReply' = NoReply

RPC ==
  /\ lastReply.status = "pending" /\ UNCHANGED <<uncertain, history, steps>>
  /\ LET e == mem.replies[Len(mem.replies)]
     IN \/ /\ lastReply' = [status |-> e.kind, proof |-> {e}] /\ UNCHANGED <<store, mem>>
        \/ /\ lastReply' = [status |-> "lost"] /\ store' = AfterLoss(store) /\ mem' = store'

Writable(k) == k.draft = mem.draft /\ mem.phase = "open"
Retry(k, fp, e) ==
  LET same == SameInput(fp, e.fp)
      status == IF ~same THEN "conflict" ELSE IF e \in Items(mem.replies) THEN "replay" ELSE "historical"
  IN ReadOnly([status |-> status, key |-> k, fp |-> fp, matched |-> e, proof |-> IF same THEN {e} ELSE {}])

RetryInputs(fp) ==
  {fp, [fp EXCEPT !.base = 1+@], [fp EXCEPT !.ranges = <<0,0,"B">>],
   [fp EXCEPT !.expectedVersion = 1+@], [fp EXCEPT !.method = IF @ = "send" THEN "update" ELSE "send"]}

Submit(k) ==
  LET evidence == Items(mem.replies) \cup Items(mem.suffix) \cup Items(mem.pin)
      hits == {e \in evidence : MatchKey(e, k)}
  IN IF hits # {} THEN
       \E e \in hits : \E fp \in RetryInputs([e.fp EXCEPT !.seat = k.seat]) : Retry(k, fp, e)
     ELSE IF CheckExpired(mem, k) THEN ReadOnly([status |-> "request_expired", key |-> k])
     ELSE IF ~Writable(k) THEN ReadOnly([status |-> "draft_sent", key |-> k])
     ELSE \/ \E b \in 0..mem.version :
               Admit(k, Input(k, "update", b), IF mem.evicted /\ Stale(b, mem.horizon) THEN "stale_base" ELSE "ok")
          \/ mem.version > 0 /\ Admit(k, Input(k, "send", mem.version), "freeze")

ReplayExcludes(k, start, cursor) ==
  \A i \in (start+1)..cursor : \E e \in Items(mem.suffix) : e.id = i /\ e.key # k
Resolve(k) ==
  LET out == Lookup(mem, k)
  IN IF out.status # "unknown" THEN
       ReadOnly([status |-> "resolved", key |-> k, proof |-> out.proof,
                 result |-> ResolveProof(out.status)])
     ELSE IF Writable(k) /\ CanFence(mem, k) THEN
       \E m \in {"update","send"} : Admit(k, Input(k, m, mem.version), "fenced")
     ELSE \E start \in 0..Len(history) :
       /\ \A e \in Find(history, k) : e.id > start
       /\ ReadOnly([status |-> "barrier", key |-> k, result |-> "unknown", cursor |-> Len(history),
                    start |-> start, retry |-> ReplayExcludes(k, start, Len(history))])

\* Keep the latest Send proof through close and rollover. Lifecycle steps
\* abstract away non-decision records, prompt delivery and publication.
Lifecycle ==
  /\ UNCHANGED <<history, uncertain>> /\ lastReply' = NoReply
  /\ \/ mem.phase = "frozen" /\ store' = [mem EXCEPT !.phase = "closed"]
     \/ mem.phase = "closed" /\ mem.draft = 1
        /\ store' = [Blank(2) EXCEPT !.suffix = mem.suffix, !.pin = mem.pin]
  /\ mem' = store'
Reload ==
  /\ mem' = ReloadMem(store, mem, uncertain /\ lastReply.status = "none") /\ uncertain' = FALSE
  /\ lastReply' = NoReply /\ UNCHANGED <<store, history, steps>>
Next ==
  \/ Save \/ StorageAck \/ RPC \/ Reload
  \/ /\ ~uncertain /\ lastReply.status \notin {"admitted","pending"}
     /\ \/ Lifecycle /\ UNCHANGED steps
        \/ /\ steps < MaxSteps /\ steps' = steps+1
           /\ \E k \in Key : k.draft <= mem.draft /\ (Submit(k) \/ Resolve(k))
Spec == Init /\ [][Next]_vars

\* Oracle uses only durable decisions and the active draft. Compute membership
\* by offset, independently of trimming, lookup predicates and classification.
Active == SelectSeq(history, LAMBDA e : e.key.draft = store.draft)
Horizon(h) == IF Len(h) > ReplyCap THEN h[Len(h)-ReplyCap+1].ver ELSE 0
Suffix == {e \in Items(history) : e.id + RecordCap > Len(history)}
Replies == {e \in Items(Active) : e.id + ReplyCap > Len(history)}
Freezes == SelectSeq(history, LAMBDA e : e.kind = "freeze")
Pins == IF Freezes = <<>> THEN {} ELSE {Freezes[Len(Freezes)]}
ExpectedOutcome(k) ==
  LET records == {e \in Suffix : e.key = k}
      other == {e \in Replies \cup Pins : e.key = k}
  IN [status |-> IF records # {} THEN "record" ELSE IF other = {} THEN "unknown" ELSE "historical",
      proof |-> records \cup other, retry |-> FALSE]
Covered(k) == \E e \in Items(history) :
  e.key.draft = k.draft /\ e.key.seat = k.seat /\ e.key.seq >= k.seq
CoveredActive(k) == k.draft = store.draft /\ Covered(k)

TypeOK ==
  /\ steps \in 0..MaxSteps /\ uncertain \in BOOLEAN /\ store.draft \in {1,2}
  /\ store.ceilings \in [Seats -> 0..MaxSeq] /\ store.version \in Nat /\ store.horizon \in Nat
  /\ Len(store.suffix) <= RecordCap /\ Len(store.replies) <= ReplyCap
  /\ \A e \in Items(history) : e.key \in Key /\ e.kind \in {"ok","stale_base","fenced","freeze"}
UniqueDecision == Cardinality({e.key : e \in Items(history)}) = Len(history)
IdentityBinding ==
  /\ \A e \in Items(store.suffix) \cup Items(store.replies) \cup Items(store.pin) : e = history[e.id]
  /\ \A e \in Items(history) :
       /\ e.reqId = <<e.fp.protocol, e.fp.draft, e.fp.seat, e.fp.seq>>
       /\ e.fp = Input(e.key, e.fp.method, e.fp.base)
NoSeatAlias == lastReply.status \in {"replay","historical","conflict"} => lastReply.matched.key = lastReply.key
FingerprintBinding ==
  LET r == lastReply IN r.status \in {"replay","historical","conflict"} =>
    \E e \in ExpectedOutcome(r.key).proof :
      IF r.fp # e.fp THEN r.status = "conflict" /\ r.proof = {}
      ELSE r.proof = {e} /\ r.status = (IF e \in Replies THEN "replay" ELSE "historical")
NoFalseRefusal ==
  /\ lastReply.status = "request_expired" => CoveredActive(lastReply.key) /\ ExpectedOutcome(lastReply.key).proof = {}
  /\ lastReply.status = "draft_sent" =>
       ~Writable(lastReply.key) /\ ~CoveredActive(lastReply.key) /\ ExpectedOutcome(lastReply.key).proof = {}
  /\ Len(Active) > 0 =>
       LET e == Active[Len(Active)] IN e.kind = "stale_base" =>
         Len(Active) > ReplyCap+1 /\ e.fp.base < Horizon(SubSeq(Active,1,Len(Active)-1))
HorizonCorrect ==
  /\ store.evicted = (Len(Active) > ReplyCap) /\ store.horizon = Horizon(Active)
  /\ Len(Active) > ReplyCap =>
       LET prior == Horizon(SubSeq(Active,1,Len(Active)-1))
           e == Active[Len(Active)]
       IN /\ store.horizon = store.replies[1].ver /\ store.horizon >= prior
          /\ (Len(Active) > ReplyCap+1 /\ e.kind = "ok" => e.fp.base >= prior)
LookupAgreement ==
  ~uncertain => \A k \in Key :
    LET want == ExpectedOutcome(k)
    IN /\ Lookup(mem, k) = want
       /\ Outcome(ByID(mem.suffix,k), ByID(mem.replies,k) \cup ByID(mem.pin,k)) = want
FenceIrreversible ==
  \A e \in Items(history) : e.kind = "fenced" => ~\E a \in Find(history,e.key) : a.kind = "ok"
ReloadPreservesEvidence ==
  ~uncertain => mem = store /\ \A e \in Items(Active) : store.ceilings[e.key.seat] >= e.key.seq
LostReplyDurable ==
  lastReply.status = "lost" =>
    /\ Items(store.replies) = Replies /\ Items(store.suffix) = Suffix /\ Items(store.pin) = Pins
    /\ store.version = history[Len(history)].ver
ResolveAgreement ==
  LET r == lastReply IN
  /\ r.status = "admitted" /\ r.entry.kind = "fenced" =>
       Writable(r.entry.key) /\ ~Covered(r.entry.key) /\ ExpectedOutcome(r.entry.key).proof = {}
  /\ r.status = "resolved" => r.result = ExpectedOutcome(r.key).status /\ r.proof = ExpectedOutcome(r.key).proof
  /\ r.status = "barrier" =>
       /\ ExpectedOutcome(r.key).proof = {} /\ (~Writable(r.key) \/ Covered(r.key))
       /\ r.result = "unknown" /\ r.cursor = Len(history)
       /\ r.retry = (r.start + RecordCap >= r.cursor /\ Find(history,r.key) = {})
  /\ r.status = "fenced" => r.proof = {history[Len(history)]} /\ history[Len(history)].kind = "fenced"
=============================================================================
