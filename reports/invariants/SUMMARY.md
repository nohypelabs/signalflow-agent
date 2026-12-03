# Invariants workstream — summary

**Task:** task-4 (implicit invariants: prove or refute).  **Branch:** `wave3-hardening`.
**Write scope used:** `tests/invariants/**`, `reports/invariants/**`, `docs/INVARIANTS.md`.
**No src edits by this stream.** Three semantic fixes (ADX seed, ATR(1), signal id) were
applied by the Lead as one commit **after** perf parity lock; the suite was re-verified green
against the post-fix tree (see `docs/INVARIANTS.md` §9).

## Scope + method

Enumerated the implicit contracts of the pure trading/strategy logic, formalised them,
and machine-checked each one with one of: exhaustive enumeration over a finite domain,
algebraic argument, independent-oracle comparison, or fast-check property with shrinking.
Counterexample hunts used elevated run budgets; every refutation is saved as a minimal
reproducer under `reports/invariants/counterexamples/`. The full catalog with methods,
statuses and evidence is in [`docs/INVARIANTS.md`](../../docs/INVARIANTS.md).

## Results

| Check | Result |
|---|---|
| Invariant catalog entries | **129** (see breakdown below) |
| Test cases in `tests/invariants/**` | **157** across 8 files (**157 passing**, 0 expected-fail) |
| Suite runtime (`vitest run tests/invariants`) | **~2 s** (gate budget: 60 s) |
| `tsc --noEmit` (my files) | clean |
| `eslint tests/invariants` | 0 errors / 0 warnings |

Catalog status breakdown:

| Status | Count |
|---|---|
| PROVED | 16 |
| TESTED | 88 |
| FIXED | 3 |
| REFUTED | 20 |
| REFUTED-SUSPICION | 1 |
| OBSERVED | 1 |

Test cases per file:

| File | Cases |
|---|---|
| `tests/invariants/backtest.test.ts` | 16 |
| `tests/invariants/indicators.test.ts` | 39 |
| `tests/invariants/misc-math.test.ts` | 16 |
| `tests/invariants/paper-trading.test.ts` | 13 |
| `tests/invariants/policy-legacy.test.ts` | 15 |
| `tests/invariants/signal-builder.test.ts` | 21 |
| `tests/invariants/signal-scoring.test.ts` | 21 |
| `tests/invariants/thinking-framework.test.ts` | 16 |

Proof-by-exhaustion domains: SMA 6,144 cases; 4 trading types; 24 type×regime cases;
6 baseline lessons; 25 setup×regime lookups; 7 actions × 4 confidences; 10 supported pairs;
5 timeframes; 14 endpoints × 3 tiers; 3 presets.

## Findings (17 counterexample artifacts)

**Production bugs / spec violations (for Lead triage):**

1. **ADX was always all-NaN** (high) — seed summed `plusDM[0]=NaN`; scoreTrend's ±20 ADX block was dead and regime detection always saw the fallback 20. **FIXED 2026-12-03** (§9): pre-fix measured delta was 8/160 actions, 8/160 regimes, confidence −35..+38; post-fix `I-ADX-CONTRACT`/`I-ADX-TREND` are green.
2. **Confluence is a weighted sum, not a mean** (high, product decision) — Σweights 1.18–1.75; real signal confluence 117; all-neutral = 59. Normalising flips **56.7–60.6%** of actions on the fixture batteries.
3. **Backtest exit accounting** (high, product decision) — gap through a level yields `LOSS` with +0.132% PnL (minimal 73-bar repro); blocked-quality signals are still counted as tradable in win-rate.
4. **Thinking Framework renormalisation** (medium, product decision) — custom profiles yield weight sums 115/118; `sanitizeStrategyConfig` never normalises; default position hits 47% (its own principle says ~45%). Custom profile shifts confluence by +8.5 mean on the battery.
5. **Paper engine: per-type leverage caps not enforced** (medium, fix shortlisted) — position+100× accepted; caps live only in OrderForm UI.
6. **Paper engine: `stats.maxDrawdown` is min PnL** (medium, fix shortlisted) — negative after any losing trade.
7. **Signal ids collided for same-ms calls** (medium) — `v2-<base>-Date.now()`; **FIXED 2026-12-03** with a monotonic suffix (`v2-<base>-<ms>-<seq>`), uniqueness asserted under a frozen clock.
8. **ATR(period=1) was all-NaN** (low) — seed branch unreachable for period 1; **FIXED 2026-12-03** with an explicit true-range passthrough.
9. **Smaller refutations:** rsi() is Cutler not Wilder ([1,0×15] p14 → 99.01 vs 0); rsi can be exactly 100; factor `bullish` flags contradict the `score>50` contract for RSI/STOCH_RSI; position-type R:R is 2.67–3.00 vs documented 3:1–5:1; classifier can emit actions `passesFilter` rejects; classifier is non-monotone (+2 points flips SHORT→WEAK_SHORT); regime trend predicates can both hold; candleCount is direction-asymmetric on half-interval spans; drawing-id uniqueness relies on clock/random; coverage guardrail is a provable no-op.

