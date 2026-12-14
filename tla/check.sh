#!/usr/bin/env bash
# Model-check the room protocol with TLC.
#
#   tla/check.sh          every check below
#   tla/check.sh spec     the real model with each config; must pass
#   tla/check.sh mutant   each broken model; passes only if TLC reports
#                         the rule that mutant breaks violated
#
# Needs Java 11 or later on PATH. Downloads a pinned tla2tools.jar once and
# checks its SHA-256 before every run.
set -euo pipefail

TLA_VERSION=1.7.4
TLA_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
# How many configs each list must hold, so a dropped entry fails the script.
SPEC_RUNS=12
COUNTEREXAMPLES=77
# Each config the real model must pass.
SPECS=(Room.cfg RoomChat.cfg RoomView.cfg RoomLiveness.cfg Summary.cfg Lifetime.cfg LifetimeOwner.cfg LifetimeQueue.cfg EditLog.cfg RetryEvidence21.cfg RetryEvidence12.cfg SendDelivery.cfg)
# Each mutant config and the rule TLC must report violated with it.
MUTANTS=(
  "RoomMutant.cfg NoExpiredMemberShown"
  "RoomMutantGiveBack.cfg StoppedClientHoldsNoSeat"
  "RoomMutantRepeats.cfg ChatShownOnce"
  "RoomMutantOrder.cfg ChatShownInSendOrder"
  "SummaryMutantSend.cfg AtMostOneSendPerDraft"
  "SummaryMutantText.cfg SentTextHasEveryAckedEdit"
  "SummaryMutantSender.cfg SenderShownToEveryClient"
  "SummaryMutantLate.cfg NoEditLostSilently"
  "SummaryMutantOpen.cfg OneLiveDraftPerRoom"
  "LifetimeMutantStamp.cfg I1CurrentStamp"
  "LifetimeMutantOrder.cfg I2OrderResets"
  "LifetimeMutantHistory.cfg I3OneLifetime"
  "LifetimeMutantStatus.cfg I4RosterStatus"
  "LifetimeCurrentQueue.cfg I4RosterStatus"
  "LifetimeCurrentJoin.cfg I3OneLifetime"
  "LifetimeCurrentCopy.cfg I5StableOwner"
  "LifetimeMutantCopy.cfg I5StableOwner"
  "LifetimeOwnerCurrentBroadcast.cfg I5Published"
  "LifetimeOwnerCurrentHistory.cfg I3OneLifetime"
  "LifetimeOwnerMutantSweep.cfg I6PerRoomOwner"
  "LifetimeOwnerMutantStop.cfg I6PerRoomOwner"
  "LifetimeOwnerMutantSilent.cfg I9SweepAnnounced"
  "LifetimeOwnerMutantDeleted.cfg I9SweepAnnounced"
  "LifetimeOwnerMutantForgetOwner.cfg I9SweepAnnounced"
  "LifetimeQueueMutantForget.cfg I7EmptyAnchored"
  "LifetimeQueueMutantStale.cfg I8NoReuse"
  "EditLogMutantDropLostAck.cfg RestartPreservesA"
  "EditLogMutantPresenceOrder.cfg Gapless"
  "EditLogMutantClearHistory.cfg RestartPreservesA"
  "EditLogMutantRegressHead.cfg CheckpointHead"
  "EditLogMutantCorruptFloor.cfg CheckpointFloor"
  "EditLogMutantPresenceVersion.cfg CheckpointFloor"
  "EditLogMutantDuplicateDelta.cfg Complete"
  "RetryEvidenceMutantDecideTwice.cfg UniqueDecision"
  "RetryEvidenceMutantWrongIdentity.cfg IdentityBinding"
  "RetryEvidenceMutantAliasSeat.cfg NoSeatAlias"
  "RetryEvidenceMutantFailedSaveRefusal.cfg NoFalseRefusal"
  "RetryEvidenceMutantHorizonRefusal.cfg NoFalseRefusal"
  "RetryEvidenceMutantStaleAtHorizon.cfg NoFalseRefusal"
  "RetryEvidenceMutantDraftSentFirst.cfg NoFalseRefusal"
  "RetryEvidenceMutantFalseNegativeSuffix.cfg LookupAgreement"
  "RetryEvidenceMutantFalseNegativeReply.cfg LookupAgreement"
  "RetryEvidenceMutantAdmitAfterFence.cfg FenceIrreversible"
  "RetryEvidenceMutantFenceOverSuccess.cfg FenceIrreversible"
  "RetryEvidenceMutantReloadDropsCeiling.cfg ReloadPreservesEvidence"
  "RetryEvidenceMutantIgnoreFingerprint.cfg FingerprintBinding"
  "RetryEvidenceMutantReplyUnknown.cfg LookupAgreement"
  "RetryEvidenceMutantShortSuffix.cfg LookupAgreement"
  "RetryEvidenceMutantZeroHorizon.cfg HorizonCorrect"
  "RetryEvidenceMutantDropLostReply.cfg LostReplyDurable"
  "RetryEvidenceMutantWrongResolve.cfg ResolveAgreement"
  "SendDeliveryMutantChangeVersion.cfg ImmutableFreeze"
  "SendDeliveryMutantDropRetainedText.cfg ImmutableFreeze"
  "SendDeliveryMutantStaleFreeze.cfg ImmutableFreeze"
  "SendDeliveryMutantUnreviewedFreeze.cfg ImmutableFreeze"
  "SendDeliveryMutantAbsentReview.cfg ImmutableFreeze"
  "SendDeliveryMutantRepromptCancel.cfg AtMostOnePrompt"
  "SendDeliveryMutantRepromptCrash.cfg AtMostOnePrompt"
  "SendDeliveryMutantRepromptLostClose.cfg AtMostOnePrompt"
  "SendDeliveryMutantEraseAcceptOnRevert.cfg AtMostOnePrompt"
  "SendDeliveryMutantLostClaimAckPrompt.cfg ClaimBeforePrompt"
  "SendDeliveryMutantRecoverClaimPrompt.cfg ClaimBeforePrompt"
  "SendDeliveryMutantPromptLegacy.cfg ClaimBeforePrompt"
  "SendDeliveryMutantSweepPrompts.cfg ClaimBeforePrompt"
  "SendDeliveryMutantLeaveWaitsPrompt.cfg ClaimBeforePrompt"
  "SendDeliveryMutantReplacementCaller.cfg ClaimBeforePrompt"
  "SendDeliveryMutantBlockRoom.cfg ClaimBeforePrompt"
  "SendDeliveryMutantEarlySentBy.cfg DeliveredCloseBeforeSentBy"
  "SendDeliveryMutantUnknownSentBy.cfg DeliveredCloseBeforeSentBy"
  "SendDeliveryMutantDeliverOnReconcile.cfg DeliveredCloseBeforeSentBy"
  "SendDeliveryMutantDuplicateClose.cfg SingleClosePerFreeze"
  "SendDeliveryMutantReconcileEarly.cfg SingleClosePerFreeze"
  "SendDeliveryMutantReconcileClearsWorker.cfg SingleClosePerFreeze"
  "SendDeliveryMutantReconcileWrongSeat.cfg SingleClosePerFreeze"
  "SendDeliveryMutantReconcileUnclaimed.cfg SingleClosePerFreeze"
  "SendDeliveryMutantReplaceEarly.cfg NoReplacementBeforeClose"
  "SendDeliveryMutantSkipReview.cfg NoReplacementBeforeClose"
)

