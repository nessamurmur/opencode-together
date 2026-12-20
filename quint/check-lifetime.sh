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

for file in "$here"/{Summary,Lifetime}*.qnt; do
  echo "== Typecheck ${file##*/}"
  "$quint" typecheck "$file"
done

passed=0
caught=0
sample=(--n-threads=1 --max-samples=1000 --max-steps=40)
check_spec() {
  local file=$here/$1.qnt
  echo "== $1"
  shift
  "$quint" test "$file"
  "$quint" run "$file" "${sample[@]}" --seed=42 --invariants "$@" >run.log || {
    cat run.log
    exit 1
  }
  grep -E '^\[ok\]|^Checked invariants|^Trace length| was observed in ' run.log
  if grep -q ' was observed in 0 trace' run.log; then
    echo "FAIL: a witness was never observed in ${file##*/}" >&2
    exit 1
  fi
  verify "$file" --invariants "$@"
  ((passed += 1))
}

# The module name is the file stem plus the config suffix. Replay the
# simulator's seeds for rare interleavings without restricting TLC's search.
check_mutant() {
  local file=$here/$1.qnt main=$1$2 rule=$3 seed=${4:-42} status=0
  echo "== $main expecting $rule"
  "$quint" run "$file" --main "$main" "${sample[@]}" --seed="$seed" --invariants "$rule" \
    --verbosity=1 >run.log 2>&1 || status=$?
  cat run.log
  if [[ $status != 1 ]] || ! grep -Fxq "  ❌ $rule" run.log; then
    echo "FAIL: expected $main to violate $rule" >&2
    exit 1
  fi

  # TLC calls the combined predicate q_inv. Give it exactly one rule.
  status=0
  verify "$file" --main "$main" --invariant="$rule" >tlc.log 2>&1 || status=$?
  if [[ $status != 1 ]] || ! grep -Fxq 'Error: Invariant q_inv is violated.' tlc.log; then
    cat tlc.log
    echo "FAIL: expected TLC to find a counterexample to $rule in $main" >&2
    exit 1
  fi
  echo "OK: $main violated $rule."
  ((caught += 1))
}

check_spec Summary AtMostOneSendPerDraft SentTextHasEveryAckedEdit SenderShownToEveryClient \
  NoEditLostSilently OneLiveDraftPerRoom
check_spec Lifetime I1CurrentStamp I2OrderResets I3OneLifetime I4RosterStatus I5StableOwner
check_spec LifetimeOwner I1Lifetime I2OrderResets I3OneLifetime I5Published I6PerRoomOwner I9SweepAnnounced
check_spec LifetimeQueue I7EmptyAnchored I8NoReuse

# Replay simulator traces through the room server. LifetimeReplay leaves out the
# two LifetimeOwner interleavings where code and model disagree.
replay_model() {
  local file=$here/$1.qnt main=$2 step=$3 steps=$4 dir=$work/itf-$2
  mkdir -p "$dir"
  echo "== Replay $main (600 traces, max $steps steps)"
  "$quint" run "$file" --main "$main" --step "$step" --mbt --n-threads=1 \
    --max-samples=600 --n-traces=600 --max-steps="$steps" --seed=42 \
    --out-itf="$dir/trace{seq}.itf.json" >/dev/null
  bun "$here/../tests/property/support/itf-replay.ts" "${main%Replay}" "$dir"
}

replay_model Lifetime Lifetime step 60
replay_model LifetimeReplay LifetimeOwnerReplay replayStep 30
replay_model LifetimeQueue LifetimeQueue step 40

check_mutant SummaryMutant Send AtMostOneSendPerDraft
check_mutant SummaryMutant Text SentTextHasEveryAckedEdit
check_mutant SummaryMutant Sender SenderShownToEveryClient
check_mutant SummaryMutant Late NoEditLostSilently
check_mutant SummaryMutant Open OneLiveDraftPerRoom

check_mutant LifetimeMutant Stamp I1CurrentStamp
check_mutant LifetimeMutant Order I2OrderResets
check_mutant LifetimeMutant History I3OneLifetime
check_mutant LifetimeMutant Status I4RosterStatus
check_mutant LifetimeMutant Copy I5StableOwner
check_mutant LifetimeCurrent Queue I4RosterStatus
check_mutant LifetimeCurrent Join I3OneLifetime
check_mutant LifetimeCurrent Copy I5StableOwner

check_mutant LifetimeOwnerMutant Sweep I6PerRoomOwner
check_mutant LifetimeOwnerMutant Stop I6PerRoomOwner
check_mutant LifetimeOwnerMutant Silent I9SweepAnnounced
check_mutant LifetimeOwnerMutant Deleted I9SweepAnnounced
check_mutant LifetimeOwnerMutant ForgetOwner I9SweepAnnounced 0x12b560
check_mutant LifetimeOwnerCurrent Broadcast I5Published 0x67a722
check_mutant LifetimeOwnerCurrent History I3OneLifetime 0x1004241

check_mutant LifetimeQueueMutant Forget I7EmptyAnchored
check_mutant LifetimeQueueMutant Stale I8NoReuse

echo "Totals: $passed model runs passed, $caught counterexamples caught."
[[ $passed == 4 && $caught == 22 ]]
