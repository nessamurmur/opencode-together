#!/usr/bin/env bash
# Runs every CI check that works locally, without special hardware.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

if [ ! -d node_modules ]; then
  echo "==> install"
  bun install --frozen-lockfile
fi

step() {
  local name="$1"
  shift
  echo "==> ${name}"
  if ! "$@"; then
    echo "check: FAILED at step '${name}'"
    exit 1
  fi
}

step "vendor-check" scripts/vendor-check
step "build:desktop" bash -c 'bun run build:desktop && git diff --exit-code -- src/desktop.cjs'
step "lint" bun run lint
step "complexity" bun run complexity
step "test" bun test test/
step "property" bun run test:property

echo "check: ok"
echo "Not run here (need KVM, Java or a terminal emulator, or take minutes): micro-VM, remote VM, TLA+ room-protocol and Bombadil terminal-UI workflows."
