------------------------- MODULE SendDeliveryMutant -------------------------
EXTENDS SendDelivery

CanEditFrozen(m) == m.phase \in {"open", "frozen"} /\ m.version < MaxEdits
MutateFreezeVersion(f, newVer) == [f EXCEPT !.version = newVer, !.text = newVer]
DropRetainedText(m) == 0
FreezeStaleVersion(m) == IF m.draft = 1 /\ m.version > 1 THEN m.version - 1 ELSE m.version
ReviewWhileAbsent(s) == TRUE
FreezeWithoutReview(m, s) == s \in members /\ m.draft = 1 /\ m.phase = "open" /\ m.version > 0

CanClaimAfterCancel(m, sm) == m.phase = "frozen" /\ (m.claim = "none" \/ (oracle.calls[m.draft] = 1 /\ sm[m.draft] \in {"cancelled", "reverted"}))
CanClaimAfterCrash(m, sm) == m.phase = "frozen" /\ (m.claim = "none" \/ (m.claim = "claimed" /\ oracle.calls[m.draft] = 1))
RepromptOnLostClose(w, lostAck) == [w EXCEPT !.state = IF lostAck THEN "claimed" ELSE "retry_close"]
EraseAcceptOnRevert(acc, st, w, ck) == IF st = "reverted" /\ ck = "none" /\ w.state = "idle" THEN 0 ELSE acc

PromptOnLostClaimAck(fid) == [id |-> 1, state |-> "prompting", freezeId |-> fid, observedClaim |-> FALSE]
PromptClaimedOnReload(s) == s.phase = "frozen" /\ s.claim = "claimed" /\ oracle.calls[s.draft] = 0
ReplacementCaller(w) == [w EXCEPT !.id = 2, !.observedClaim = FALSE]
CanClaimLegacy(m, sm) == m.phase = "frozen" /\ m.claim \in {"none", "legacy"}
SweepPromptsFrozen(m, w, o) == m.phase = "frozen" /\ m.claim = "claimed" /\ w.state = "idle" /\ o.calls[m.draft] = 0
WaitForPrompt(w) == w.state # "prompting"

PublishBeforeClose(m, w) == (m.phase = "delivered" \/ w.state = "accepted") /\ oracle.sentBy[m.draft] = 0
PublishOnUnknown(m, w) == m.phase \in {"delivered", "delivery_unknown"} /\ oracle.sentBy[m.draft] = 0

DeliverOnReconcile(d) == IF oracle.msg[d] = "present" THEN "delivered" ELSE "delivery_unknown"
ReconcileUnclaimed(m, w) == m.phase = "frozen" /\ w.state = "idle"
SkipCloseCheckOnRetry(s, fid) == FALSE
ReconcileWhileActive(m, w) == m.phase = "frozen" /\ m.claim \in {"claimed", "legacy"} /\ w.state \in {"idle", "prompting"}
ClearWorkerOnReconcile(w) == IdleWorker
WrongReconciler(s) == 3 - s

ReplaceWhileFrozen(m) == m.phase \in {"frozen", "delivered", "delivery_unknown"}
CarryVersionOnReplace(m) == m.version
=============================================================================
