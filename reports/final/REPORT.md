# Wave-3 hardening report — four directives, evidence-gated

Branch `wave3-hardening` (dashboard repo) · base `1c5103f` · work date 2026-12-03
Environment: Node v26.13.1, pnpm 11.24.0, 8-thread x64 Linux, Next.js 16.2.4 (Turbopack).
All numbers are measured on this machine; harnesses and raw JSON are committed.

---

## 1. Executive summary

| Directive | Verdict (honest) |
|---|---|
| **"Make this 100x faster"** | **100x is physically impossible on the network-bound request path** (§5). Delivered: **2.4–3.4x faster signal engine**, **2.5–2.7x lower route-shaped cold CPU**, **~3x SMC**, **~1.9x backtest** with byte-exact parity; plus the **wave-4 data migration** (§12) cut real cold-route latency **2.4–2.5x** at realistic upstream RTT (1.36 s → 0.57 s @100 ms) by removing the SoSoValue fetch waves and consolidating onto one keyless host. End-to-end steady CPU **33.9 → 13.1 ms** (2.6x) and steady latency @100 ms RTT **124 → 12.6 ms** (**9.8x**). The only >100x numbers remain the pre-existing 5-minute cache. |
| **"Delete half the codebase without breaking anything"** | Safely deleted **93 files / 19,059 lines = 39.29%** of the 48,509-line `src/` baseline (net `src/` 48,509 → 29,835 lines, −38.5%), each file proved unreachable from all 65 Next.js framework entrypoints, deleted in 10 gate-verified backed-up batches; **zero runtime references remain**; production build green. **50% is not reachable by dead-code deletion**: absolute dead-code ceiling is **40.68%**; the remaining lines are reachable product code — 50% would require removing live features (§6). |
| **"Turn every bug we've ever fixed into a property test"** | **117/117** fix/perf commits triaged: **82 covered + 1 partially + 34 excluded** (24 *moot* — production path deleted, machine-verified; 3 superseded; 7 concrete gate/review checks). **219 regression tests in 19 files** (218 pass + 1 expected-fail documenting a live design gap), deterministic, network-free, 2.4 s. All 45 UI-only fixes are either covered by **38 live-source structural invariants** or marked moot with the deleted code. A **HIGH live production bug** was found and fixed this way: `/signal-history` fabricated 50 `Math.random()` signals feeding win-rate/PnL (§7, §9). |
| **"Find all implicit invariants, formally prove them or find counterexamples"** | **129-invariant catalog** with method + status: **16 PROVED** (10 domains by exhaustion — e.g. 6,144-case SMA — plus algebraic arguments), **88 TESTED** (fast-check + oracle, 10k–20k-run counterexample hunts), **3 FIXED**, **20 REFUTED**, 1 suspicion-refuted, 1 observed quirk. **17 machine-checked minimal counterexamples** saved. Found one **severe production bug**: `adx()` returned all-NaN for every input, so the ADX/DI contribution to every signal was dead code — fixed, with a measured behavior delta. Three spec-vs-implementation conflicts with product-threshold impact are escalated, quantified, and deliberately not fixed (§8). |

**What "formal" means here** (stated honestly in `docs/INVARIANTS.md` §0): proof by
exhaustion over finite small domains, algebraic derivations, independent-oracle equality,
and fast-check properties with shrinking — not a general theorem prover over TypeScript.

---

## 2. Method & verification gates

- Fast gate `bash scripts/gate.sh`: `tsc --noEmit` + `eslint` + `vitest run`.
- Full gate `bash scripts/gate.sh --full`: adds `prisma generate && next build`.
- Baselines captured on a pristine tree **before** edits; performance A/B uses an
  external pristine snapshot measured **interleaved** (baseline/optimized alternation) with
  **process CPU time** as primary metric (ambient drift control: 1.07x).
- Behaviour-preserving performance work is guarded by a **golden-master parity harness**
  (tolerance 0, NaN/−0/±Inf sentinels, 232 canonical cases).
- E2E route benchmarks run a real `next start` server / in-process handler with **all external
  upstreams mocked** (SoDEX spot/perps, SoSoValue, Hyperliquid) — no network, no API keys.
