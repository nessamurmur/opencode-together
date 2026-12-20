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

for file in "$here"/Jupiter*.qnt; do
  echo "== Typecheck ${file##*/}"
  "$quint" typecheck "$file"
done

# Quint 0.35 expands every instance in a file, even with --main. Keep the
# original relative imports and compile just the selected mutant in the temp dir.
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

sample=(--n-threads=1 --max-samples=1000 --max-steps=40)
observations=(concurrentEdits serverTransformed conditionRefused tieBreak deleteAroundInsert acked absorbed converged)
invariants=(TypeOK InBounds ExactlyOnce Gapless OneInFlight ClientView OwnRecordMatches Converged)
specs=0
mutants=0

check_spec() {
  local main=$1
  echo "== $main"
  "$quint" run Jupiter.qnt --main "$main" "${sample[@]}" --seed=42 --invariants "${invariants[@]}" >run.log || {
    cat run.log
    exit 1
  }
  grep -E '^\[ok\]|^Checked invariants|^Trace length| was observed in ' run.log
  for name in "${observations[@]}"; do
    if ! grep -Eq "^$name was observed in [1-9][0-9]* trace" run.log; then
      echo "FAIL: the $main witness $name was missing or never observed" >&2
      exit 1
    fi
  done
  verify Jupiter.qnt --main "$main" --invariants "${invariants[@]}"
  ((specs += 1))
}

# Quint gives TLC a single predicate q_inv. Check only the selected rule,
# and require the simulator to identify that same rule by name.
check_mutant() {
  local main=$1 rule=$2 status=0
  local file="$main.qnt"
  echo "== $main expecting $rule"
  sed -n "/^module $main {$/,/^}$/p" "$here/JupiterMutant.qnt" >"$file"
  "$quint" run "$file" --main "$main" "${sample[@]}" --seed=42 --invariants "$rule" \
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

check_spec Jupiter

check_mutant JupiterMutantFlipTie Converged
check_mutant JupiterMutantWrongShift InBounds
check_mutant JupiterMutantSkipServerTransform OwnRecordMatches
check_mutant JupiterMutantKeepAcked ExactlyOnce
check_mutant JupiterMutantDropOnCondition ExactlyOnce
check_mutant JupiterMutantEvictLast ClientView
check_mutant JupiterMutantSendTwice OneInFlight
check_mutant JupiterMutantReuseSeq Gapless

if [[ $specs != 1 || $mutants != 8 ]]; then
  echo "FAIL: expected 1 model run and 8 mutants, got $specs and $mutants" >&2
  exit 1
fi
echo "Totals: $specs model runs passed, $mutants mutants caught."
