#!/usr/bin/env bash
# deadcode-run-batches.sh — delete remaining dead-code batches with per-batch proof.
#
# For each batch: fresh verifier re-scan -> delete first dependency-safe batch (--next)
# -> full `bash scripts/gate.sh` -> mechanical attribution report; stops on SRC-DIRTY.
# Artifacts: .ci/logs/deadcode-gate-batch<K>.log, reports/deadcode/gate-attribution-batch<K>.json
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

MAX=${1:-8}
for ((i = 0; i < MAX; i++)); do
  echo "──────── cycle $i ────────"
  if ! node scripts/deadcode-verify.mjs --quiet >/tmp/deadcode-verify.out 2>&1; then
    echo "VERIFY FAILED"; cat /tmp/deadcode-verify.out; exit 1
  fi
  grep -E "^PASS|^batch" /tmp/deadcode-verify.out | tail -3 || true
  batches=$(node -e "const v=require('./reports/deadcode/verify.json'); console.log(v.batches.length)")
  passed=$(node -e "const v=require('./reports/deadcode/verify.json'); console.log(v.counts.passed)")
  echo "plan: $batches batch(es), $passed candidates remain"
  if [ "$batches" = "0" ] || [ "$passed" = "0" ]; then echo "PLAN EMPTY — DONE"; break; fi

  logical=$(node -e "const m=require('./reports/deadcode/deleted-manifest.json'); console.log((m.batches||[]).length+1)")
  if ! node scripts/deadcode-delete.mjs --next >/tmp/deadcode-delete.out 2>&1; then
    echo "DELETE FAILED"; cat /tmp/deadcode-delete.out; exit 1
  fi
  echo "logical batch $logical:"; grep -E "^cumulative|^batch " /tmp/deadcode-delete.out

  log=".ci/logs/deadcode-gate-batch${logical}.log"
  bash scripts/gate.sh >"$log" 2>&1
  node scripts/deadcode-gate-report.mjs "$log" >"reports/deadcode/gate-attribution-batch${logical}.json"
  verdict=$(node -e "const r=require('./reports/deadcode/gate-attribution-batch${logical}.json'); console.log(r.scopedVerdict)")
  echo "gate batch $logical scoped verdict: $verdict"
  node -e "const r=require('./reports/deadcode/gate-attribution-batch${logical}.json'); console.log('  tsc src:',r.tsc.srcErrors.length,'| lint src files:',r.lint.srcErrorFiles.length,'| deleted-path mentions:',r.deletedPathMentions.length,'| failing tests:',r.tests.failingFiles.length)"
  if [ "$verdict" != "SRC-CLEAN" ]; then
    echo "STOPPING — batch $logical is SRC-DIRTY; inspect $log and restore from backup if needed"
    exit 1
  fi
done
echo "ALL BATCHES DONE"
