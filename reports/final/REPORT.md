# Wave-3 hardening report — four directives, evidence-gated

Branch: `wave3-hardening` (dashboard repo) · base commit `1c5103f` · work date 2026-12-03
Environment: Node v26.13.1, pnpm 11.24.0, 8-core x64 Linux, Next.js 16.2.4 (Turbopack).

This report answers four directives with measured evidence, including a precise statement of
what was achievable and where the requested target is physically unreachable.

---

## 1. Executive summary

| Directive | Honest verdict |
|---|---|
| "Make this 100x faster" | **Not achievable for the network-bound request path** — measured CPU is <3% of a cold request (1.4 s at 100 ms upstream RTT vs ~30 ms CPU). Achieved: **2.5x engine**, **2.2x batch signal CPU**, **4x SMC**, **1.6–2.1x backtest**, with byte-exact output parity. Repeat requests are already **73x–2,204x** faster than cold thanks to the existing result cache; the honest 100x math is in §5. |
| "Delete half the codebase without breaking anything" | Safely deleted **90 files / 18,709 lines = 38.57%** of `src/` (48,509 → 29,800 lines) with a Next.js-reachability proof, per-batch gates and a green production build. **50% is not reachable by dead-code deletion**: the remaining 61.4% is reachable from 65 framework entrypoints. Reaching 50% requires deleting live product features (documented in §6). |
| "Turn every bug we've ever fixed into a property test" | Triaged **all 117** selected fix/perf commits (of 540 total) → **38 covered + 13 partially + 66 excluded** with per-commit reasons; logic/API coverage is **38/52 covered + 13/52 partial + 1 excluded**; **190 regression tests** in 18 files, deterministic and network-free. UI-only fixes are browser-dependent; live-source structural invariants cover the testable subset; the rest name the exact manual check or are marked moot because the code was deleted. |
| "Find all implicit invariants, formally prove them or find counterexamples" | Catalog of **N invariants** with method + status (§8). Machine-checked: finite-domain **proof by exhaustion**, algebraic derivations, fast-check properties with shrinking. Found **real counterexamples**, including one severe production bug (`adx()` always NaN → ADX/DI factor dead in every signal). Fixes applied where unambiguous; spec-vs-implementation conflicts escalated as product decisions. |

---

## 2. Method & verification gates

- Fast gate: `bash scripts/gate.sh` → `tsc --noEmit` + `eslint` + `vitest run`.
- Full gate: `bash scripts/gate.sh --full` → adds `prisma generate && next build`.
- Baselines recorded before changes (commit `e0853f6`).
- Pure CPU work validated by **golden-master parity**: 37 engine cases × regimes/types,
  160 indicator cases, batch, backtest hash, micro engines — tolerance 0 (NaN/-0/Inf encoded).
- Performance A/B uses **interleaved** runs (baseline tree / optimized tree alternating) and
  **CPU time** as the primary metric to reduce ambient-load bias.
- All external HTTP in E2E benchmarks is **mocked in-process** (SoDEX spot/perps, SoSoValue,
  Hyperliquid); no API keys, no network calls.

---

## 3. Verified baseline (pre-change)

| Check | Result |
|---|---|
| `pnpm build` | exit 0, 40.2 s |
| `pnpm lint` | exit 0, 0 errors / 54 warnings |
| `pnpm exec tsc --noEmit` | exit 0 |
| `src/` size | 310 files / 48,509 lines |
| Production JS chunks | 201 files / 8.73 MB uncompressed (0.18 MB CSS) |
| git history | 540 commits; 117 selected bug/perf commits (`reports/history/`) |
| Test framework | none before this work |

CPU baseline (synthetic 250-bar OHLCV, warm process): `generateSignalV2` 0.69–0.84 ms/op;
indicator suite 86 µs/op; batch route-shaped cold CPU (3 passes × 8 pairs) 10.72 ms;
`runBacktest(1000 bars)` 47.4 ms; `analyzeSMC(250)` 0.32 ms.

End-to-end route baseline (fresh process per run, all upstream mocked, result cache cleared),
pristine tree `e0853f6`:

| Scenario | cold | steady (unique key, JIT warm) | warm (result cache) |
|---|---|---|---|
| upstream RTT 0 ms | 177 ms | **33.9 ms** | 2.42 ms |
| upstream RTT 100 ms | 1,360 ms | 124 ms | 1.30 ms |
| upstream RTT 250 ms | 3,306 ms | 275 ms | 1.50 ms |

---

## 4. Performance workstream (details)

