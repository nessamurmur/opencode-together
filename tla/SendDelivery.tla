---------------------------- MODULE SendDelivery ----------------------------
EXTENDS Naturals, FiniteSets
\* Send through freeze, single-worker claim, prompt, cancel, revert, lost save
\* acks, receipt retry, crash, legacy missing receipt, reconcile and replacement.
\* One server writes storage; power loss and hand-edited storage are out of scope.
CONSTANTS MaxEdits
Drafts == {1, 2}
Seats == {1, 2}
NoFreeze == [id |-> 0, sender |-> 0, version |-> 0, text |-> 0, msgId |-> 0, proof |-> <<0, 0, 0>>]
NoClose == [kind |-> "none", freezeId |-> 0, reconciledBy |-> 0, retainedText |-> 0]
IdleWorker == [state |-> "idle", freezeId |-> 0, observedClaim |-> FALSE]
BlankDraft(d, pred, ver) == [draft |-> d, predecessor |-> pred, version |-> ver, text |-> ver, phase |-> "open", freeze |-> NoFreeze, claim |-> "none", close |-> NoClose]
VARIABLES store, mem, uncertain, worker, members, oracle
vars == <<store, mem, uncertain, worker, members, oracle>>

\* Single-rule hooks overridden by SendDeliveryMutant.
CanEdit(m) == m.phase = "open" /\ m.version < MaxEdits
EditFreeze(f, nv) == f
CanFreeze(m, s) == s \in members /\ m.phase = "open" /\ m.version > 0 /\ oracle.rev[s] = m.version
FreezeVersion(m) == m.version
CanClaim(m, sm) == m.phase = "frozen" /\ m.claim = "none"
ClaimWorkerOnLostAck(fid) == IdleWorker
ReloadWorker(s) == IdleWorker
AcceptedAfterCancel(acc, st, w, ck) == acc
CheckCloseOnRetry(s, fid) == s.phase = "delivered" /\ s.close.freezeId = fid
RetryCloseNextWorker(w, lostAck) == [w EXCEPT !.state = "retry_close"]
CanPublishSentBy(m, w) == m.phase = "delivered" /\ oracle.sentBy[m.draft] = 0
CanReconcile(m, w) == w.state = "idle" /\ m.phase = "frozen" /\ m.claim \in {"claimed", "legacy"}
ReconcileNextWorker(w) == w
ReconciledBy(s) == s
ReconcileRetainedText(m) == m.freeze.text
CanReplace(m) == m.phase \in {"delivered", "delivery_unknown"}
ReplacementVersion(m) == 0
CanLeave(w) == TRUE
CanReadOrSweep(w) == TRUE
SweepCallsPrompt(m, w, o) == FALSE

FreezeRecord == [id : {0} \cup Drafts, sender : {0} \cup Seats, version : 0..MaxEdits, text : 0..MaxEdits, msgId : {0} \cup Drafts, proof : ({0} \cup Drafts) \X ({0} \cup Seats) \X (0..MaxEdits)]
CloseRecord == [kind : {"none", "delivered", "delivery_unknown"}, freezeId : {0} \cup Drafts, reconciledBy : {0} \cup Seats, retainedText : 0..MaxEdits]
RoomState == [draft : Drafts, predecessor : {0, 1}, version : 0..MaxEdits, text : 0..MaxEdits, phase : {"open", "frozen", "delivered", "delivery_unknown"}, freeze : FreezeRecord, claim : {"none", "claimed", "legacy"}, close : CloseRecord]
WorkerState == [state : {"idle", "claimed", "prompting", "accepted", "retry_close"}, freezeId : {0} \cup Drafts, observedClaim : BOOLEAN]

