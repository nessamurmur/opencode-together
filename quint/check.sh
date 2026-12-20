#!/usr/bin/env bash
# Run from a clean checkout after npm ci --prefix quint.
#
#   bash quint/check.sh           all 12 passing configs and 77 mutants
#   bash quint/check.sh room      only the Room suite (4 passing, 4 mutants)
#   bash quint/check.sh lifetime  only the Summary and Lifetime suite (4 passing, 22 mutants)
#   bash quint/check.sh delivery  only the EditLog, RetryEvidence and SendDelivery suite (4 passing, 51 mutants)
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

sample=(--seed=42 --n-threads=1 --max-samples=1000 --max-steps=40)
passed=0
caught=0

check_spec() {
  local config=$1 main=$2
  shift 2
  echo "== $config"
  "$quint" test "$here/Room.qnt" --main "$main"
  local simulation=("$@")
  if [[ $config == RoomLiveness ]]; then simulation=(--no-invariant); fi
  "$quint" run "$here/Room.qnt" --main "$main" "${sample[@]}" "${simulation[@]}" >run.log || {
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
  "$quint" run "$here/RoomMutant.qnt" --main "$main" "${sample[@]}" --invariants "$rule" \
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

run_room() {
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

total_passed=0
total_caught=0

run_suite() {
  local name=$1
  shift
  local log="$work/$name.log"
  "$@" | tee "$log"
  local line
  line=$(grep -E '^Totals: [0-9]+ model runs passed, [0-9]+ (mutants|counterexamples) caught\.$' "$log" | tail -n 1 || true)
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

  if [[ $total_passed != 12 || $total_caught != 77 ]]; then
    echo "FAIL: expected 12 passing configs and 77 mutants, got $total_passed and $total_caught" >&2
    exit 1
  fi
  echo "Totals: $total_passed passing configs checked, $total_caught mutants caught ($((total_passed + total_caught)) total)."
}

case "${1:-all}" in
  all) run_all ;;
  room) run_room ;;
  lifetime) exec bash "$here/check-lifetime.sh" ;;
  delivery) exec bash "$here/check-delivery.sh" ;;
  *) echo "usage: $0 [all|room|lifetime|delivery]" >&2; exit 2 ;;
esac