- Work split across 4 parallel specialist streams with disjoint write scopes, a shared task
  board, per-batch gates, and an independent Lead verification pass.

---

## 3. Verified baseline (pre-change, commit `e0853f6`)

| Check | Result |
|---|---|
| `pnpm build` | exit 0, **40.2 s** |
| `pnpm lint` | exit 0, 0 errors / 54 warnings |
| `pnpm exec tsc --noEmit` | clean |
| `src/` size | **310 files / 48,509 lines** |
| Production JS chunks | 201 files / **8.73 MB** uncompressed; CSS 0.18 MB |
| Test framework | none |
| git history | 540 commits; 117 selected bug/perf commits |

---

## 4. Performance (workstream 1) — delivered

**Paired A/B (primary evidence; 4 alternating pristine/optimized runs, CPU-time medians,
ambient-drift control 1.07x):**

| Benchmark | before | after | CPU factor |
|---|---|---|---|
| `generateSignalV2` bare (250 bars) | 1.066 ms | 0.387 ms | **2.75x** |
| `generateSignalV2` scalping / intraday / swing / position | 1.21 / 1.15 / 1.17 / 1.25 ms | 0.42 / 0.48 / 0.41 / 0.37 ms | **2.86 / 2.40 / 2.85 / 3.41x** |
| `generateSignalV2` + microstructure / + snapshot+news | 1.43 / 1.37 ms | 0.54 / 0.48 ms | 2.62x / 2.87x |
| `generateSignalV2` 1000 bars | 4.436 ms | 1.604 ms | 2.77x |
| `generateSignalsV2` 8 pairs (1 pass) | 10.103 ms | 3.730 ms | **2.71x** |
| **route-shaped cold CPU** (3 passes × 8 pairs = 24 engine calls) | 16.526 ms | 6.581 ms | **2.51x** |
| `runBacktest` 1000 bars / lookback 60 / step 4 | 84.478 ms | 45.660 ms | **1.85x** (wall 1.95x) |
| `analyzeSMC` 250 / 1000 bars | 0.324 / 1.224 ms | 0.101 / 0.419 ms | **3.21x / 2.92x** |
| repeat 100 identical engine calls | 111.64 ms | 35.37 ms | 3.16x |

Canonical single session (`baseline.json` → `after.json`): engine 3.85x bare / 3.02x batch;
route 3-pass 2.65x; backtest 2.08x; SMC 3.70x.

**Mechanisms** (all proven behaviour-identical by the parity harness):
one shared indicator pass per signal (RSI 4×→1 incl. StochRSI; Bollinger 2×→1; ATR 2×→1;
EMA 14 full arrays→5 tail scalars), single kline parse shared with SMC (SMC previously
re-parsed 11×/call), tail-only primitives (`emaTail`, `smaTail`, `bollingerBandsTail`,
`stochRSILastValues`), scorer reuse of precomputed values with standalone fallbacks intact.

**No operation reaches 10x without changing numerics** — reported honestly rather than faked.
Remaining lever identified but not taken: `parseFloat`→`Number` (~10–20% engine CPU) changes
malformed-input semantics.

---

## 5. The "100x" question — measured physical limits

End-to-end `/api/signals` benchmark (fresh process per cold run; all upstreams mocked;
result cache cleared; pristine tree vs fixed tree):

| Scenario | baseline cold | baseline steady* | baseline warm | after cold | after steady* | after warm |
|---|---|---|---|---|---|---|
| upstream RTT 0 ms | 177 ms | **33.9 ms** | 2.4 ms | 169 ms | **29.7 ms** | 3.3 ms |
| upstream RTT 100 ms | 1,360 ms | 124 ms | 1.3 ms | 1,380 ms | 148 ms | 1.9 ms |
| upstream RTT 250 ms | 3,306 ms | 275 ms | 1.5 ms | 3,360 ms | 298 ms | 4.6 ms |

**Wave-4 migration (Hyperliquid-only data path), same harness:**

