# CPU benchmark + golden-parity harness (`benchmarks/`)

Owner: **perf** workstream (see `reports/PROTOCOL.md`).

This directory measures the **pure-CPU** signal-generation hot path and guards
numeric behaviour. It deliberately does **not** measure the network: the real
`GET /api/signals` path is dominated by external SoDEX/SoSoValue/Hyperliquid
calls plus a 5-minute result cache (route-level E2E is the Lead's harness).

## Run

```bash
cd dashboard
pnpm bench                                   # full suite (medians of 2 runs), writes reports/perf/bench-latest.json
pnpm bench -- --out reports/perf/after.json  # explicit output path
pnpm bench -- --runs 3                       # more independent runs (median aggregation)
pnpm bench -- --quick                        # ~5x faster smoke run
pnpm bench -- --filter engine                # only rows whose "group/name" contains "engine"
pnpm bench -- --json-only                    # machine-readable output only
```

Every row reports both wall-clock (`ms/op`, p50/p95) and **process CPU time**
(`cpu_ms/op`, user+system): CPU time is far less sensitive to other processes
on the machine, so it is the primary metric for before/after comparisons.
Ambient-load noise is real on shared machines — the report uses **paired,
alternating baseline/optimized runs** and medians, plus unchanged "control"
rows to estimate drift.

## Fixtures (deterministic — no wall clock, no randomness at run time)

`benchmarks/fixtures.ts` uses a seeded `mulberry32` PRNG:

| Fixture | Shape |
|---|---|
| `makeKlines({bars, regime, seed})` | OHLCV for regimes `trending_up`, `trending_down`, `ranging`, `volatile`, `mixed`; 250/1000-bar series and route-shaped 120/60-bar confluence series |
| `makeKlinesMap(pairs, bars, regime)` | 8 supported pairs, per-pair seeds (`hashString(pair:regime)`) |
| `makeTrades`, `makeOrderbook`, `makePerpsTicker`, `makeSnapshot`, `makeNews` | deterministic microstructure/context inputs |

## Scenario groups

| Group | What it measures |
|---|---|
| `indicators` | every indicator at 250 and 1000 bars (scaling check) |
| `engine` | one `generateSignalV2` call per fixture/trading type; bare vs microstructure vs snapshot+news; 60/120/1000-bar lengths |
| `batch` | `generateSignalsV2` over 8 pairs; `route_cold_3passes` mirrors `/api/signals`: primary TF 250b + 2 confluence TFs (120b/60b) = 24 engine calls |
| `backtest` | `runBacktest` 1000 bars, lookback 60, step 4, resolution 12 |
| `micro` | `analyzeSMC`, `analyzeTradeFlow`, `analyzeDepth`, `analyzeFunding` |
| `components` | individual score/indicator sub-functions, used to attribute engine cost |
| `repeat` | identical repeated calls (quantifies pure recompute cost a cache could remove) |

## Golden-master parity (`tests/perf/`)

`benchmarks/golden-cases.ts` defines deterministic parity cases;
`benchmarks/write-golden.ts` captures them; `tests/perf/engine-parity.test.ts`
requires **byte-identical canonical JSON** (tolerance 0):

```bash
pnpm exec tsx benchmarks/write-golden.ts       # capture goldens from the current tree
pnpm exec vitest run tests/perf                # re-compute + compare (tolerance 0)
```

- Goldens live in `tests/perf/golden/{indicators,engine,batch,backtest,micro}.json`.
- Canonicalization: sorted keys, full float precision via JSON shortest
  round-trip, `$NaN` / `$Infinity` / `$-Infinity` / `$-0` sentinels (JSON cannot
  carry those), and only the `Date.now()` suffix of `SignalV2.id` is normalized.
- Coverage: 160 indicator cases, 37 `generateSignalV2` cases (5 regimes ×
  4 trading types + micro/snapshot/profiles/too-few-bars), 2 batch cases, the
  full backtest summary + signals/equity hashes, and 22 micro/component cases.
- Regenerate goldens **only for an intentional, reviewed behaviour change**
  (commit them together with the change and explain the diff). The perf refactor
  itself kept the original goldens untouched.
- Tail-only helpers added by the perf work (`emaTail`, `smaTail`,
  `bollingerBandsTail`, `stochRSILastValues`) are additionally cross-checked
  against the full implementations with `Object.is` (exact, NaN/-0 aware) across
  lengths/periods/degenerate series in the same test file.

## Notes / limits

- `parseFloat` is kept (instead of unary `+`, ~2.3x faster) deliberately:
  `parseFloat` parses numeric prefixes and keeps current behaviour on malformed
  SoDEX strings. Deleting that safety margin would be a semantic choice.
- `adx()` currently computes guaranteed-all-NaN arrays (see
  `reports/perf/SUMMARY.md` — latent input bug reported to the Lead, not fixed in
  this behaviour-preserving branch); the benchmark still measures it as called.
- Route-level server E2E (mocked upstream, `next start`, cache key behaviour) is
  owned by the Lead: `scripts/e2e/`, `reports/perf/e2e-*.json`.
