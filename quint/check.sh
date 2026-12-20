#!/usr/bin/env bash
# Run from a clean checkout after npm ci --prefix quint.
#
#   bash quint/check.sh                all 16 passing configs and 101 mutants
#   bash quint/check.sh room           only the Room suite (4 passing, 4 mutants)
#   bash quint/check.sh lifetime       only the Summary and Lifetime suite (4 passing, 22 mutants)
#   bash quint/check.sh delivery       only the EditLog, RetryEvidence and SendDelivery suite (5 passing, 54 mutants)
#   bash quint/check.sh summary-draft  only the SummaryDraft suite (2 passing, 14 mutants)
#   bash quint/check.sh jupiter        only the Jupiter OT suite (1 passing, 8 mutants, source comparison)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
quint=$here/node_modules/.bin/quint
# Keep the compiler's output directory and counterexamples out of the checkout.
work=$(mktemp -d)
trap 'cd / && rm -rf "$work"' EXIT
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

sample=(--n-threads=1 --max-samples=1000 --max-steps=40)
passed=0
caught=0

check_spec() {
  local config=$1 main=$2
  shift 2
  echo "== $config"
  "$quint" test "$here/Room.qnt" --main "$main"
  local simulation=("$@")
  if [[ $config == RoomLiveness ]]; then simulation=(--no-invariant); fi
  "$quint" run "$here/Room.qnt" --main "$main" "${sample[@]}" --seed=42 "${simulation[@]}" >run.log || {
    cat run.log
    exit 1
  }
  grep -E '^\[ok\]|^Checked invariants|^Trace length| was observed in ' run.log
  if grep -q ' was observed in 0 trace' run.log; then
    echo "FAIL: a $config witness was never observed" >&2
    exit 1
  fi
  verify "$here/Room.qnt" --main "$main" "$@"
  passed=$((passed + 1))
}

# Quint gives TLC a single predicate q_inv. Check only the selected rule,
# and require the simulator to identify that same rule by name.
check_mutant() {
  local main=$1 rule=$2 status=0
  echo "== $main expecting $rule"
  "$quint" run "$here/RoomMutant.qnt" --main "$main" "${sample[@]}" --seed=42 --invariants "$rule" \
    --verbosity=1 >run.log 2>&1 || status=$?
  cat run.log
  if [[ $status != 1 ]] || ! grep -Fxq "  ❌ $rule" run.log; then
    echo "FAIL: expected $main to violate $rule" >&2
    exit 1
  fi

  status=0
  verify "$here/RoomMutant.qnt" --main "$main" --invariant="$rule" >tlc.log 2>&1 || status=$?
  if [[ $status != 1 ]] || ! grep -Fxq 'Error: Invariant q_inv is violated.' tlc.log; then
    cat tlc.log
    echo "FAIL: expected TLC to find a counterexample to $rule in $main" >&2
    exit 1
  fi
  caught=$((caught + 1))
  echo "OK: $main violated $rule."
}

# Quint 0.35 expands every instance in a file, even with --main. Extract only
# the selected mutant into the temp dir, keeping its original relative imports.
# The optional fourth argument replays a rare trace found in a longer simulation.
check_extracted_mutant() {
  local source=$1 main=$2 rule=$3 seed=${4:-42} status=0
  local file="$main.qnt"
  echo "== $main expecting $rule"
  sed -n "/^module $main {$/,/^}$/p" "$source" >"$file"
  "$quint" run "$file" --main "$main" "${sample[@]}" --seed="$seed" --invariants "$rule" \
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
  caught=$((caught + 1))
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
  caught=$((caught + 1))
  echo "OK: $main violated $property."
}

run_room() {
  mkdir -p "$work/room"
  cd "$work/room"
  passed=0
  caught=0

  for file in "$here"/Room*.qnt; do
    echo "== Typecheck ${file##*/}"
    "$quint" typecheck "$file"
  done

  local safety=(TypeOK NoExpiredMemberShown ChatNeverReachesSession ChatWithinCap
    ChatOldestDroppedFirst StoredChatWithinCap MemberInOneRoom OnlySecretHolderActs BeatingMemberStays)

  check_spec Room RoomSafety --invariants "${safety[@]}" StoppedClientHoldsNoSeat
  check_spec RoomChat RoomChat --invariants "${safety[@]}"
  check_spec RoomView RoomView --invariants "${safety[@]}" ChatShownOnce ChatShownInSendOrder
  check_spec RoomLiveness Room --temporal=SilentMemberRemoved --no-invariant

  check_mutant RoomMutant NoExpiredMemberShown
  check_mutant RoomMutantGiveBack StoppedClientHoldsNoSeat
  check_mutant RoomMutantRepeats ChatShownOnce
  check_mutant RoomMutantOrder ChatShownInSendOrder

  if [[ $passed != 4 || $caught != 4 ]]; then
    echo "FAIL: expected 4 model runs and 4 mutants for Room, got $passed and $caught" >&2
    exit 1
  fi
  echo "Totals: $passed model runs passed, $caught mutants caught."
}