| Scenario | old cold | new cold | cold factor | old steady | new steady | steady factor |
|---|---|---|---|---|---|---|
| RTT 0 ms | 177 ms | **75.2 ms** | **2.36x** | 33.9 ms | **13.1 ms** | **2.60x** |
| RTT 100 ms | 1,360 ms | **568.6 ms** | **2.39x** | 124.3 ms | **12.6 ms** | **9.84x** |
| RTT 250 ms | 3,306 ms | **1,323 ms** | **2.50x** | 274.6 ms | **15.4 ms** | **17.9x** |

\* steady = JIT-warm, unique cache key, full data-gather + engine with mocked upstream;
left columns are the original SoDEX+SoSoValue path, right columns the wave-4 Hyperliquid path.
The pre-migration CPU-only win was 33.9 → 29.7 ms (1.14x); the data migration then cut the
route's steady path to 13.1 ms (2.6x vs original).

**Ceiling math:**
- Cold @100 ms RTT ≈ 1,370 ms; our CPU saving ≈ 6.7 ms → **~1.005x end-to-end**.
- Even a zero-cost engine leaves ≈1,360 ms (1.008x); 100x would require 13.7 ms — **below the
  ~30 ms mocked-upstream CPU floor**. Physically impossible without removing upstream calls.
- Steady mocked-upstream CPU 30 → ~23.3 ms analytic (**~1.29x**, bound ~1.55x with infinite
  engine speed); measured 1.14x under ambient load.
- **Warm cache hit: 1.00x CPU improvement** (engine not executed); the 73x–2,204x
  cold→warm ratios are the pre-existing 5-minute result cache, not this work.
- **What 100x would actually require:** precompute/push signals out of the request path
  (background warmer + edge/SWR cache), or collapsing the upstream calls across dependency
  waves — architectural, not a CPU optimization.

**Operational finding — ROOT CAUSE FOUND:** the "~52 upstream fetches before any user
request" was **the app's own module-load warm-up** in `src/app/api/signals/route.ts`
(pre-generating the default signal set at boot), not a Next.js internal. The wave-4 data
migration shrank it to **37 Hyperliquid calls on one host** (no API key, no quota) and added
`SIGNALFLOW_DISABLE_WARMUP=1` so benchmarks can measure per-request cost without the race.

---

## 6. Dead-code deletion (workstream 2)

- **Result: 93 files / 19,059 lines = 39.29%** of the `src/` baseline deleted. Final tree
  including the wave-4 migration: `src/` **310 → 218 files, 48,509 → 29,711 lines (−38.75%)**;
  the 660-line offset versus the deleted total is the perf refactor (+), the live-bug fix (+)
  and the migration net line change (−).
- **Method:** TypeScript compiler-API reachability from **65 framework entrypoints**
  (`src/app/**/{page,route,layout,loading,...}` + configs), resolving static imports,
  re-exports, dynamic `import()`, `require()`, `@/*` alias, CSS and type-only edges;
  independent verifier re-hashes candidates and greps the whole repo for import specifiers and
  filename literals; dependency-ordered batches (importers before imported); `.bak` backups;
  per-batch gates with mechanical `SRC-CLEAN` attribution; fresh analyzer + knip at the end.
- **Verification:** 0/93 deleted paths on disk; **0 runtime import references**, 0 config/public
  references; 65 entrypoints intact; fresh knip: 0 unused `src/` files; full production build
  green. One batch-ordering incident was self-detected, fully restored from backup, tooling
  hardened, and disclosed (SUMMARY §5).
- **Honest 50% verdict:** dead-code ceiling is **39.29% now / 40.68% absolute** (9 type-only
  modules, 673 lines, need live-import edits). 50% needs ~4,523 more dead lines that do not
  exist: the remaining code is reachable product surface. Reaching 50% requires removing live
  features (9 of 18 pages are already `/signals` redirect stubs; welcome flow; `/api/v1`
  surface; wallet stack) — a product decision, not deletion.
- **Deferred (reported, not done):** 117 unused exports in 47 live files; 3 unused deps
  (`@react-three/drei`, `@walletconnect/ethereum-provider`, `pg` — package.json is Lead-owned);
  `public/sw.js` untouched.

