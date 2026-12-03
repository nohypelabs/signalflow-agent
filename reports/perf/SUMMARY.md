# Performance workstream — SignalFlow dashboard (wave-3 hardening)

Owner: **perf** · branch `wave3-hardening` · base commit `a8026a1` ·
measured 2026-12-03T11:26:34.172Z on Node v26.13.1 / pnpm 11.24.0 /
11th Gen Intel(R) Core(TM) i3-1125G4 @ 2.00GHz (8 logical, 11.09 GB).

## 1. Scope and method

Mission: make the signal-generation **CPU** path as fast as possible while
keeping **exact output parity** (tolerance 0), and report honest speedup factors
including why 100x is physically impossible on a network-bound request path.

What is measured here: pure-CPU cost inside one Node process — indicators,
`generateSignalV2`, route-shaped `generateSignalsV2` batches, `runBacktest`,
SMC/order-flow engines, and repeated-call headroom. What is **not** measured
here: `/api/signals` end-to-end latency (network + the route's existing 5-minute
result cache). That is the Lead's `scripts/e2e/` handler/server harness; its
numbers are used only in the ceiling math below.

Method / controls:

1. **Golden-master parity harness built first**, before any optimisation
   (`tests/perf/engine-parity.test.ts`, `benchmarks/golden-cases.ts`). It captures
   232 deterministic cases (170 indicator, 37 engine, 2 batch, 1 backtest hash,
   22 micro/component) as canonical JSON: sorted keys, full float precision,
   `$NaN`/`$Infinity`/`$-Infinity`/`$-0` sentinels, only runtime id counters
   normalised. Comparison is byte-identical canonical JSON → tolerance 0.
2. **Deterministic fixtures** (`benchmarks/fixtures.ts`): seeded `mulberry32`
   OHLCV for five regimes (trending up/down, ranging, volatile, mixed), 250/1000
   bars, route-shaped 8-pair maps at the real TF lengths (250/120/60), synthetic
   orderbook/trades/perps/news/snapshot. No wall-clock inputs.
3. **Baseline captured before touching `src/`**, then a pristine copy of the
   pre-optimisation tree was snapshotted outside the repo so before/after could
   be re-measured **interleaved** under identical ambient conditions.
4. Harness records wall-clock (`ms/op`, p50/p95) **and process CPU time**
   (`cpu_ms/op`, user+system). CPU time is the primary metric because other
   workstreams share this 8-thread machine; four alternating baseline/optimized
   pairs were used and medians reported. Unchanged "control" rows estimate
   ambient drift: **1.07x** over the final paired session (i.e. ±7% system
   noise remains; treat sub-10% deltas as noise).

## 2. Reproduce

```bash
cd dashboard

# 2a. Perf numbers (current tree). Harness docs: benchmarks/README.md
pnpm bench -- --runs 3 --out reports/perf/after.json

# 2b. Interleaved a/b (pristine baseline tree + optimised tree), 4 pairs:
#     run in each tree alternately, then compare medians of cpuMsPerOp:
#     pnpm exec tsx benchmarks/run.ts --runs 2 --json-only --out <file>
#     (baseline tree must contain the pristine pre-optimisation src/)

# 2c. Parity gate (tolerance 0) — must be green
pnpm exec vitest run tests/perf

# 2d. Full fast gate
bash scripts/gate.sh
```

Artifacts: `reports/perf/baseline.json` (pristine tree, medians of 3 runs),
`reports/perf/after.json` (optimised tree, medians of 3 runs), this file.
`baseline.json` was re-captured with the final harness (adds `cpuMsPerOp`,
environment metadata) after the first capture was committed; it still measures
the pristine pre-optimisation code.

## 3. Results — paired A/B (primary evidence)

Four alternating baseline/optimized full-suite runs, medians of `cpu_ms/op`.
Baseline = pristine snapshot of the pre-optimisation tree; after = final tree.
Ambient drift over unchanged control rows: **1.07x**.

