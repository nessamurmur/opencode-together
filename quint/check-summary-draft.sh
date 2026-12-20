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

for file in "$here"/SummaryDraft*.qnt; do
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
cp "$here"/SummaryDraft.qnt .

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

invariants=(TypeOK AckedEditNeverLost NoDuplicateEdits RejoinReconciles SendFreezesReviewedText)

check_spec SummaryDraft SummaryDraft "${invariants[@]}"

check_mutant SummaryDraftMutantDropLostReply AckedEditNeverLost
check_mutant SummaryDraftMutantOverwriteAcked AckedEditNeverLost
check_mutant SummaryDraftMutantDuplicateOnRetry NoDuplicateEdits
check_mutant SummaryDraftMutantDuplicateOnRejoin NoDuplicateEdits
check_mutant SummaryDraftMutantStaleViewOnRejoin RejoinReconciles
check_mutant SummaryDraftMutantStaleViewOnReconnect RejoinReconciles
check_mutant SummaryDraftMutantKeepExpiredEditor RejoinReconciles
check_mutant SummaryDraftMutantSendUnreviewed SendFreezesReviewedText
check_mutant SummaryDraftMutantSendWithoutReview SendFreezesReviewedText
check_mutant SummaryDraftMutantEditAfterFreeze SendFreezesReviewedText
check_mutant SummaryDraftMutantSendStaleText SendFreezesReviewedText

if [[ $specs != 1 || $mutants != 11 ]]; then
  echo "FAIL: expected 1 passing config and 11 mutants, got $specs and $mutants" >&2
  exit 1
fi
echo "Totals: $specs passing config checked, $mutants mutants caught."