---

## 7. Historical bugs → property tests (workstream 3)

Input corpus: `reports/history/fix-commits.json` — 117 selected bug/perf commits from 540.
Each commit diff read; the **root-cause invariant** (not the symptom) encoded as a test.

| Metric | Value |
|---|---|
| Commits triaged | **117 / 117** |
| covered / partially / excluded | **78 / 1 / 38** |
| Excluded breakdown | 28 **moot** (24 deleted production paths + 4 SoSoValue clients retired by the wave-4 migration, machine-verified), 3 superseded, 7 concrete (gate/review/manual with exact check) |
| Regression tests | **213 tests in 19 files** (212 pass + 1 expected-fail documenting a live design gap), ~2.5 s |
| Structural source invariants | **38 tests** in `tests/regression/live-source-invariants.test.ts` for UI/architecture fixes still live (cache/SW contract, no fabricated data, chart guards/sort/fullscreen, overflow, SWR persistence, matched-pair fallback, HOLD/NO TRADE, wallet stack, tour targets, anti-resurrection of removed paths) |
| Live regressions found | 1 **HIGH fixed** (see below), 1 MEDIUM design gap (expected-fail) |

Representative encoded invariants: ATR-derived TP/SL (no hardcoded 5%), no chronic HOLD regime
heuristic, no fake SSE log lines, ENAMETOOLONG-safe cache keys, no duplicate cold-start
fetches, provider-secret non-leakage, no-store envelope, tier limits, pair mapping.

**HIGH live bug found & fixed:** `/signal-history` (`SignalHistoryPage.tsx`) fetched live
signals then **fabricated 50 `Math.random()` "historical signals"** and fed them into the
win-rate/PnL/Sharpe display — a direct violation of the repo's "no mock data in production"
contract (fixes 1894f7f/665aaf2). Fixed: page now shows only live engine signals (pending) plus
locally recorded, resolved history from `signalflow_signal_history`, with an explicit truthful
note; regression guard converted from expected-fail to a green structural test.

---

## 8. Implicit invariants (workstream 4)

**Catalog: 129 entries** — **16 PROVED** (10 proof-by-exhaustion domains incl. SMA over 6,144
inputs, pair bijection over 10 pairs, tier monotonicity over 14×3 endpoints, 4-type weight
sums; plus algebraic proofs such as `upper+lower = 2·middle`, liquidation-price identities,
`Σ dynamic weights ∈ 100±4`), **88 TESTED** fast-check properties, **3 FIXED**, **20 REFUTED**
with machine-checked minimal counterexamples, 1 refuted suspicion, 1 observed quirk.
**17 counterexample JSONs**; 10k–20k-run counterexample hunts (4 deliberately-false
contractions falsified and shrunk as a harness self-check). Suite: 157 cases, ~2 s.

**Production bugs found (fix decisions are explicit):**

| # | Finding | Decision |
|---|---|---|
| 1 | **`adx()` always all-NaN** — `plusDM/minusDM` seeded `[NaN]` poisoned Wilder smoothing; ADX/DI never influenced any signal, regime detection always got fallback 20, TREND factor was EMA-only despite docs | **FIXED** (§9). Measured delta: 8/160 actions, 8/160 regimes, confidence −35..+38 |
| 2 | **`calculateConfluence` is not a weighted mean**: base Σw=1.18, up to 1.75 with micro/SMC; neutral factors → 59; real signals can exceed 100 (counterexample 119); thresholds applied to inflated scale | **NOT fixed** — normalising flips 56.7–60.6% of actions on fixture batteries → product decision; quantified in `confluence-normalisation-impact.json` |
| 3 | **Thinking Framework custom weights don't renormalise** (Σ up to 118; mean confluence +8.5, 2/80 action changes) | **NOT fixed** — product decision; expected-fail regression keeps it visible |
| 4 | **Backtest accounting**: gap-through stop exits can yield `LOSS` with +PnL (minimal seed-854 repro); blocked signals double-counted as tradable in win-rate | Documented with repro; needs product decision |
| 5 | Classifier/filter disagreement & non-monotonicity at factor boundaries; coverage guardrail provably a no-op (harmless) | Documented (design-level) |
| 6 | `rsi()` is Cutler-style, not Wilder as commented (bounds still hold; flat series → 99.01) | Documented (design choice, changing it would shift every signal) |
| 7 | `ATR(period=1)` always NaN; signal ids collide within a millisecond | **FIXED** |
| 8 | Paper-trading hook ignores per-type leverage caps; `maxDrawdown` is min-PnL; `analyzeFunding` passes NaN through | Documented (dead UI path / cleared by neutral comparisons) |

