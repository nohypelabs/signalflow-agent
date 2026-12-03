# Golden-master diff audit — post-A/B semantic fixes

Date: 2026-12-03 · owner: perf · tree: `wave3-hardening` (base `e0853f6` +
behaviour-preserving perf refactor + three Lead semantic fixes, uncommitted).

## What changed semantically (Lead-owned, applied after the locked A/B numbers)

1. **ADX seed fix** — `src/lib/strategy/signal-engine-v2/indicator-engine.ts`:
   `plusDM`/`minusDM` seeded `[NaN]` → `[0]`. Before: seed sum included the
   sentinel NaN, poisoning all Wilder smoothing, so `adx()` returned
   **guaranteed all-NaN** `adx`/`plusDI`/`minusDI` arrays and the engine always
   used the ADX=20 fallback. After: finite ADX/DI → TREND factor, regime
   detection, confidence and actions change.
2. **ATR(1) fix** — `src/lib/strategy/indicators.ts`: period=1 now returns the
   raw true range instead of all-NaN (the generic seed branch was unreachable).
3. **Signal id uniqueness** — `signal-builder.ts`: id shape changed from
   `v2-<base>-<epochMs>` to `v2-<base>-<epochMs>-<monotonicSeq>` so two signals in
   the same millisecond cannot collide. The parity harness canonicalises both
   runtime numbers: `v2-<base>-<timestamp>-<seq>`.

## Method

- Old goldens (pre-semantic-fix, still tolerance-0-referenced against the
  pristine engine) were snapshotted before regeneration; new goldens were
  generated from the fixed tree with `pnpm exec tsx benchmarks/write-golden.ts`.
- Recursive canonical diff over every case in every group (222 pre-existing cases;
  +10 new cases added deliberately for ATR(1), see below).
- Expected-change set derived independently from the fixes: only ADX/ATR-sensitive
  indicator rows + everything downstream of ADX in engine/batch/backtest, plus id
  shape. Any diff outside that set would have been a red flag.

```bash
pnpm exec tsx benchmarks/write-golden.ts   # regenerate from fixed tree
pnpm exec vitest run tests/perf            # must be 13/13 green, tolerance 0
```

## Result: 48 changed existing cases + 10 added cases, **0 unexpected**

| Group | Changed | Added | Expected? |
|---|---|---|---|
| `indicators` | 8 (`*/adx14` for all 8 multi-bar fixtures) | 10 (`*/atr1`) | ✅ ADX fix; ATR(1) coverage gap closed deliberately |
| `engine` | 36 (all non-null `generateSignalV2` cases) | 0 | ✅ ADX propagates through TREND/regime/confidence/actions/reasoning |
| `batch` | 2 (`8pairs_mixed250_bare`, `8pairs_mixed250_intraday`) | 0 | ✅ same propagation, 8 pairs |
| `backtest` | 1 (summary + signals/equity hashes) | 0 | ✅ signals/actions/perf stats change |
| `micro` | 1 (`components/scoreTrend`) | 0 | ✅ the only direct consumer of ADX among the component cases |

Unchanged (verified, no unexpected ripple): all `sma/ema/rsi/macd/bollingerBands/
atr14/obv/roc/stochRSI/findSupportResistance/last/normalizeKlines` indicator
cases; `too_few_bars_returns_null`; `analyzeSMC` (×3), `analyzeTradeFlow`,
`analyzeDepth` (×2), `analyzeFunding` (×2), `scoreMomentum`, `scoreVolatility`,
`scoreVolume`, `scoreStructure`, `buildDimensions`, `calculateConfluence`,
`classifySignal`, `applyCoverageGuardrail`, `passesFilter`, `classifyTradeSetup`,
`calibrateSignalQuality`, `calculateTPSL`.
Interesting: `components/detectRegime` golden is unchanged because for that
fixture the newly-finite ADX lands on thresholds that yield the same regime label
— verified rather than assumed.

## Indicator evidence (old all-NaN → finite)

`minimal60/adx14` (full arrays are stored for ≤120-bar fixtures):

| facet | old tail | new tail |
|---|---|---|
| `adx` | `[$NaN, $NaN, $NaN]` | `[21.8592…, 21.9414…, 21.7925…]` |
| `plusDI` | `[$NaN, $NaN, $NaN]` | `[15.9123…, 14.8498…, 15.0921…]` |
| `minusDI` | `[$NaN, $NaN, $NaN]` | `[23.6376…, 23.7261…, 22.5710…]` |

`monotone60/adx14`: old all `$NaN` → new `adx = [100, 100, 100]`,
`plusDI ≈ [66.54, 66.55, 66.56]`, `minusDI = [0, 0, 0]` (consistent with a
strictly rising series).