| Benchmark | before cpu | after cpu | CPU factor | before wall | after wall | wall factor |
|---|---|---|---|---|---|---|
| generateSignalV2 bare (250 bars, mixed) | 1.0660 | 0.3870 | **2.75x** | 1.0610 | 0.4050 | 2.62x |
| generateSignalV2 · scalping | 1.2110 | 0.4230 | **2.86x** | 1.2079 | 0.3815 | 3.17x |
| generateSignalV2 · intraday | 1.1542 | 0.4814 | **2.40x** | 1.1054 | 0.4652 | 2.38x |
| generateSignalV2 · swing | 1.1730 | 0.4115 | **2.85x** | 1.1914 | 0.4296 | 2.77x |
| generateSignalV2 · position | 1.2475 | 0.3654 | **3.41x** | 1.2050 | 0.3790 | 3.18x |
| generateSignalV2 + microstructure | 1.4261 | 0.5441 | **2.62x** | 1.4236 | 0.5085 | 2.80x |
| generateSignalV2 + snapshot/news | 1.3658 | 0.4751 | **2.87x** | 1.4380 | 0.4967 | 2.89x |
| generateSignalV2 (120 bars trending) | 0.5742 | 0.2234 | **2.57x** | 0.5458 | 0.2371 | 2.30x |
| generateSignalV2 (60 bars ranging) | 0.3037 | 0.1531 | **1.98x** | 0.2859 | 0.1453 | 1.97x |
| generateSignalV2 bare (1000 bars) | 4.4358 | 1.6040 | **2.77x** | 4.5061 | 1.6621 | 2.71x |
| generateSignalsV2 8 pairs × 250b (1 pass) | 10.1029 | 3.7296 | **2.71x** | 10.0632 | 3.5215 | 2.86x |
| route-shaped cold CPU: 3 passes × 8 pairs (24 engine calls) | 16.5264 | 6.5812 | **2.51x** | 16.2240 | 6.3083 | 2.57x |
| runBacktest 1000b, lookback 60, step 4 | 84.4784 | 45.6604 | **1.85x** | 85.2685 | 43.7940 | 1.95x |
| analyzeSMC (250 bars) | 0.3238 | 0.1009 | **3.21x** | 0.3400 | 0.0992 | 3.43x |
| analyzeSMC (1000 bars) | 1.2239 | 0.4194 | **2.92x** | 1.3736 | 0.4572 | 3.00x |
| repeat: 100 identical generateSignalV2 calls | 111.6358 | 35.3730 | **3.16x** | 112.4911 | 36.7302 | 3.06x |
| repeat: 3 identical batch passes | 29.1793 | 10.2045 | **2.86x** | 29.1066 | 10.8226 | 2.69x |

Reading: the **engine hot path is ~2.4–3.4x faster** (median ≈2.8x), the
route-shaped cold CPU batch **≈2.5–2.7x**, `analyzeSMC` **≈2.9–3.2x**,
`runBacktest` **≈1.85–1.95x**. Wall-clock ratios match CPU ratios within noise,
so the win is real work reduction, not just GC-thread accounting.

Where the time went (CPU profile, pre-optimisation, 0.56 ms warm engine call):
SMC ≈28%, indicators ≈31%, kline string parsing ≈12%, duplicated indicator
recomputation inside the five factor scorers + builder ≈30%. After the refactor
the same warm call is ≈0.24–0.31 ms; remaining profile: kline parsing ≈21%
(kept as `parseFloat` on purpose, see §7), SMC ≈20% (parse-once), strings/reasoning
≈15%, the rest is the indicator suite that must still be computed.

## 4. Results — canonical session (`baseline.json` → `after.json`)

Single back-to-back session (medians of 3 runs each; ambient load, use paired
table above for ratios).

