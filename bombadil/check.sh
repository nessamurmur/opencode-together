#!/usr/bin/env bash
# Lets Bombadil explore the real terminal UI against specification.ts, then prints a short report:
# which property failed and the values it saw, and the screen where it failed (or the last screen).
#
# Bombadil prints every screen it samples, tens of megabytes a minute, so that stream is cut down to
# the actions and the report in $out/run.log. The trace for `bombadil trace` and `--reproduce` is $out/trace.
#
# Usage: bombadil/check.sh [bombadil terminal test options...]
#   TIME_LIMIT=2m    how long to explore
#   OUT=dir          where the trace and log go (default bombadil/output)
#   ROWS=12          terminal height (default 45)
#   OTHERS=7         seat this many more people in the room before the UI opens (default 0)
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=${OUT:-$here/output}
rows=${ROWS:-45}
bombadil=$here/node_modules/.bin/bombadil
mkdir -p "$out"

"$bombadil" terminal test \
  --specification "$here/specification.ts" \
  --time-limit "${TIME_LIMIT:-2m}" \
  --exit-on-violation \
  --columns 160 --rows "$rows" \
  --quiescence-timeout-ms 50 \
  --output-path "$out/trace" --output-path-overwrite \
  "$@" -- bun "$here/launch.ts" |
  awk -v rows="$rows" 'index($0, "\033[2J") { skip = rows } skip > 0 { skip--; next } { print }' >"$out/run.log"
code=${PIPESTATUS[0]}

grep -Ev '^[0-9]{2}:[0-9]{2}\.[0-9]{3} ' "$out/run.log" | grep -v '^$'
states=$("$bombadil" trace "$out/trace" --json | wc -l)
failed=$("$bombadil" trace "$out/trace" --json | grep -v '"violations":\[\]' | head -n 1 | sed -E 's/^\{"index":([0-9]+).*/\1/')
echo
echo "$states states. Screen at state ${failed:-$((states - 1))}:"
"$bombadil" trace "$out/trace" --screen --state "${failed:-$((states - 1))}"
exit "$code"
