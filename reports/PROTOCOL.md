# Workstream protocol (Agent Teams, wave3-hardening)

Shared workspace: `dashboard/` (its own git repo, branch `wave3-hardening`).
All members share this filesystem. Follow these rules to avoid collisions.

## Ground rules

1. **Only the Lead runs git commands that change state** (commit, checkout, reset).
   Teammates must never `git commit`, `git checkout`, `git stash`, `git reset`, or push.
2. **Stay inside your task's write scope.** Other members are editing other paths.
   If you must touch a file outside your scope, message the Lead first.
3. **Do not edit** `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
   `next.config.ts`, `tsconfig.json`, `eslint.config.mjs`, `vitest.config.mts`.
   Ask the Lead for tooling changes.
4. **One long build at a time.** Use `bash scripts/gate.sh` (typecheck+lint+tests)
   for fast checks; the Lead owns `--full` (production build) at checkpoints.
5. **Do not revert or "clean up" another member's in-progress work.** If a test
   or benchmark is red because of a file outside your scope, report it.
6. **Every claim needs evidence**: command + output, benchmark numbers, commit
   hashes, file:line. Reports live under `reports/` (one file per workstream).
7. Prefer `read`/`grep`/`glob` tools. Keep machine-readable results (JSON) for
   numbers so the Lead can consolidate.
8. If you find a production bug outside your scope: do **not** fix it silently.
   Add it to your report with a minimal reproduction, then message the Lead.

## Verification gates

- Fast gate: `bash scripts/gate.sh` → `tsc --noEmit`, `eslint`, `vitest run`.
- Full gate (Lead only, or ask): `bash scripts/gate.sh --full` → adds `pnpm build`.
- Baseline (recorded 2026-12-03): build 40.2s exit 0; lint 0 errors / 54 warnings
  (27s); `tsc --noEmit` clean; vitest works.

## Directory ownership

| Path | Owner |
|---|---|
| `benchmarks/**`, `scripts/bench*` | perf |
| `src/lib/strategy/indicators.ts`, `src/lib/strategy/signal-engine-v2/indicator-engine.ts`, `src/lib/strategy/signal-engine-v2/score-engine.ts`, `src/lib/strategy/signal-engine-v2/signal-builder.ts`, `src/lib/strategy/backtest.ts`, `src/lib/strategy/smc-engine.ts`, `src/lib/strategy/order-flow-engine.ts` (perf edits, behaviour-preserving only) | perf |
| `tests/regression/**`, `reports/bugs/**` | bugs |
| `tests/invariants/**`, `reports/invariants/**`, `docs/INVARIANTS.md` | invariants |
| `scripts/deadcode*`, `reports/deadcode/**` + deletions of proven-unused files | deadcode |
| everything else, `reports/final/**` | Lead |

## Reporting format

Each workstream writes `reports/<stream>/SUMMARY.md` with:
- Scope + method + commands run.
- Results table with exact numbers (before → after).
- Files changed (with rationale).
- Open questions / risks / counterexamples.
- Machine-readable artifacts (`*.json`) where applicable.
