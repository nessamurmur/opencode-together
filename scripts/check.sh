#!/usr/bin/env bash
# Runs every CI check that works locally, without special hardware.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

step() {
  local name="$1"
  shift
  echo "==> ${name}"
  if ! "$@"; then
    echo "check: FAILED at step '${name}'"
    exit 1
  fi
}

# Install from the lockfile every time, so a branch switch that adds
# dependencies cannot leave stale packages behind. This is quick when
# node_modules is already current.
step "install" bun install --frozen-lockfile
step "vendor-check" scripts/vendor-check

# Rebuild the desktop bundle and compare it with the committed one, then put
# the committed file back so the check never changes the checkout.
desktop_build_is_committed() {
  local saved status=0
  saved="$(mktemp)"
  cp src/desktop.cjs "$saved"
  bun run build:desktop || status=$?
  if [ "$status" -eq 0 ] && ! cmp -s "$saved" src/desktop.cjs; then
    echo "src/desktop.cjs is not the bundle built from src/desktop/plugin.js."
    echo "Run bun run build:desktop and commit src/desktop.cjs."
    status=1
  fi
  cp "$saved" src/desktop.cjs
  rm -f "$saved"
  return "$status"
}
step "build:desktop" desktop_build_is_committed

step "lint" bun run lint
step "complexity" bun run complexity
step "test" bun test test/
step "property" bun run test:property

echo "check: ok"
echo "Not run here (need KVM, Java or a terminal emulator, or take minutes): micro-VM, remote VM, Quint (quint-room, quint-lifetime, quint-delivery, quint-summary-draft, quint-jupiter) and Bombadil terminal-UI workflows."