run_summary_draft() {
  mkdir -p "$work/summary-draft"
  cd "$work/summary-draft"
  local specs=0
  caught=0

  for file in "$here"/SummaryDraft*.qnt; do
    echo "== Typecheck ${file##*/}"
    "$quint" typecheck "$file"
  done

  local invariants=(TypeOK AckedEditNeverLost NoDuplicateEdits RejoinReconciles SendFreezesReviewedText)

  echo "== SummaryDraft"
  "$quint" test "$here/SummaryDraft.qnt" --main SummaryDraft
  "$quint" run "$here/SummaryDraft.qnt" --main SummaryDraft "${sample[@]}" --seed=42 --invariants "${invariants[@]}" >run.log || {
    cat run.log
    exit 1
  }
  grep -E '^\[ok\]|^Checked invariants|^Trace length| was observed in ' run.log
  if grep -q ' was observed in 0 trace' run.log; then
    echo "FAIL: a SummaryDraft witness was never observed" >&2
    exit 1
  fi
  verify "$here/SummaryDraft.qnt" --main SummaryDraft --invariants "${invariants[@]}"
  specs=$((specs + 1))

  echo "== SummaryDraftLiveness"
  verify "$here/SummaryDraft.qnt" --main SummaryDraftLiveness --temporal=DraftConverges --no-invariant
  specs=$((specs + 1))

  local trace_dir="$work/summary-draft/itf-SummaryDraft"
  mkdir -p "$trace_dir"
  echo "== Replay SummaryDraft (100 traces, max 40 steps)"
  "$quint" run "$here/SummaryDraft.qnt" --main SummaryDraft --mbt --n-threads=1 \
    --max-samples=100 --n-traces=100 --max-steps=40 --seed=42 \
    --out-itf="$trace_dir/trace{seq}.itf.json" >/dev/null
  bun "$here/../tests/property/support/itf-replay.ts" SummaryDraft "$trace_dir"

  cp "$here"/SummaryDraft.qnt .

  check_summary_draft_mutant() {
    check_extracted_mutant "$here/${1%%Mutant*}Mutant.qnt" "$1" "$2" "${3:-42}"
  }

  check_summary_draft_mutant SummaryDraftMutantDropLostReply AckedEditNeverLost
  check_summary_draft_mutant SummaryDraftMutantOverwriteAcked AckedEditNeverLost
  check_summary_draft_mutant SummaryDraftMutantDuplicateOnRetry NoDuplicateEdits
  check_summary_draft_mutant SummaryDraftMutantDuplicateOnRejoin NoDuplicateEdits
  check_summary_draft_mutant SummaryDraftMutantStaleViewOnRejoin RejoinReconciles
  check_summary_draft_mutant SummaryDraftMutantStaleViewOnReconnect RejoinReconciles
  check_summary_draft_mutant SummaryDraftMutantKeepExpiredEditor RejoinReconciles
  check_summary_draft_mutant SummaryDraftMutantSendUnreviewed SendFreezesReviewedText
  check_summary_draft_mutant SummaryDraftMutantSendWithoutReview SendFreezesReviewedText
  check_summary_draft_mutant SummaryDraftMutantEditAfterFreeze SendFreezesReviewedText
  check_summary_draft_mutant SummaryDraftMutantSendStaleText SendFreezesReviewedText

  check_temporal_failure SummaryDraftMutantSyncIgnoresPeerEdits DraftConverges
  check_temporal_failure SummaryDraftLiveness DraftConvergesWithoutSync "$here/SummaryDraft.qnt"
  check_temporal_failure SummaryDraftLiveness DraftConvergesWeakSubmit "$here/SummaryDraft.qnt"

  if [[ $specs != 2 || $caught != 14 ]]; then
    echo "FAIL: expected 2 passing configs and 14 mutants, got $specs and $caught" >&2
    exit 1
  fi
  echo "Totals: $specs passing configs checked, $caught mutants caught."
}

