# Wave-3 hardening program — reports

Started 2026-12-03 on branch `wave3-hardening` (dashboard repo, commit base `1c5103f`).
Goal: four coupled workstreams, each evidence-gated.

| Workstream | Owner | Primary output |
|---|---|---|
| 1. Performance (target: 100x where physically possible) | perf | `reports/perf/`, `benchmarks/` |
| 2. Dead-code deletion (target: half the codebase, safely) | deadcode | `reports/deadcode/`, deletions |
| 3. Historical bugs → property tests | bugs | `tests/regression/`, `reports/bugs/` |
| 4. Implicit invariants: prove or refute | invariants | `docs/INVARIANTS.md`, `tests/invariants/` |

## Verified baseline (2026-12-03, Node v26.13.1, pnpm 11.24.0)

| Check | Result |
|---|---|
| `pnpm build` (`prisma generate && next build`) | exit 0, **40.2 s** |
| `pnpm lint` | exit 0, 27.1 s, **0 errors / 54 warnings** |
| `pnpm exec tsc --noEmit` | exit 0, clean |
| `pnpm exec vitest run` | harness works (3 smoke tests) |
| `src/` size | **310 files, 48,509 lines** |
| git history | **540 commits**, 117 selected bug/perf commits (`reports/history/`) |

Quick CPU baseline (synthetic 250-bar OHLCV, warm process):

| Operation | Baseline |
|---|---|
| `generateSignalV2` (no microstructure) | 0.681 ms/op |
| `generateSignalV2` per trading type | 0.52–0.72 ms/op |
| indicator suite (11 indicators) | 0.086 ms/op |
| `sma(250, 20)` | 0.005 ms/op |
| `rsi(250, 14)` | 0.011 ms/op |
| `adx(250, 14)` | 0.018 ms/op |

Caveat: the real `/api/signals` path is dominated by external network calls
(SoDEX/SoSoValue/Hyperliquid) plus an existing 5-minute result cache; pure CPU
is a smaller share. Any "100x" claim must name the measured operation.

## Verification gates

- Fast: `bash scripts/gate.sh` → typecheck + lint + vitest.
- Full: `bash scripts/gate.sh --full` → adds production build (Lead-owned).

## Ground truth

- Bug corpus index: `reports/history/fix-commits.json` (`git show <hash>` for diffs).
- Team protocol: `reports/PROTOCOL.md`.
