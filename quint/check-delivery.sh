#!/usr/bin/env bash
# Run from a clean checkout after npm ci --prefix quint.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
quint=$here/node_modules/.bin/quint
# Keep the compiler's output directory and counterexamples out of the checkout.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
export FORCE_COLOR=0

# Each verification starts a compiler server. Ask the OS for a free port
# so the next run need not wait for the previous server to release its port.
verify() {
  local endpoint
  endpoint=$(node -e '
    const host = Object.values(require("node:os").networkInterfaces()).flat()
      .find(n => n.internal && n.family === "IPv4").address
    const server = require("node:net").createServer().listen(0, host, () => {
      console.log(host + ":" + server.address().port)
      server.close()
    })
  ')
  "$quint" verify "$@" --server-endpoint="$endpoint" --backend tlc --verbosity=3 < /dev/null
}

for file in "$here"/{EditLog,RetryEvidence,SendDelivery}*.qnt; do
  echo "== Typecheck ${file##*/}"
  "$quint" typecheck "$file"
done

sample=(--n-threads=1 --max-samples=1000 --max-steps=40)
specs=0
mutants=0

check_spec() {
  local file="$here/$1.qnt" main=$2
  shift 2
  echo "== $main"
  "$quint" test "$file" --main "$main"
  "$quint" run "$file" --main "$main" "${sample[@]}" --seed=42 --invariants "$@" >run.log || {
    cat run.log
    exit 1
  }
  grep -E '^\[ok\]|^Checked invariants|^Trace length| was observed in ' run.log
  if grep -q ' was observed in 0 trace' run.log; then
    echo "FAIL: a $main witness was never observed" >&2
    exit 1
  fi
  verify "$file" --main "$main" --invariants "$@"
  ((specs += 1))
}

# Quint 0.35 expands every instance in a file, even with --main. Keep the
# original relative imports and compile just the selected mutant in the temp dir.
cp "$here"/{EditLog,RetryEvidence,SendDelivery}.qnt .

# Quint gives TLC a single predicate q_inv. Check only the selected rule,
# and require the simulator to identify that same rule by name.
# The optional third argument replays a rare trace found in a longer simulation.
check_mutant() {
  local main=$1 rule=$2 status=0
  local file="$main.qnt"
  echo "== $main expecting $rule"
  sed -n "/^module $main {$/,/^}$/p" "$here/${main%%Mutant*}Mutant.qnt" >"$file"
  "$quint" run "$file" --main "$main" "${sample[@]}" --seed="${3:-42}" --invariants "$rule" \
    --verbosity=1 >run.log 2>&1 || status=$?
  cat run.log
  if [[ $status != 1 ]] || ! grep -Fxq "  ❌ $rule" run.log; then
    echo "FAIL: expected $main to violate $rule" >&2
    exit 1
  fi

  status=0
  verify "$file" --main "$main" --invariant="$rule" >tlc.log 2>&1 || status=$?
  if [[ $status != 1 ]] || ! grep -Fxq 'Error: Invariant q_inv is violated.' tlc.log; then
    cat tlc.log
    echo "FAIL: expected TLC to find a counterexample to $rule in $main" >&2
    exit 1
  fi
  ((mutants += 1))
  echo "OK: $main violated $rule."
}

# TLC must refute a temporal property: in a progress mutant, or in the passing
# model with too little fairness (the optional third argument names its file).
# The simulator checks no temporal properties, so only TLC runs.
check_temporal_failure() {
  local main=$1 property=$2 file=${3:-$1.qnt} status=0
  echo "== $main expecting $property to fail"
  if [[ $# -lt 3 ]]; then sed -n "/^module $main {$/,/^}$/p" "$here/${main%%Mutant*}Mutant.qnt" >"$file"; fi
  verify "$file" --main "$main" --temporal="$property" --no-invariant >tlc.log 2>&1 || status=$?
  if [[ $status != 1 ]] || ! grep -Fxq 'Error: Temporal property q_temporalProps was violated.' tlc.log; then
    cat tlc.log
    echo "FAIL: expected TLC to find a counterexample to $property in $main" >&2
    exit 1
  fi
  ((mutants += 1))
  echo "OK: $main violated $property."
}

retry=(TypeOK UniqueDecision IdentityBinding NoSeatAlias FingerprintBinding
  NoFalseRefusal HorizonCorrect LookupAgreement FenceIrreversible
  ReloadPreservesEvidence ResolveAgreement LostReplyDurable)

check_spec EditLog EditLog TypeOK Complete Gapless CheckpointFloor CheckpointHead RestartPreservesA
check_spec RetryEvidence RetryEvidence12 "${retry[@]}"
check_spec RetryEvidence RetryEvidence21 "${retry[@]}"
check_spec SendDelivery SendDelivery TypeOK ImmutableFreeze AtMostOnePrompt ClaimBeforePrompt \
  DeliveredCloseBeforeSentBy SingleClosePerFreeze NoReplacementBeforeClose

echo "== SendDelivery liveness"
verify "$here/SendDelivery.qnt" --main SendDelivery --temporal=SendEnds --no-invariant
((specs += 1))

replay_model() {
  local file="$here/$1.qnt" main=$2 traces=$3 steps=$4
  local dir="$work/itf-$main"
  mkdir -p "$dir"
  echo "== Replay $main ($traces traces, max $steps steps)"
  "$quint" run "$file" --main "$main" --mbt --n-threads=1 \
    --max-samples="$traces" --n-traces="$traces" --max-steps="$steps" --seed=42 \
    --out-itf="$dir/trace{seq}.itf.json" >/dev/null
  bun "$here/../tests/property/support/itf-replay.ts" "$main" "$dir"
}

replay_model RetryEvidence RetryEvidence12 100 40
replay_model RetryEvidence RetryEvidence21 100 40
replay_model SendDelivery SendDelivery 120 60

check_mutant EditLogMutantDropLostAck RestartPreservesA
check_mutant EditLogMutantPresenceOrder Gapless
check_mutant EditLogMutantClearHistory RestartPreservesA
check_mutant EditLogMutantRegressHead CheckpointHead
check_mutant EditLogMutantCorruptFloor CheckpointFloor
check_mutant EditLogMutantPresenceVersion CheckpointFloor
check_mutant EditLogMutantDuplicateDelta Complete

check_mutant RetryEvidenceMutantDecideTwice UniqueDecision 0x25a438
check_mutant RetryEvidenceMutantWrongIdentity IdentityBinding
check_mutant RetryEvidenceMutantAliasSeat NoSeatAlias
check_mutant RetryEvidenceMutantFailedSaveRefusal NoFalseRefusal
check_mutant RetryEvidenceMutantHorizonRefusal NoFalseRefusal 0xf58a05
check_mutant RetryEvidenceMutantStaleAtHorizon NoFalseRefusal
check_mutant RetryEvidenceMutantDraftSentFirst NoFalseRefusal
check_mutant RetryEvidenceMutantFalseNegativeSuffix LookupAgreement
check_mutant RetryEvidenceMutantFalseNegativeReply LookupAgreement
check_mutant RetryEvidenceMutantAdmitAfterFence FenceIrreversible 0x29ee92
check_mutant RetryEvidenceMutantFenceOverSuccess FenceIrreversible 0x47bc07
check_mutant RetryEvidenceMutantReloadDropsCeiling ReloadPreservesEvidence
check_mutant RetryEvidenceMutantIgnoreFingerprint FingerprintBinding
check_mutant RetryEvidenceMutantReplyUnknown LookupAgreement
check_mutant RetryEvidenceMutantShortSuffix LookupAgreement
check_mutant RetryEvidenceMutantZeroHorizon HorizonCorrect
check_mutant RetryEvidenceMutantDropLostReply LostReplyDurable
check_mutant RetryEvidenceMutantWrongResolve ResolveAgreement

check_mutant SendDeliveryMutantChangeVersion ImmutableFreeze
check_mutant SendDeliveryMutantDropRetainedText ImmutableFreeze
check_mutant SendDeliveryMutantStaleFreeze ImmutableFreeze
check_mutant SendDeliveryMutantUnreviewedFreeze ImmutableFreeze
check_mutant SendDeliveryMutantAbsentReview ImmutableFreeze
check_mutant SendDeliveryMutantRepromptCancel AtMostOnePrompt
check_mutant SendDeliveryMutantRepromptCrash AtMostOnePrompt
check_mutant SendDeliveryMutantRepromptLostClose AtMostOnePrompt
check_mutant SendDeliveryMutantEraseAcceptOnRevert AtMostOnePrompt
check_mutant SendDeliveryMutantLostClaimAckPrompt ClaimBeforePrompt
check_mutant SendDeliveryMutantRecoverClaimPrompt ClaimBeforePrompt
check_mutant SendDeliveryMutantPromptLegacy ClaimBeforePrompt
check_mutant SendDeliveryMutantSweepPrompts ClaimBeforePrompt
check_mutant SendDeliveryMutantLeaveWaitsPrompt ClaimBeforePrompt
check_mutant SendDeliveryMutantReplacementCaller ClaimBeforePrompt
check_mutant SendDeliveryMutantBlockRoom ClaimBeforePrompt
check_mutant SendDeliveryMutantEarlySentBy DeliveredCloseBeforeSentBy
check_mutant SendDeliveryMutantUnknownSentBy DeliveredCloseBeforeSentBy
check_mutant SendDeliveryMutantDeliverOnReconcile DeliveredCloseBeforeSentBy
check_mutant SendDeliveryMutantDuplicateClose SingleClosePerFreeze
check_mutant SendDeliveryMutantReconcileEarly SingleClosePerFreeze
check_mutant SendDeliveryMutantReconcileClearsWorker SingleClosePerFreeze
check_mutant SendDeliveryMutantReconcileWrongSeat SingleClosePerFreeze
check_mutant SendDeliveryMutantReconcileUnclaimed SingleClosePerFreeze
check_mutant SendDeliveryMutantReplaceEarly NoReplacementBeforeClose
check_mutant SendDeliveryMutantSkipReview NoReplacementBeforeClose

check_temporal_failure SendDeliveryMutantReconcileLegacyOnly SendEnds
check_temporal_failure SendDelivery SendEndsWithoutReconcile "$here/SendDelivery.qnt"
check_temporal_failure SendDelivery SendEndsWeakReconcile "$here/SendDelivery.qnt"

if [[ $specs != 5 || $mutants != 54 ]]; then
  echo "FAIL: expected 5 model runs and 54 mutants, got $specs and $mutants" >&2
  exit 1
fi
echo "Totals: $specs model runs passed, $mutants mutants caught."