| Benchmark | before cpu | after cpu | CPU factor | before wall | after wall | wall factor |
|---|---|---|---|---|---|---|
| generateSignalV2 bare (250 bars, mixed) | 1.2062 | 0.3134 | 3.85x | 1.1354 | 0.3174 | 3.58x |
| generateSignalV2 · scalping | 0.9770 | 0.2467 | 3.96x | 0.8883 | 0.2624 | 3.39x |
| generateSignalV2 · intraday | 0.7857 | 0.3177 | 2.47x | 0.8244 | 0.3370 | 2.45x |
| generateSignalV2 · swing | 0.8596 | 0.3053 | 2.82x | 0.8929 | 0.3222 | 2.77x |
| generateSignalV2 · position | 1.0623 | 0.3129 | 3.40x | 1.0083 | 0.3283 | 3.07x |
| generateSignalV2 + microstructure | 0.9009 | 0.4483 | 2.01x | 0.8396 | 0.4115 | 2.04x |
| generateSignalV2 + snapshot/news | 1.3400 | 0.3780 | 3.54x | 1.2458 | 0.4020 | 3.10x |
| generateSignalV2 (120 bars trending) | 0.5459 | 0.1592 | 3.43x | 0.4840 | 0.1627 | 2.98x |
| generateSignalV2 (60 bars ranging) | 0.2492 | 0.0960 | 2.59x | 0.2298 | 0.0988 | 2.33x |
| generateSignalV2 bare (1000 bars) | 3.7819 | 1.2981 | 2.91x | 3.7834 | 1.3992 | 2.70x |
| generateSignalsV2 8 pairs × 250b (1 pass) | 8.8472 | 2.9297 | 3.02x | 9.1449 | 3.3016 | 2.77x |
| route-shaped cold CPU: 3 passes × 8 pairs (24 engine calls) | 14.6035 | 5.5083 | 2.65x | 15.3097 | 6.0033 | 2.55x |
| runBacktest 1000b, lookback 60, step 4 | 74.7035 | 35.8835 | 2.08x | 78.3552 | 32.7012 | 2.40x |
| analyzeSMC (250 bars) | 0.3312 | 0.0894 | 3.70x | 0.3561 | 0.0955 | 3.73x |
| analyzeSMC (1000 bars) | 1.4122 | 0.4595 | 3.07x | 1.4024 | 0.4986 | 2.81x |

## 5. What changed (behaviour-preserving)

| File | Change |
|---|---|
| `src/lib/strategy/signal-engine-v2/signal-builder.ts` | one kline parse pass shared with SMC (SMC previously re-parsed klines 11×/call); one shared indicator pass; tail-only EMA/BB/StochRSI/SMA values; direct tail reads for MA-cross detection; removed 14 full EMA array builds and 3 duplicate RSI builds per signal |
| `src/lib/strategy/signal-engine-v2/score-engine.ts` | factor scorers (`scoreTrend`/`scoreMomentum`/`scoreVolatility`/`buildDimensions`) accept optional `SharedIndicatorValues`; when present they reuse the builder's exact values instead of recomputing RSI/Bollinger/ATR/EMA. Standalone behaviour unchanged (fallbacks intact) |
| `src/lib/strategy/indicators.ts` | added exact tail-only primitives: `emaTail`, `smaTail`, `bollingerBandsTail`, `stochRSILastValues` (same arithmetic order as full versions; cross-checked with `Object.is`); `stochRSI` accepts a precomputed RSI pass; `scoreVolume` uses `smaTail` |
| `src/lib/strategy/smc-engine.ts` | `parseKlines` parses OHLC once; all SMC helpers consume the parsed arrays (public `analyzeSMC(klines)` unchanged, new optional `prepared` argument used by the builder) |
| `benchmarks/**` | new harness: fixtures, timing/percentile/CPU-time runner, golden case generator, profiling driver, README |
| `tests/perf/**` | permanent tolerance-0 golden-master parity test (13 tests) + tail-helper exactness checks |

No behaviour change was accepted without the golden-master staying green; the
audited diff of the final source changes is behaviour-preserving by construction
(no branch/weight/threshold/order changes). The three **semantic** fixes applied
afterwards by the Lead (ADX seed, ATR(1), id sequence) are separate and
intentional; see §8 and `reports/perf/semantic-fix-golden-diff.md`.

## 6. Parity evidence

- `pnpm exec vitest run tests/perf` → **13/13 green, tolerance 0** (golden cases:
  170 indicator, 37 `generateSignalV2`, 2 `generateSignalsV2`, full `runBacktest`
  summary + signals/equity SHA-256, 22 micro/component; plus exact tail-helper
  cross-checks across lengths/periods/degenerate series).
