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

for file in "$here"/*.qnt; do
  echo "== Typecheck ${file##*/}"
  "$quint" typecheck "$file"
done

sample=(--seed=42 --n-threads=1 --max-samples=1000 --max-steps=40)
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
  echo "OK: $main violated $rule."
}

safety=(TypeOK NoExpiredMemberShown ChatNeverReachesSession ChatWithinCap
  ChatOldestDroppedFirst StoredChatWithinCap MemberInOneRoom OnlySecretHolderActs BeatingMemberStays)

check_spec Room RoomSafety --invariants "${safety[@]}" StoppedClientHoldsNoSeat
check_spec RoomChat RoomChat --invariants "${safety[@]}"
check_spec RoomView RoomView --invariants "${safety[@]}" ChatShownOnce ChatShownInSendOrder
check_spec RoomLiveness Room --temporal=SilentMemberRemoved --no-invariant

check_mutant RoomMutant NoExpiredMemberShown
check_mutant RoomMutantGiveBack StoppedClientHoldsNoSeat
check_mutant RoomMutantRepeats ChatShownOnce
check_mutant RoomMutantOrder ChatShownInSendOrder