TypeOK ==
  /\ store \in RoomState /\ mem \in RoomState /\ uncertain \in BOOLEAN /\ worker \in WorkerState /\ members \in SUBSET Seats
  /\ oracle.msg \in [Drafts -> {"absent", "present", "cancelled", "reverted"}] /\ oracle.calls \in [Drafts -> Nat]
  /\ oracle.accepted \in [Drafts -> Nat] /\ oracle.everAcc \subseteq Drafts /\ oracle.ver \in [Drafts -> 0..MaxEdits]
  /\ oracle.rev \in [Seats -> 0..MaxEdits] /\ oracle.frozenRev \in [Drafts -> 0..MaxEdits]
  /\ oracle.freeze \in [Drafts -> FreezeRecord] /\ oracle.claimObs \subseteq Drafts
  /\ oracle.close \in [Drafts -> CloseRecord] /\ oracle.closeWrites \in [Drafts -> Nat]
  /\ oracle.recBy \in [Drafts -> {0} \cup Seats] /\ oracle.recMem \in [Drafts -> SUBSET Seats]
  /\ oracle.recDrained \in [Drafts -> BOOLEAN] /\ oracle.sentBy \in [Drafts -> {0} \cup Seats]
  /\ oracle.created \subseteq Drafts /\ oracle.pred \in [Drafts -> {0, 1}] /\ oracle.legacy \subseteq Drafts
  /\ oracle.nonPromptPrompted \in BOOLEAN /\ oracle.nonPromptInFlight \in BOOLEAN

Init ==
  /\ store = BlankDraft(1, 0, 0) /\ mem = store /\ uncertain = FALSE /\ worker = IdleWorker /\ members = Seats
  /\ oracle = [msg |-> [d \in Drafts |-> "absent"], calls |-> [d \in Drafts |-> 0],
       accepted |-> [d \in Drafts |-> 0], everAcc |-> {}, ver |-> [d \in Drafts |-> 0],
       rev |-> [s \in Seats |-> 0], frozenRev |-> [d \in Drafts |-> 0], freeze |-> [d \in Drafts |-> NoFreeze],
       claimObs |-> {}, close |-> [d \in Drafts |-> NoClose], closeWrites |-> [d \in Drafts |-> 0],
       recBy |-> [d \in Drafts |-> 0], recMem |-> [d \in Drafts |-> {}], recDrained |-> [d \in Drafts |-> FALSE],
       sentBy |-> [d \in Drafts |-> 0], created |-> {1}, pred |-> [d \in Drafts |-> 0], legacy |-> {},
       nonPromptPrompted |-> FALSE, nonPromptInFlight |-> FALSE]

Edit(s) ==
  /\ ~uncertain /\ s \in members /\ CanEdit(mem)
  /\ LET nv == mem.version + 1
         nf == IF mem.freeze = NoFreeze THEN NoFreeze ELSE EditFreeze(mem.freeze, nv)
         nxt == [mem EXCEPT !.version = nv, !.text = nv, !.freeze = nf]
     IN store' = nxt /\ mem' = nxt /\ oracle' = [oracle EXCEPT !.ver[mem.draft] = IF mem.phase = "open" THEN nv ELSE @]
  /\ UNCHANGED <<uncertain, worker, members>>
Review(s) ==
  /\ ~uncertain /\ s \in members /\ mem.phase = "open" /\ mem.version > 0 /\ oracle.rev[s] # mem.version
  /\ oracle' = [oracle EXCEPT !.rev[s] = mem.version] /\ UNCHANGED <<store, mem, uncertain, worker, members>>
ImportLegacy ==
  /\ ~uncertain /\ worker.state = "idle" /\ mem.draft = 1 /\ mem.phase = "open" /\ mem.version = 0 /\ oracle.freeze[1] = NoFreeze
  /\ LET f == [id |-> 1, sender |-> 1, version |-> 1, text |-> 1, msgId |-> 1, proof |-> <<1, 1, 1>>]
         nxt == [mem EXCEPT !.version = 1, !.text = 1, !.phase = "frozen", !.freeze = f, !.claim = "legacy"]
     IN store' = nxt /\ mem' = nxt /\ oracle' = [oracle EXCEPT !.ver[1] = 1, !.freeze[1] = f, !.legacy = @ \cup {1}]
  /\ UNCHANGED <<uncertain, worker, members>>