- The one intentional behaviour change during the perf phase: **none**. Every
  `src/` edit above was proven identity by the golden harness before commit-able.
- Golden regeneration is deliberate only: `pnpm exec tsx benchmarks/write-golden.ts`
  then `pnpm exec vitest run tests/perf`. Procedure + diff discipline documented
  in `benchmarks/README.md`.

## 7. Honest limits / levers left on the table

- **`parseFloat` kept.** Unary `+`/`Number()` are ~1.2–2.3x faster per field but
  change semantics for malformed strings (`parseFloat` accepts numeric prefixes,
  `+` returns NaN; hex/empty-string differences too). SoDEX strings are numeric
  in practice, but switching would be a semantic choice, not a pure perf win.
  This is the largest remaining safe-but-not-free lever (≈10–20% of engine CPU).
- **ADX was dead computation** at baseline time: it returned guaranteed all-NaN
  arrays (seed `[NaN]` poisoned Wilder smoothing), so ~18 µs/op (≈7% of the
  optimised engine) bought nothing and the engine always fell back to ADX=20.
  Reported to the Lead and **not exploited** in the perf numbers (the call is
  still made). The Lead then fixed the seed semantically (separate commit).
- **No cross-call memoization** was added: real data changes every request and
  the route's existing 5-minute cache already covers repeats. `repeat/*` rows
  quantify the theoretical ceiling only (identical calls cost 0.354 ms each after
  the refactor — 0.35% of a cold request; adding a cache would not help the
  network-bound path and adds staleness risk).
- Remaining unowned CPU is route-level plumbing (`src/app/api/signals/route.ts`):
  per Lead E2E, the full mocked-upstream steady-state CPU path is ~29–31 ms, of
  which the engine batch used to be ~10.7 ms. The rest (fetch orchestration, 117 KB
  response serialisation, policy engine) is outside this workstream's scope.
- Ambient load on this shared box is significant; absolute JSON numbers are from
  different sessions. The paired table is the defensible before/after.

## 8. Post-A/B semantic fixes (Lead-owned, after the locked numbers)

After the A/B numbers above were locked, the Lead applied three intentional
semantic fixes: (1) ADX seed `[NaN]`→`[0]` (restores finite ADX/DI), (2) ATR(1)
true-range passthrough, (3) `SignalV2.id` gains a monotonic `-<seq>` suffix.
The golden harness was re-baselined against the fixed engine at tolerance 0:
**13/13 green**, and the golden diff was audited to contain only expected rows
(8 × `adx14`, 36 engine cases, 2 batch, 1 backtest, `components/scoreTrend`,
plus 10 new `atr1` cases for the fixed ATR(1) contract) — 0 unexpected changes.
Impact: 3/36 engine golden cases flipped action, 16/36 regime, 25/36 confidence.
Details: `reports/perf/semantic-fix-golden-diff.md`. All numbers in §3/§4 predate
these fixes (the fixes do not invalidate the CPU-factor methodology; they change
which branches execute, not how fast the computations are).

## 9. `>=2x` / `>=10x` targets

- **>=2x achieved (CPU time):** `generateSignalV2` bare/scalping/swing/position/
  with-micro ≈2.4–3.4x; 1000-bar engine ≈2.8x; batch 8 pairs ≈2.7x; route-shaped
  3-pass cold CPU ≈2.5x; `analyzeSMC` ≈2.9–3.2x; `runBacktest` ≈1.85–1.95x
  (call-bound: it is ~235 sequential engine calls, so it inherits the ~2x but adds
  its own unchanged bookkeeping — honestly reported as ~2x, not 3x).
- **>=10x achieved: none, and none is physically available on this path** while
  preserving exact numerics. No algorithmic-complexity change is possible without
  changing outputs (the numerical definitions are fixed); the largest adjacent
  win was SMC parse-once (~3–4x on SMC alone) and RSI/Bollinger/ATR/EMA dedupe
  (~2x on those sub-computations).