**Post-fix re-verification (2026-12-03, commit `2dbced0 (2dbced09289411c6fc25dbef81aee48827fd399e)`):** `vitest run tests/invariants` → **157/157 passing, 0 expected-fail**; `tsc --noEmit` and `eslint tests/invariants` clean for this suite. The three fixed counterexample artifacts are retained with `status: FIXED` + post-fix evidence; test flips are listed in `docs/INVARIANTS.md` §9.

**Suspicions refuted:** stochRSI alignment/NaN/causality (#2 in brief) is correct — no look-ahead, d is the right SMA of k; only an unused local array is dead code. Coverage-guardrail reachability: harmless dead path, proven.

## Measured behavior deltas (for product decisions)

- ADX fix battery (160 paired signals): actions 8, regimes 8, confidence mean 0.19 (range -35..38). `reports/invariants/adx-fix-delta.json`
- Confluence normalisation: no-micro battery flips 97/160 (60.6%); micro battery raw>100 19/60 (max raw 114), flips 34/60 (56.7%). `reports/invariants/confluence-normalisation-impact.json`
- Custom position profile (sum 118): confluence mean delta 8.51, action changes 2/80. `reports/invariants/custom-profile-impact.json`

## Files added/changed

- `tests/invariants/helpers.ts` + 8 test files (`indicators`, `signal-scoring`, `signal-builder`, `thinking-framework`, `backtest`, `policy-legacy`, `misc-math`, `paper-trading`) — 157 machine-checked cases (post-fix).
- `docs/INVARIANTS.md` — 129-entry catalog with formalizations, methods, statuses, evidence, refuted list, fix-risk table, coverage limits.
- `reports/invariants/SUMMARY.md` (this file), `reports/invariants/fixes-applied.json`, `reports/invariants/adx-fix-delta.json`, `reports/invariants/confluence-normalisation-impact.json`, `reports/invariants/custom-profile-impact.json`, `reports/invariants/counterexamples/*.json` (17 files, 3 marked FIXED), `reports/invariants/tools/generate-docs.py` (regenerates this doc pair).

## Open questions / risks

1. Perf parity is locked (golden-exact A/B captured by perf) and the three semantic fixes are applied; this stream's suite was re-run green afterwards. The Lead should still run the full fast gate once before consolidating.
2. The ADX/ATR/id fixes are **behaviour-changing** on purpose; perf regenerates its golden A/B traces separately (this stream does not touch goldens). Fixed artifacts keep their historical pre-fix measurements for audit.
3. Backtest/confluence/Thinking-Framework fixes need product-owner decisions; normalising confluence alone changes the majority of emitted actions.
4. Dead-code exclusions: `accuracy-tracker.ts`, `utils/risk.ts`, `utils/format.ts` deleted by the deadcode workstream with Lead approval; their invariants are unenforced by design (documented in §7 of the catalog).
5. `tsc --noEmit` currently reports a *pre-existing, other-stream* issue: `tests/regression/dashboard-metrics.test.ts` is referenced by tsconfig include but missing on disk (bug/deadcode boundary). My files typecheck clean; flagged for the Lead.

## Commands run

```bash
pnpm exec vitest run tests/invariants              # 8 files, 157 passed + 1 expected fail, ~1.9s
pnpm exec vitest run tests/invariants/<file>        # per-domain iteration
pnpm exec tsc --noEmit                              # typecheck (clean for tests/invariants/**)
pnpm exec eslint tests/invariants                   # 0 errors / 0 warnings
```