if [ "${#SPECS[@]}" -ne "$SPEC_RUNS" ] || [ "${#MUTANTS[@]}" -ne "$COUNTEREXAMPLES" ]; then
  echo "check.sh lists ${#SPECS[@]} model runs and ${#MUTANTS[@]} mutants; expected $SPEC_RUNS and $COUNTEREXAMPLES" >&2
  exit 1
fi

command -v java >/dev/null || { echo "check.sh needs Java 11 or later on PATH" >&2; exit 1; }

here=$(cd "$(dirname "$0")" && pwd)
cache=${TLA_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/opencode-together}
jar=$cache/tla2tools-$TLA_VERSION.jar

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

if [ ! -f "$jar" ]; then
  mkdir -p "$cache"
  curl -fsSL -o "$jar.part" "https://github.com/tlaplus/tlaplus/releases/download/v$TLA_VERSION/tla2tools.jar"
  mv "$jar.part" "$jar"
fi
if [ "$(sha256 "$jar")" != "$TLA_SHA256" ]; then
  echo "tla2tools.jar does not match the pinned SHA-256; delete $jar and retry" >&2
  exit 1
fi

# Run TLC on SPEC.tla with CONFIG. Prints TLC's output, returns TLC's exit code.
tlc() {
  local meta
  meta=$(mktemp -d)
  local status=0
  (cd "$here" && java -XX:+UseParallelGC -Xmx2g -cp "$jar" tlc2.TLC \
    -workers 2 -cleanup -metadir "$meta" \
    -config "$2" "$1") || status=$?
  rm -rf "$meta"
  return "$status"
}

check_spec() {
  local cfg module
  for cfg in "${SPECS[@]}"; do
    module=${cfg%.cfg}.tla
    if [[ $cfg == Room* ]]; then module=Room.tla; fi
    if [[ $cfg == RetryEvidence* ]]; then module=RetryEvidence.tla; fi
    echo "== $module with $cfg"
    tlc "$module" "$cfg" || {
      echo "FAIL: TLC found a room rule broken with $cfg. The trace above is the shortest path to it." >&2
      echo "Read .claude/skills/verify-room-protocol/SKILL.md to tell a real bug from a modelling error." >&2
      exit 1
    }
  done
}

check_mutant() {
  local mutant cfg rule out status module
  for mutant in "${MUTANTS[@]}"; do
    read -r cfg rule <<<"$mutant"
    module=${cfg%%Mutant*}Mutant.tla
    if [[ $cfg == LifetimeCurrent* ]]; then module=LifetimeCurrent.tla; fi
    if [[ $cfg == LifetimeOwnerCurrent* ]]; then module=LifetimeOwnerCurrent.tla; fi
    echo "== Mutant: $module with $cfg, expecting $rule violated"
    status=0
    out=$(tlc "$module" "$cfg" 2>&1) || status=$?
    echo "$out"
    # TLC exits 12 when an invariant is violated.
    if [ "$status" -eq 12 ] && grep -q "Invariant $rule is violated" <<<"$out"; then
      echo "OK: TLC caught the mutant ($rule violated)."
    else
      echo "FAIL: expected TLC to report $rule violated with $cfg (exit 12), got exit $status." >&2
      exit 1
    fi
  done
  echo "OK: $COUNTEREXAMPLES mutants caught."
}

case "${1:-all}" in
  spec) check_spec ;;
  mutant) check_mutant ;;
  all) check_spec && check_mutant && echo "Totals: $SPEC_RUNS model runs passed, $COUNTEREXAMPLES mutants caught." ;;
  *) echo "usage: $0 [spec|mutant|all]" >&2; exit 2 ;;
esac