`*/atr1` cases are new: ATR(1) previously had no golden coverage (only `atr14`
was captured), so the semantic fix that made it finite would have been untested.
The added cases now lock the fixed contract: `atr(highs, lows, closes, 1)` is the
per-bar true range (`highs[0]-lows[0]` for bar 0), e.g. monotone-rising series →
`[1, 1.5, 1.5, …]` for the 1-wide fixture bars.

## ADX impact on engine outputs (36 numeric golden cases)

| Metric | Changed |
|---|---|
| `action` | 3/36 |
| `regime` | 16/36 |
| `confidence` | 25/36 |
| any of the three | 30/36 |

Full list (old → new):

| case | action | → | regime | → | confluence | → | confidence | → |
|---|---|---|---|---|---|---|---|---|
| `lowPrice60/intraday` | WEAK_LONG | HOLD | TRENDING_DOWN | TRENDING_DOWN | 57 | 54 | 37 | 34 |
| `lowPrice60/position` | WEAK_LONG | HOLD | TRENDING_DOWN | TRENDING_DOWN | 57 | 52 | 37 | 32 |
| `lowPrice60/scalping` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_DOWN | 60 | 59 | 40 | 39 |
| `lowPrice60/swing` | WEAK_LONG | HOLD | TRENDING_DOWN | TRENDING_DOWN | 58 | 54 | 38 | 34 |
| `minimal60/intraday` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_UP | 68 | 67 | 47 | 46 |
| `minimal60/position` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_UP | 65 | 63 | 44 | 42 |
| `minimal60/scalping` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_UP | 71 | 71 | 50 | 50 |
| `minimal60/swing` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_UP | 67 | 66 | 46 | 45 |
| `mixed1000/position` | HOLD | HOLD | TRENDING_DOWN | TRENDING_DOWN | 64 | 66 | 43 | 45 |
| `mixed1000/swing` | HOLD | HOLD | TRENDING_DOWN | TRENDING_DOWN | 64 | 65 | 43 | 44 |
| `mixed250/bare_default_type` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 86 | 86 | 89 | 79 |
| `mixed250/custom_type_profiles` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 101 | 101 | 98 | 92 |
| `mixed250/intraday` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 87 | 87 | 90 | 80 |
| `mixed250/position` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 84 | 84 | 87 | 77 |
| `mixed250/scalping` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 86 | 86 | 89 | 79 |
| `mixed250/swing` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 84 | 84 | 87 | 77 |
| `mixed250/with_microstructure` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 102 | 102 | 98 | 92 |
| `mixed250/with_snapshot_news` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | RANGING | 86 | 86 | 89 | 79 |
| `monotone60/intraday` | WEAK_LONG | WEAK_LONG | TRENDING_UP | TRENDING_UP | 81 | 84 | 60 | 63 |
| `monotone60/position` | WEAK_LONG | WEAK_LONG | TRENDING_UP | TRENDING_UP | 79 | 85 | 58 | 64 |
| `monotone60/scalping` | WEAK_LONG | WEAK_LONG | TRENDING_UP | TRENDING_UP | 79 | 80 | 58 | 59 |
| `monotone60/swing` | WEAK_LONG | WEAK_LONG | TRENDING_UP | TRENDING_UP | 78 | 83 | 57 | 62 |
| `trending250/intraday` | WEAK_LONG | WEAK_LONG | TRENDING_UP | RANGING | 72 | 72 | 51 | 51 |
| `trending250/position` | WEAK_LONG | WEAK_LONG | TRENDING_UP | RANGING | 78 | 78 | 57 | 57 |
| `trending250/scalping` | WEAK_LONG | WEAK_LONG | TRENDING_UP | RANGING | 67 | 67 | 46 | 46 |
| `trending250/swing` | WEAK_LONG | WEAK_LONG | TRENDING_UP | RANGING | 74 | 74 | 53 | 53 |
| `volatile250/intraday` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_DOWN | 58 | 57 | 38 | 37 |
| `volatile250/position` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_DOWN | 68 | 65 | 47 | 44 |
| `volatile250/scalping` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_DOWN | 57 | 56 | 37 | 36 |
| `volatile250/swing` | WEAK_LONG | WEAK_LONG | TRENDING_DOWN | TRENDING_DOWN | 65 | 63 | 44 | 42 |

## Conclusion

The golden diff is exactly the ADX/ATR/id-shape blast radius and nothing else:
48 changed + 10 deliberately added cases, 0 unexpected. Post-fix parity is
tolerance-0 green (`13/13 tests`). The behaviour-preserving perf numbers in
`reports/perf/SUMMARY.md` §3–§4 are unaffected as measurements (they predate the
fix; the fix changes which branches execute, not the cost structure).