Freeze(s) ==
  /\ ~uncertain /\ CanFreeze(mem, s)
  /\ LET d == mem.draft
         fv == FreezeVersion(mem)
         f == [id |-> d, sender |-> s, version |-> fv, text |-> fv, msgId |-> d, proof |-> <<d, s, fv>>]
         nxt == [mem EXCEPT !.phase = "frozen", !.freeze = f, !.claim = "none"]
         exp == [id |-> d, sender |-> s, version |-> oracle.ver[d], text |-> oracle.ver[d], msgId |-> d, proof |-> <<d, s, oracle.ver[d]>>]
     IN /\ store' = nxt
        /\ oracle' = [oracle EXCEPT !.freeze[d] = IF @ = NoFreeze THEN exp ELSE @,
             !.frozenRev[d] = IF oracle.freeze[d] = NoFreeze THEN oracle.rev[s] ELSE @, !.rev = [t \in Seats |-> 0]]
        /\ ((mem' = nxt /\ uncertain' = FALSE) \/ (UNCHANGED mem /\ uncertain' = TRUE))
  /\ UNCHANGED <<worker, members>>
ClaimAttempt ==
  /\ ~uncertain /\ worker.state = "idle" /\ CanClaim(mem, oracle.msg)
  /\ LET fid == mem.freeze.id
         nxt == [mem EXCEPT !.claim = "claimed"]
         lostW == ClaimWorkerOnLostAck(fid)
     IN /\ store' = nxt
        /\ \/ (mem' = nxt /\ uncertain' = FALSE /\ worker' = [state |-> "claimed", freezeId |-> fid, observedClaim |-> TRUE]
               /\ oracle' = [oracle EXCEPT !.claimObs = IF mem.claim = "none" THEN @ \cup {fid} ELSE @])
           \/ (UNCHANGED mem /\ uncertain' = TRUE /\ worker' = lostW
               /\ oracle' = IF lostW.state = "prompting" THEN [oracle EXCEPT !.calls[fid] = @ + 1] ELSE oracle)
  /\ UNCHANGED members
StartPrompt ==
  /\ worker.state = "claimed" /\ worker' = [worker EXCEPT !.state = "prompting"]
  /\ oracle' = [oracle EXCEPT !.calls[worker.freezeId] = @ + 1] /\ UNCHANGED <<store, mem, uncertain, members>>
PromptOutcome ==
  /\ worker.state = "prompting"
  /\ LET d == worker.freezeId IN
     \/ (oracle' = [oracle EXCEPT !.accepted[d] = @ + 1, !.everAcc = @ \cup {d}, !.msg[d] = "present"] /\ worker' = [worker EXCEPT !.state = "accepted"])
     \/ (UNCHANGED oracle /\ worker' = IdleWorker)
     \/ (oracle' = [oracle EXCEPT !.accepted[d] = @ + 1, !.everAcc = @ \cup {d}, !.msg[d] = "present"] /\ worker' = IdleWorker)
  /\ UNCHANGED <<store, mem, uncertain, members>>
CancelOrRevert(d) ==
  /\ oracle.msg[d] = "present"
  /\ \E st \in {"cancelled", "reverted"} :
       oracle' = [oracle EXCEPT !.msg[d] = st, !.accepted[d] = AcceptedAfterCancel(@, st, worker, oracle.close[d].kind)]
  /\ UNCHANGED <<store, mem, uncertain, worker, members>>
PersistDeliveredClose ==
  /\ ~uncertain /\ worker.state = "accepted" /\ mem.phase = "frozen" /\ mem.freeze.id = worker.freezeId
  /\ LET d == mem.draft
         c == [kind |-> "delivered", freezeId |-> mem.freeze.id, reconciledBy |-> 0, retainedText |-> mem.freeze.text]
         nxt == [mem EXCEPT !.phase = "delivered", !.close = c]
         rec == [oracle EXCEPT !.close[d] = IF @ = NoClose THEN c ELSE @, !.closeWrites[d] = @ + 1]
     IN \/ (store' = nxt /\ mem' = nxt /\ uncertain' = FALSE /\ oracle' = rec /\ worker' = IdleWorker)
        \/ (store' = nxt /\ UNCHANGED mem /\ uncertain' = TRUE /\ oracle' = rec /\ worker' = RetryCloseNextWorker(worker, TRUE))
        \/ (UNCHANGED <<store, mem, uncertain, oracle>> /\ worker' = RetryCloseNextWorker(worker, FALSE))
  /\ UNCHANGED members
RetryReceipt ==
  /\ worker.state = "retry_close"
  /\ LET d == worker.freezeId
         c == [kind |-> "delivered", freezeId |-> store.freeze.id, reconciledBy |-> 0, retainedText |-> store.freeze.text]
         nxt == [store EXCEPT !.phase = "delivered", !.close = c]
     IN IF CheckCloseOnRetry(store, d) THEN mem' = store /\ uncertain' = FALSE /\ worker' = IdleWorker /\ UNCHANGED <<store, oracle>>
        ELSE store' = nxt /\ mem' = nxt /\ uncertain' = FALSE /\ worker' = IdleWorker
             /\ oracle' = [oracle EXCEPT !.close[d] = IF @ = NoClose THEN c ELSE @, !.closeWrites[d] = @ + 1]
  /\ UNCHANGED members
PublishSentBy ==
  /\ ~uncertain /\ CanPublishSentBy(mem, worker)
  /\ oracle' = [oracle EXCEPT !.sentBy[mem.draft] = mem.freeze.sender] /\ UNCHANGED <<store, mem, uncertain, worker, members>>
Reconcile(s) ==
  /\ ~uncertain /\ s \in members /\ CanReconcile(mem, worker)
  /\ LET d == mem.draft
         c == [kind |-> "delivery_unknown", freezeId |-> mem.freeze.id,
               reconciledBy |-> ReconciledBy(s), retainedText |-> ReconcileRetainedText(mem)]
         nxt == [mem EXCEPT !.phase = "delivery_unknown", !.close = c]
     IN /\ store' = nxt
        /\ oracle' = [oracle EXCEPT !.close[d] = IF @ = NoClose THEN c ELSE @, !.closeWrites[d] = @ + 1,
             !.recBy[d] = IF @ = 0 THEN s ELSE @, !.recMem[d] = IF oracle.close[d] = NoClose THEN members ELSE @,
             !.recDrained[d] = IF oracle.close[d] = NoClose THEN worker.state = "idle" ELSE @]
        /\ ((mem' = nxt /\ uncertain' = FALSE) \/ (UNCHANGED mem /\ uncertain' = TRUE))
  /\ worker' = ReconcileNextWorker(worker) /\ UNCHANGED members
ReplaceDraft ==
  /\ ~uncertain /\ worker.state = "idle" /\ mem.draft = 1 /\ CanReplace(mem)
  /\ LET nxt == BlankDraft(2, mem.draft, ReplacementVersion(mem))
     IN store' = nxt /\ mem' = nxt /\ oracle' = [oracle EXCEPT !.created = @ \cup {2}, !.pred[2] = mem.draft, !.rev = [t \in Seats |-> 0]]
  /\ UNCHANGED <<uncertain, worker, members>>
CrashOrReload ==
  /\ uncertain \/ worker.state # "idle" \/ mem # store
  /\ mem' = store /\ uncertain' = FALSE /\ worker' = ReloadWorker(store)
  /\ oracle' = [oracle EXCEPT !.claimObs = IF worker.state = "claimed" /\ oracle.calls[worker.freezeId] = 0 THEN @ \ {worker.freezeId} ELSE @]
  /\ UNCHANGED <<store, members>>
Leave(s) ==
  /\ s \in members /\ CanLeave(worker) /\ members' = members \ {s}
  /\ oracle' = [oracle EXCEPT !.rev[s] = IF store.phase = "open" THEN 0 ELSE @] /\ UNCHANGED <<store, mem, uncertain, worker>>
Join(s) == s \notin members /\ members' = members \cup {s} /\ UNCHANGED <<store, mem, uncertain, worker, oracle>>
Read ==
  /\ CanReadOrSweep(worker) /\ oracle' = IF worker.state = "prompting" THEN [oracle EXCEPT !.nonPromptInFlight = TRUE] ELSE oracle
  /\ UNCHANGED <<store, mem, uncertain, worker, members>>
Sweep ==
  /\ CanReadOrSweep(worker)
  /\ oracle' = IF SweepCallsPrompt(mem, worker, oracle) THEN [oracle EXCEPT !.calls[mem.draft] = @ + 1, !.nonPromptPrompted = TRUE]
               ELSE IF worker.state = "prompting" THEN [oracle EXCEPT !.nonPromptInFlight = TRUE] ELSE oracle
  /\ UNCHANGED <<store, mem, uncertain, worker, members>>

Next ==
  \/ \E s \in Seats : Edit(s) \/ Review(s) \/ Freeze(s) \/ Reconcile(s) \/ Leave(s) \/ Join(s)
  \/ \E d \in Drafts : CancelOrRevert(d)
  \/ ImportLegacy \/ ClaimAttempt \/ StartPrompt \/ PromptOutcome \/ PersistDeliveredClose
  \/ RetryReceipt \/ PublishSentBy \/ ReplaceDraft \/ CrashOrReload \/ Read \/ Sweep
Spec == Init /\ [][Next]_vars

ImmutableFreeze ==
  /\ \A d \in Drafts : oracle.freeze[d] # NoFreeze =>
       /\ oracle.freeze[d].id = d /\ oracle.freeze[d].sender \in Seats /\ oracle.freeze[d].version \in 1..MaxEdits
       /\ oracle.freeze[d].version = oracle.ver[d] /\ oracle.freeze[d].text = oracle.ver[d] /\ oracle.freeze[d].msgId = d
       /\ oracle.freeze[d].proof = <<d, oracle.freeze[d].sender, oracle.ver[d]>> /\ (d \notin oracle.legacy => oracle.frozenRev[d] = oracle.ver[d])
  /\ LET d == store.draft IN oracle.freeze[d] # NoFreeze => store.freeze = oracle.freeze[d] /\ store.version = oracle.freeze[d].version /\ store.text = oracle.freeze[d].text /\ store.phase # "open"
  /\ \A d \in Drafts : oracle.close[d].kind = "delivery_unknown" => oracle.close[d].retainedText = oracle.freeze[d].text
AtMostOnePrompt ==
  \A d \in Drafts : oracle.calls[d] <= 1 /\ oracle.accepted[d] <= 1 /\ oracle.accepted[d] <= oracle.calls[d] /\ ((oracle.msg[d] # "absent" \/ d \in oracle.everAcc) => oracle.accepted[d] = 1)
ClaimBeforePrompt ==
  /\ ~oracle.nonPromptPrompted /\ (worker.state = "prompting" => ENABLED Read /\ ENABLED Sweep /\ (\A s \in members : ENABLED Leave(s)))
  /\ \A d \in Drafts : oracle.calls[d] > 0 => d \in oracle.claimObs /\ oracle.freeze[d] # NoFreeze /\ d \notin oracle.legacy /\ (store.draft = d => store.claim = "claimed")
  /\ worker.state \in {"prompting", "accepted", "retry_close"} => worker.observedClaim /\ worker.freezeId \in oracle.claimObs /\ worker.freezeId = store.draft /\ store.freeze # NoFreeze /\ store.claim = "claimed" /\ store.draft \notin oracle.legacy
DeliveredCloseBeforeSentBy ==
  /\ \A d \in Drafts : oracle.sentBy[d] # 0 => oracle.close[d].kind = "delivered" /\ oracle.close[d].freezeId = oracle.freeze[d].id /\ oracle.sentBy[d] = oracle.freeze[d].sender /\ oracle.accepted[d] > 0
  /\ store.phase = "delivered" => store.close.kind = "delivered" /\ store.close.freezeId = store.freeze.id /\ oracle.accepted[store.draft] > 0
  /\ store.phase = "delivery_unknown" => store.close.kind = "delivery_unknown" /\ store.close.freezeId = store.freeze.id /\ store.close.reconciledBy \in Seats /\ oracle.sentBy[store.draft] = 0
SingleClosePerFreeze ==
  /\ \A d \in Drafts : oracle.closeWrites[d] <= 1
  /\ \A d \in Drafts : (store.draft = d /\ store.close.kind # "none") => store.close = oracle.close[d] /\ store.freeze # NoFreeze /\ store.close.freezeId = store.freeze.id
  /\ store.phase = "delivery_unknown" => worker.state = "idle"
  /\ \A d \in Drafts : oracle.close[d].kind = "delivery_unknown" => oracle.recDrained[d] /\ oracle.close[d].reconciledBy \in oracle.recMem[d] /\ oracle.close[d].reconciledBy = oracle.recBy[d]
NoReplacementBeforeClose ==
  /\ 2 \in oracle.created => oracle.close[1].kind \in {"delivered", "delivery_unknown"} /\ oracle.pred[2] = 1
  /\ store.draft = 2 => oracle.close[1].kind \in {"delivered", "delivery_unknown"} /\ store.predecessor = 1 /\ (store.phase = "open" => store.version = oracle.ver[2] /\ store.text = oracle.ver[2])
  /\ oracle.freeze[2] # NoFreeze => 2 \in oracle.created /\ oracle.close[1].kind \in {"delivered", "delivery_unknown"} /\ oracle.ver[2] > 0 /\ oracle.frozenRev[2] = oracle.ver[2]
=============================================================================