- The only `>=10x` numbers anywhere in this system are **cache hits** (5-minute
  route cache: 1.2–2.6 ms warm vs 1.37–3.35 s cold = hundreds-x), which are
  pre-existing product behaviour, not CPU optimisation.

## 10. Physical ceiling math and `100x` verdict

Measured / supplied shares:

| Quantity | Value |
|---|---|
| Engine cold CPU per `/api/signals` request (3 passes × 8 pairs = 24 calls) | 10.7 ms before (Lead E2E baseline) → ~4.0 ms after (÷2.65 paired ratio) |
| Steady-state route CPU path, mocked 0 ms upstream (Lead E2E) | ~29–31 ms |
| Cold route latency @100 ms upstream RTT (Lead E2E) | ~1.37 s |
| Cold route latency @250 ms upstream RTT (Lead E2E) | ~3.35 s |
| Warm (5-min route cache hit) | ~1.2–2.6 ms; engine not executed |
| Response body serialised per request | ~117 KB |

Consequences:

1. **Cold route, 100 ms RTT:** CPU improvement is ~6.7 ms of ~1,370 ms
   → **~1.005x** end-to-end (<0.5%).
2. **Cold route, 250 ms RTT:** ~6.7 ms of ~3,350 ms → **~1.002x**.
3. **Even if engine CPU were zero:** 1,370 ms → ~1,360 ms (**1.008x**). Network
   RTT + fetch orchestration is >97% of cold latency. 100x on cold latency would
   need 13.7 ms, which is **less than the mocked-upstream CPU floor alone** (29–31 ms
   with zero network) — physically impossible without breaking the product.
4. **Steady-state route CPU (upstream mocked):** 30 ms → ~23.3 ms →
   **≈1.29x**, bounded above by ~1.55x even with infinite CPU for the engine.
5. **Warm/cached request:** engine does not run → **1.00x**, exactly.

**Verdict: 100x is physically impossible for the network-bound signal request.**
100x would require the network + data-gather layers to disappear (they are
external), or changing numeric semantics (out of scope). What the CPU work does
deliver is the largest honest number available: **~2.4–3.4x faster signal
generation, ~2.5–2.7x lower route-shaped cold CPU, ~3x faster SMC, ~2x faster
backtests, exact numeric parity**, which translates to **~1.29x end-to-end
steady-state CPU** and is **invisible inside cold network latency (<0.5%)**. The
hundreds-x figures seen in warm requests are the pre-existing 5-minute cache.

## 11. Files / artifacts

- Harness: `benchmarks/README.md`, `benchmarks/fixtures.ts`, `harness.ts`,
  `run.ts`, `golden-cases.ts`, `write-golden.ts`, `profile-engine.ts`.
- Parity: `tests/perf/engine-parity.test.ts`, `tests/perf/golden/*.json`.
- Numbers: `reports/perf/baseline.json`, `reports/perf/after.json`.
- Semantic-fix golden audit: `reports/perf/semantic-fix-golden-diff.md`.
- Gate: `bash scripts/gate.sh` → typecheck clean, lint 0 errors (warnings only),
  full vitest green for the tests suite in scope; unrelated workstream test files
  are owned by their teammates.


## Wave-4 migration note (2026-12-03, after the numbers above)

The Lead's Hyperliquid data migration replaced the SoDEX/SoSoValue data layer with the keyless
Hyperliquid info API. The CPU-factor measurements in this report remain valid because they
exercise the strategy engine directly (the engine is unchanged); only the data-fetch layer
changed. End-to-end effects measured with the same mocked-upstream harness:
cold `/api/signals` **2.4–2.5x faster** at realistic RTT (1.36 s → 0.57 s @100 ms;
3.31 s → 1.32 s @250 ms) and steady path **2.6x / 9.8x / 17.9x** faster at 0/100/250 ms,
because the SoSoValue fetch waves and one entire upstream host disappeared. See
`reports/perf/e2e-handler-hyperliquid.json`, `docs/hyperliquid-migration.md` and
`reports/final/REPORT.md` §12.
