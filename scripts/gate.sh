#!/usr/bin/env bash
# Fast verification gate for the dashboard workstreams.
# Usage: bash scripts/gate.sh [--full]
#   default : typecheck + lint + unit/property tests
#   --full  : also production build (slow; run only at integration checkpoints)
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

FULL=0
[ "${1:-}" = "--full" ] && FULL=1

FAILED=0
run() {
  local name=$1; shift
  local start end status
  start=$(date +%s)
  echo "▸ ${name}"
  if "$@"; then
    end=$(date +%s)
    echo "✔ ${name} ($((end-start))s)"
  else
    status=$?
    end=$(date +%s)
    echo "✖ ${name} failed (exit ${status}, $((end-start))s)"
    FAILED=1
  fi
}

run "typecheck" pnpm exec tsc --noEmit
run "lint" pnpm lint
run "tests" pnpm exec vitest run

if [ "$FULL" = "1" ]; then
  run "build" pnpm build
fi

if [ "$FAILED" -ne 0 ]; then
  echo ""
  echo "GATE FAILED"
  exit 1
fi
echo ""
echo "GATE PASSED"