**Refuted suspicions** (proof of correctness, kept in catalog): stochRSI alignment/causality is
correct and causal (only an unused local array); coverage-guardrail reachability harmless.

---

## 9. Semantic fixes applied (separate from the behaviour-preserving refactor)

Commit `2dbced0` (checkpoint) — fixes are intentional, measured, and independently re-baselined:

1. **ADX seed** `[NaN] → [0]` — restores finite ADX/DI. Behaviour delta: invariants battery
   8/160 actions + 8/160 regimes; perf golden battery 3/36 engine actions, 16/36 regimes,
   25/36 confidences changed (audited; see `reports/perf/semantic-fix-golden-diff.md`).
2. **ATR(1)** explicit true-range passthrough (was all-NaN).
3. **Signal id** gains monotonic `-<seq>` suffix (same-millisecond uniqueness); parity
   canonicalisation updated.
4. **`SignalHistoryPage`** fake-history removal (HIGH live bug; §7).

Golden-master re-baselined after the fixes: **48 changed + 10 deliberately added cases,
0 unexpected, 0 expected-but-unchanged**; all changes traceable to ADX/ATR/id; parity
**13/13 green at tolerance 0**. Rollback: revert `2dbced0` and restore goldens from the same
commit (all backed up).

---

## 10. Final verification (authoritative)

| Check | Result |
|---|---|
| `bash scripts/gate.sh --full` | **PASSED** (typecheck + lint + tests + production build; see `.ci/gate-final-authoritative.log`) |
| `pnpm exec tsc --noEmit` | clean |
| `pnpm lint` | **0 errors / 40 warnings** (baseline: 54 warnings) |
| `pnpm exec vitest run` | **29 files, 385 passed + 1 expected-fail**, ~5 s |
| Production build | `prisma generate && next build` green, **28 s** (baseline 40.2 s); all routes emitted |
| `src/` | **218 files / 29,711 lines** (from 310/48,509) |
| Live Hyperliquid smoke | 10 signals, `sources.marketData="hyperliquid"`, 10 pairs klines + 3 books + 3 trade feeds + 10 perp contexts; tickers/klines/orderbook/status/balance/analyze all 200 |
| Production JS chunks | 201 files / 8.73 MB uncompressed; CSS 0.18 → **0.14 MB** |
| Performance parity | 13/13 golden-exact on the fixed tree |
| Deleted-file safety | 0 runtime references; 0 files on disk; 65/65 entrypoints intact |

---

## 11. Reproduction

```bash
cd dashboard
bash scripts/gate.sh                  # typecheck + lint + tests
bash scripts/gate.sh --full           # + production build
pnpm exec vitest run                  # full suite (regression + invariants + perf + smoke)
pnpm exec vitest run tests/perf      # tolerance-0 golden parity
pnpm bench -- --runs 3               # pure-CPU benchmark suite (49 rows)
node scripts/e2e/bench-handler.mjs   # cold/steady/warm route benchmark (all upstreams mocked)
# dead-code proof / audit
node scripts/deadcode-analyze.mjs && node scripts/deadcode-verify.mjs && node scripts/deadcode-final-check.mjs
# historical bug corpus → tests mapping
cat reports/bugs/coverage.json
# invariant catalog
sed -n '1,80p' docs/INVARIANTS.md
```