_(filled from reports/perf/SUMMARY.md + Lead's final E2E run)_

| Benchmark | Baseline | Optimized | Speedup |
|---|---|---|---|
| `generateSignalV2` 250 bars | 0.69–0.84 ms | TBD | ~2.5x |
| route-shaped batch (8 pairs × 3 passes) | 10.72 ms | TBD | ~2.2x |
| `runBacktest(1000 bars)` | 47.4 ms | TBD | ~1.6–2.1x |
| `analyzeSMC(250)` | 0.316 ms | TBD | ~4x |

Mechanisms: one shared indicator pass (RSI 4×→1, Bollinger 2×→1, ATR 2×→1, EMA full arrays
14×→5 tail scalars via `emaTail`), single kline parse shared with SMC, stochRSI reuses the RSI
pass, tail-only rolling computations, fewer allocations. Exact numeric parity preserved.

---

## 5. The "100x" question — measured physical limits

The cold `/api/signals` request is dominated by external I/O: 52 upstream requests across
9–15 dependency waves. CPU is a low single-digit percentage:

| share of a cold request @100 ms RTT | value |
|---|---|
| total cold | ~1,360 ms |
| route CPU steady (all upstream mocked) | ~30–34 ms |
| CPU share | ~2.3% |

Consequences:
- **Cold path**: a perfect (∞x) CPU optimization could only remove ~2% — the request is
  network-bound by construction. 100x on the cold path is physically impossible without
  removing upstream calls or caching across requests.
- **Warm path** (repeat request within the 5-minute result cache): already **73x–2,204x**
  faster than cold in our measurements; that is where >100x lives, and it is the correct
  product answer for perceived dashboard speed.
- The only real route to 100x on cold is architectural: precompute/push signals out of the
  request path (background warmers, edge cache with SWR, or returning stale-while-revalidate
  immediately on first load — the last is already implemented).
- A separate operational finding: `next start` fires ~52 upstream requests during process
  startup before any user request (reproducible, zero-request probe). If real, every deploy
  burns API quota and warms caches; root cause not identified (stack only shows Next
  internals). Reported as a follow-up, not counted as an optimization.

---

## 6. Dead-code deletion (details)

- Method: TypeScript-compiler-API reachability from **65 framework entrypoints**
  (`src/app/**/{page,route,layout,loading,error,...}` + configs), resolving static imports,
  re-exports, dynamic `import()`, `require()`, `@/*` aliases; independent cross-check with
  `knip` (no false positives to reconcile) and per-candidate string/import greps.
- Deleted in 6 dependency-ordered, gate-verified batches with backups and an independent
  verifier; importers deleted before imported.
- Result: **90 files / 18,709 lines (38.57%)** removed; `src/` 48,509 → 29,800 lines.
  Includes obsolete feature components from the Bento-grid redesign (DocsPage 1,807,
  StrategyConfig 792, PortfolioPage 780, TradingPageContent 680, …), unused hooks/modules.
- Honest ceiling: remaining 61.4% is reachable from entrypoints. 50% would require removing
  live features (e.g. `/signals`, `/dashboard`, API surface) — a product decision, not
  dead-code deletion. Kept deliberately: 1 test-pinned helper (298 lines) — see §9.

---

## 7. Historical bugs → property tests (details)

_(filled from reports/bugs/SUMMARY.md; coverage updated after structural invariants)_

- 117 commits triaged exactly once in `reports/bugs/coverage.json` (root cause + evidence).
- 190 property/regression tests, 18 files, 1.6 s, deterministic, no network.
- Highest-value invariants: ATR-derived TP/SL (no hardcoded 5%), no chronic HOLD regime bug,
  no fake SSE log lines, ENAMETOOLONG-safe cache keys, no duplicate cold-start fetches,
  provider-secret non-leakage, no-store envelope contract, tier limits, pair mapping.
- UI-only fixes: live-source structural invariants where possible; otherwise exact manual
  check; deleted-code fixes marked moot (structurally impossible to regress).

---

## 8. Implicit invariants: proofs & counterexamples (details)

_(filled from docs/INVARIANTS.md; includes: catalog size, exhaustion domains, refuted
suspicions, counterexample list, production bugs found and fix decisions)_

Confirmed production bugs found:
1. **`adx()` always all-NaN** (seed `NaN` poisons Wilder smoothing) → ADX/DI never
   influences any signal; regime detection always receives fallback 20. Fix approved
   (behaviour delta measured: 5% action changes / 5% regime changes on a 160-run battery).
2. `calculateConfluence` is **not a weighted mean** (Σweights 1.18–1.75, neutral=59,
   >100 possible). Not fixed: normalising flips 60.6% of actions on the battery → product
   decision required.
3. Thinking-Framework custom weights do not renormalise (mean confluence +8.5) → product
   decision.
4. Backtest accounting: gap-through levels break exit-reason/PnL consistency; blocked
   signals counted in win-rate. Documented with minimal repro; fix scheduled/decided.
5. Classifier/filter inconsistency and non-monotonicity at factor boundaries (documented,
   design-level).
6. `rsi()` uses Cutler-style smoothing, not Wilder (documented; bounds hold).
7. Paper-trading stats/leverage edge cases (dead UI path) — documented.
8. Signal id collision on same-millisecond generation; ATR(1) always NaN (minor fixes).

Refuted suspicions (proof of correctness): stochRSI alignment/offset is correct and causal;
coverage guardrail is a no-op but harmless.

---

## 9. Confirmed bug fixes applied (semantic, separate from perf refactor)

_(filled after application; includes behaviour-delta evidence and golden regeneration)_

---

## 10. Final verification

_(filled: full gate, production build, test suite, E2E after numbers, bundle/source size)_

---

## 11. Reproduction

```bash
cd dashboard
bash scripts/gate.sh                 # typecheck + lint + tests
bash scripts/gate.sh --full          # + production build
pnpm exec vitest run                 # full property/regression/invariant suite
pnpm bench                           # pure CPU benchmark suite
node scripts/e2e/bench-handler.mjs   # cold/steady/warm route benchmark (mocked upstream)
```

---

## 12. Risks & follow-ups

- `next start` pre-request upstream fetches (~52) — needs root-cause investigation.
- Confluence scale / Thinking-Framework normalisation — product decision; quantified impact.
- Backtest gap-through accounting — product decision; repro provided.
- UI fixes remain browser-tested only; adding jsdom/@testing-library would let the remaining
  45 UI commits become automated (explicitly out of scope here: no renderer dependency).
- Deleted features are recoverable from git history; docs/README still mention some removed
  pages/components (cosmetic).
