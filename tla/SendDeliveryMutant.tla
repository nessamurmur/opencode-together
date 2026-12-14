------------------------- MODULE SendDeliveryMutant -------------------------
EXTENDS SendDelivery

CanEditFrozen(m) == m.phase \in {"open", "frozen"} /\ m.version < MaxEdits
MutateFreezeVersion(f, newVer) == [f EXCEPT !.version = newVer, !.text = newVer]
DropRetainedText(m) == 0

CanClaimAfterCancel(m, sm) ==
  m.phase = "frozen" /\ (m.claim = "none" \/ sm[m.draft] \in {"cancelled", "reverted"})
CanClaimAfterCrash(m, sm) == m.phase = "frozen" /\ m.claim \in {"none", "claimed"}
RepromptOnLostClose(w, lostAck) ==
  [w EXCEPT !.state = IF lostAck THEN "claimed" ELSE "retry_close"]

PromptOnLostClaimAck(fid) == [state |-> "prompting", freezeId |-> fid, observedClaim |-> FALSE]
CanClaimLegacy(m, sm) == m.phase = "frozen" /\ m.claim \in {"none", "legacy"}
SweepPromptsFrozen(m) == m.phase = "frozen"

PublishBeforeClose(m, w) ==
  (m.phase = "delivered" \/ w.state = "accepted") /\ oracle.sentBy[m.draft] = 0
PublishOnUnknown(m, w) ==
  m.phase \in {"delivered", "delivery_unknown"} /\ oracle.sentBy[m.draft] = 0

SkipCloseCheckOnRetry(s, fid) == FALSE
ReconcileWhileActive(m, w) == m.phase = "frozen" /\ m.claim \in {"claimed", "legacy"}

ReplaceWhileFrozen(m) == m.phase \in {"frozen", "delivered", "delivery_unknown"}
CarryVersionOnReplace(m) == m.version
=============================================================================