Artifact index: `reports/perf/{SUMMARY.md,baseline.json,after.json,semantic-fix-golden-diff.md}`,
`reports/deadcode/{SUMMARY.md,inventory.json,verify.json,deleted-manifest.json,final-verification.json}`,
`reports/bugs/{SUMMARY.md,coverage.json}`, `reports/invariants/{SUMMARY.md,fixes-applied.json,counterexamples/}`,
`docs/INVARIANTS.md`, `docs/hyperliquid-migration.md`, `reports/final/REPORT.md` (this file),
`reports/perf/e2e-handler-hyperliquid.json`, `reports/history/fix-commits.json`.

---

## 12. Wave-4 data migration — Hyperliquid replaces SoDEX + SoSoValue

The user authorised replacing both market-data providers with the public Hyperliquid API.
Implemented and verified end-to-end (commit `fa48688`; full detail in
`docs/hyperliquid-migration.md`).

- **New keyless client** `src/lib/hyperliquid.ts`: timeout, TTL cache (window-aligned for
  candles), concurrency cap 8, response mapping, `XAUT ↔ PAXG` gold alias.
- **Shims, zero call-site churn**: `src/lib/sodex.ts` / `src/lib/sodex-perps.ts` keep their
  exact old signatures/types but delegate to Hyperliquid; `src/lib/sosovalue.ts` is
  decommissioned (typed empty/neutral data, no network). Live order placement is disabled;
  read-only perp positions/balances come from `clearinghouseState`.
- **Routes simplified**: `/api/signals` and `/api/signals/analyze` lost the SoSoValue fetch
  waves, `/api/v1` data-fetcher and `/api/status` migrated; fundamentals degrade to neutral
  through the existing "no data" branches. E2E mock now serves Hyperliquid shapes.
- **Tests**: `hyperliquid-client.test.ts` (shape mapping + timeout/cache/concurrency
  invariants re-encoded from the retired SoDEX suite) and `hyperliquid-decommission.test.ts`
  (zero-network stubs). Bug corpus retagged: 4 SoSoValue commits → *moot* (client deleted),
  2 SoDEX client commits stay *covered* against the new client.
- **Measured outcome** (same E2E harness, all upstreams mocked, fresh process per run):
  cold route **2.36–2.50x faster** (75 ms @0 RTT, 569 ms @100 ms, 1.32 s @250 ms vs
  177 ms / 1.36 s / 3.31 s), steady route **2.6x / 9.8x / 17.9x** faster, warm cache <1 ms.
  Boot warm-up shrank 52 → 37 calls on a single keyless host.
- **Live verification (real network):** 10 signals generated with
  `sources.marketData="hyperliquid"`, 10 pairs of klines, 3 orderbooks, 3 trade feeds,
  10 perp contexts; `/api/market/tickers|klines`, `/api/orderbook`, `/api/status`,
  `/api/balance`, `/api/signals/analyze` all returned 200 live data. Full gate green.

## 13. Risks & follow-ups

1. **Warm-up at boot** — now identified and sanitised (37 keyless Hyperliquid calls; disable
   with `SIGNALFLOW_DISABLE_WARMUP=1` when measuring per-request cost). No quota risk.
2. **Confluence scale / Thinking-Framework normalization** — product decision with large
   behavioural impact (56.7–60.6% action flips if normalized); quantified evidence provided.
3. **Backtest gap-through accounting + blocked-signal win-rate** — product decision; minimal
   repro provided.
4. **Remaining deletions deferred:** 117 unused exports in 47 live files, 3 unused deps,
   9 type-only modules (673 lines). Ceiling analysis says 50% needs feature removal.
5. **UI automatically tested only structurally** — no jsdom/@testing-library in the repo;
   adding it would let the remaining browser-only historical fixes become executable tests.
6. **Fundamentals stay empty after the migration** — `docs/hyperliquid-migration.md` §Known
   limits: ETF/macro/news/treasury panels degrade and their factor scores are neutral; a new
   fundamentals provider is required to restore them. Live order placement is disabled;
   read-only Hyperliquid perp positions/balances still work.
6. **Deleted features** are recoverable from git history; some docs/READMEs still reference
   removed pages/components (cosmetic).
7. **Deletion rollback:** all batch backups retained in `.ci/deadcode-backup/`
   (`node scripts/deadcode-delete.mjs --restore <timestamp>`).