run_jupiter() {
  mkdir -p "$work/jupiter"
  cd "$work/jupiter"
  local specs=0
  caught=0

  for file in "$here"/Jupiter*.qnt; do
    echo "== Typecheck ${file##*/}"
    "$quint" typecheck "$file"
  done

  cp "$here"/Jupiter.qnt "$here"/Jupiter_test.qnt .

  echo "== JupiterTest"
  "$quint" test Jupiter_test.qnt --main JupiterTest

  # The model's transform must agree with transformSummary in the source on every case.
  echo "== JupiterSource against src/summary-ot.ts"
  "$quint" run Jupiter_test.qnt --main JupiterSource --n-threads=1 --max-samples=1 --max-steps=0 \
    --out-itf=cases.itf.json >/dev/null
  node --input-type=module - "$here/../src/summary-ot.ts" cases.itf.json <<'EOF'
import { readFileSync } from "node:fs"
const [source, trace] = process.argv.slice(2)
const { transformSummary } = await import(source)
const int = (v) => Number(v["#bigint"])
const text = (codes) => codes.map((c) => String.fromCodePoint(96 + int(c))).join("")
const batch = (b) => b.map((r) => ({ start: int(r.start), remove: int(r.remove), insert: text(r.insert) }))
const cases = JSON.parse(readFileSync(trace, "utf8")).states[0].cases
let failed = 0
for (const c of cases) {
  const expected = transformSummary("abc", batch(c.peer), c.local.map(batch))
  const actual = { peer: batch(c.peerOut), local: c.localOut.map(batch) }
  if (JSON.stringify(expected) === JSON.stringify(actual)) continue
  if (failed++ < 5) console.error("Mismatch:", JSON.stringify({ peer: c.peer, local: c.local, expected, actual }))
}
console.log(`${cases.length} cases compared with transformSummary, ${failed} differ.`)
if (failed || cases.length < 1000) process.exit(1)
EOF

  local observations=(concurrentEdits serverTransformed conditionRefused tieBreak deleteAroundInsert acked absorbed converged)
  local invariants=(TypeOK InBounds ExactlyOnce Gapless OneInFlight ClientView OwnRecordMatches Converged)

  echo "== Jupiter"
  "$quint" run Jupiter.qnt --main Jupiter "${sample[@]}" --seed=42 --invariants "${invariants[@]}" >run.log || {
    cat run.log
    exit 1
  }
  grep -E '^\[ok\]|^Checked invariants|^Trace length| was observed in ' run.log
  for name in "${observations[@]}"; do
    if ! grep -Eq "^$name was observed in [1-9][0-9]* trace" run.log; then
      echo "FAIL: the Jupiter witness $name was missing or never observed" >&2
      exit 1
    fi
  done
  verify Jupiter.qnt --main Jupiter --invariants "${invariants[@]}"
  specs=$((specs + 1))

  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantFlipTie Converged
  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantWrongShift InBounds
  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantSkipServerTransform OwnRecordMatches
  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantKeepAcked ExactlyOnce
  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantDropOnCondition ExactlyOnce
  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantEvictLast ClientView
  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantSendTwice OneInFlight
  check_extracted_mutant "$here/JupiterMutant.qnt" JupiterMutantReuseSeq Gapless

  if [[ $specs != 1 || $caught != 8 ]]; then
    echo "FAIL: expected 1 model run and 8 mutants, got $specs and $caught" >&2
    exit 1
  fi
  echo "Totals: $specs model runs passed, $caught mutants caught."
}

total_passed=0
total_caught=0

run_suite() {
  local name=$1
  shift
  local log="$work/$name.log"
  "$@" | tee "$log"
  local line
  line=$(grep -E '^Totals: [0-9]+ (model runs passed|passing configs? checked), [0-9]+ (mutants|counterexamples) caught\.$' "$log" | tail -n 1 || true)
  if [[ -z $line ]]; then
    echo "FAIL: $name did not report totals" >&2
    exit 1
  fi
  local p c
  read -r _ p _ _ _ c _ <<<"$line"
  total_passed=$((total_passed + p))
  total_caught=$((total_caught + c))
}

run_all() {
  run_suite room run_room
  run_suite lifetime bash "$here/check-lifetime.sh"
  run_suite delivery bash "$here/check-delivery.sh"
  run_suite summary-draft run_summary_draft
  run_suite jupiter run_jupiter

  if [[ $total_passed != 16 || $total_caught != 101 ]]; then
    echo "FAIL: expected 16 passing configs and 101 mutants, got $total_passed and $total_caught" >&2
    exit 1
  fi
  echo "Totals: $total_passed passing configs checked, $total_caught mutants caught ($((total_passed + total_caught)) total)."
}

case "${1:-all}" in
  all) run_all ;;
  room) run_room ;;
  lifetime) bash "$here/check-lifetime.sh" ;;
  delivery) bash "$here/check-delivery.sh" ;;
  summary-draft) run_summary_draft ;;
  jupiter) run_jupiter ;;
  *) echo "usage: $0 [all|room|lifetime|delivery|summary-draft|jupiter]" >&2; exit 2 ;;
esac
