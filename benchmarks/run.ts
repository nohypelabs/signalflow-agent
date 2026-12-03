#!/usr/bin/env tsx
/**
 * Pure-CPU benchmark harness for the SignalFlow signal engine.
 *
 * Scope: everything measurable inside a single Node process. The real
 * `GET /api/signals` path is dominated by external network I/O and a 5-minute
 * result cache; the Lead owns the route-level E2E benchmark (real `next start`
 * + preloaded fetch mock). This file isolates the CPU work the route does, so
 * optimization deltas are attributable and reproducible.
 *
 * Usage:
 *   pnpm bench                                   # full run, writes reports/perf/bench-latest.json
 *   pnpm bench -- --out reports/perf/baseline.json
 *   pnpm bench -- --quick                        # ~4x fewer iterations (smoke)
 *   pnpm bench -- --filter engine                # only matching group/name rows
 *   pnpm bench -- --json-only                    # machine output only
 */
import { generateSignalV2, generateSignalsV2 } from "@/lib/strategy/signal-engine-v2";
import { sma, ema, rsi, macd, bollingerBands, atr, stochRSI, last } from "@/lib/strategy/indicators";
import { adx, obv, roc, findSupportResistance, normalizeKlines } from "@/lib/strategy/signal-engine-v2/indicator-engine";
import {
  scoreTrend,
  scoreMomentum,
  scoreVolatility,
  scoreVolume,
  scoreStructure,
  buildDimensions,
  calculateConfluence,
  classifySignal,
  applyCoverageGuardrail,
  passesFilter,
} from "@/lib/strategy/signal-engine-v2/score-engine";
import { detectRegime } from "@/lib/strategy/signal-engine-v2/regime-engine";
import { calculateTPSL } from "@/lib/strategy/signal-engine-v2/execution-plan-builder";
import { classifyTradeSetup, calibrateSignalQuality } from "@/lib/strategy/signal-engine-v2/lesson-engine";
import { runBacktest } from "@/lib/strategy/backtest";
import { analyzeSMC } from "@/lib/strategy/smc-engine";
import { analyzeTradeFlow, analyzeDepth, analyzeFunding } from "@/lib/strategy/order-flow-engine";
import type { SoDEXKline } from "@/lib/sodex-types";
import type { TradingType } from "@/lib/types/trading-type";
import type { ConfluenceFactor } from "@/lib/strategy/signal-engine-v2/types";
import {
  bench,
  buildResults,
  calibrate,
  formatTable,
  round,
  writeResults,
  type BenchRow,
  type BenchResults,
} from "./harness";
import {
  BENCH_PAIRS,
  hashString,
  makeKlines,
  makeKlinesMap,
  makeOrderbook,
  makePerpsTicker,
  makeTrades,
  makeSnapshot,
  makeNews,
  type Regime,
} from "./fixtures";

// ── CLI ──────────────────────────────────────────────────────

const argv = process.argv.slice(2);

function argValue(flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

const QUICK = argv.includes("--quick");
const JSON_ONLY = argv.includes("--json-only");
const OUT_PATH = argValue("--out") ?? "reports/perf/bench-latest.json";
const FILTER = argValue("--filter");

const timeScale = QUICK ? 0.2 : 1;

interface AddOptions {
  /** Target measured time per row (before calibration). */
  targetMs?: number;
  maxIterations?: number;
}

interface BenchDef {
  group: string;
  name: string;
  fn: (iteration: number) => void;
  targetMs: number;
  maxIterations: number;
}

/** Default repeat count: the median of independent runs is used, which
 *  suppresses CPU-frequency/GC outliers far better than a single longer run. */
const RUNS = Math.max(1, Math.min(5, Number(argValue("--runs") ?? 2)));

const defs: BenchDef[] = [];

function add(
  group: string,
  name: string,
  fn: (iteration: number) => void,
  options: AddOptions = {},
): void {
  const qualified = `${group}/${name}`;
  if (FILTER && !qualified.includes(FILTER)) return;
  defs.push({
    group,
    name,
    fn,
    targetMs: (options.targetMs ?? 150) * timeScale,
    maxIterations: Math.max(10, Math.floor((options.maxIterations ?? 3000) * timeScale)),
  });
}

// ── Fixtures (deterministic) ─────────────────────────────────

interface Series {
  klines: SoDEXKline[];
  closes: number[];
  highs: number[];
  lows: number[];
  volumes: number[];
}

function toSeries(klines: SoDEXKline[]): Series {
  const n = klines.length;
  const closes = new Array<number>(n);
  const highs = new Array<number>(n);
  const lows = new Array<number>(n);
  const volumes = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const k = klines[i];
    closes[i] = parseFloat(k.c);
    highs[i] = parseFloat(k.h);
    lows[i] = parseFloat(k.l);
    volumes[i] = parseFloat(k.v);
  }
  return { klines, closes, highs, lows, volumes };
}

function makeSeries(bars: number, regime: Regime, seed: number): Series {
  return toSeries(makeKlines({ bars, regime, seed }));
}

const fixtures = {
  mixed250: makeSeries(250, "mixed", hashString("BTC:mixed:250")),
  mixed1000: makeSeries(1000, "mixed", hashString("BTC:mixed:1000")),
  trending250: makeSeries(250, "trending_up", hashString("BTC:trending_up:250")),
  ranging250: makeSeries(250, "ranging", hashString("BTC:ranging:250")),
  volatile250: makeSeries(250, "volatile", hashString("BTC:volatile:250")),
};

// Route-shaped kline maps: primary TF 250 bars, confluence TFs 120 and 60.
const klinesMaps = {
  primary: makeKlinesMap(BENCH_PAIRS, 250, "mixed"),
  confluenceA: makeKlinesMap(BENCH_PAIRS, 120, "mixed"),
  confluenceB: makeKlinesMap(BENCH_PAIRS, 60, "mixed"),
};

const microFixtures = {
  trades: makeTrades(hashString("BTC:trades"), 100),
  orderbook: makeOrderbook(hashString("BTC:book"), 20),
  perps: makePerpsTicker(),
  snapshot: makeSnapshot(),
  news: makeNews(10),
  hlFunding: 0.00012,
};

const TRADING_TYPES: TradingType[] = ["scalping", "intraday", "swing", "position"];

// Pre-built engine inputs. Reusing the same object across iterations is
// intentional for the "repeat" group: it mirrors the route calling the engine
// repeatedly with freshly-fetched-but-equal data, and quantifies recompute cost.
const engineInputs = {
  bare: {
    pair: "BTC/USDC",
    klines: fixtures.mixed250.klines,
  },
  byType: TRADING_TYPES.map((tradingType) => ({
    name: `generateSignalV2_${tradingType}`,
    input: { pair: "BTC/USDC", klines: fixtures.mixed250.klines, tradingType },
  })),
  withMicro: {
    pair: "BTC/USDC",
    klines: fixtures.mixed250.klines,
    orderbook: microFixtures.orderbook,
    recentTrades: microFixtures.trades,
    perpsTicker: microFixtures.perps,
    hlFundingRate: microFixtures.hlFunding,
  },
  withSnapshotNews: {
    pair: "BTC/USDC",
    klines: fixtures.mixed250.klines,
    snapshot: microFixtures.snapshot,
    news: microFixtures.news,
  },
  trend120: {
    pair: "ETH/USDC",
    klines: makeKlines({ bars: 120, regime: "trending_up", seed: hashString("ETH:trending_up:120") }),
    tradingType: "intraday" as TradingType,
  },
  range60: {
    pair: "SOL/USDC",
    klines: makeKlines({ bars: 60, regime: "ranging", seed: hashString("SOL:ranging:60") }),
    tradingType: "scalping" as TradingType,
  },
};

const batchInput = {
  pairs: BENCH_PAIRS.map((base) => `${base}/USDC`),
  klinesMap: klinesMaps.primary,
  tradingType: "intraday" as TradingType,
};
const batchInputA = { ...batchInput, klinesMap: klinesMaps.confluenceA };
const batchInputB = { ...batchInput, klinesMap: klinesMaps.confluenceB };

// Component fixtures reused across score/indicator benchmarks.
const { closes, highs, lows, volumes } = fixtures.mixed250;
const adxResult = adx(highs, lows, closes, 14);
const bb = bollingerBands(closes, 20, 2);
const atrArr = atr(highs, lows, closes, 14);
const sampleFactors: ConfluenceFactor[] = TRADING_TYPES.map((type, index) => ({
  name: (["TREND", "MOMENTUM", "VOLATILITY", "VOLUME", "STRUCTURE"] as const)[index],
  score: 50 + index * 5,
  weight: 0.2,
  detail: `fixture ${type}`,
  bullish: index % 2 === 0,
}));
const sampleConfluence = calculateConfluence(
  [...sampleFactors, { name: "RSI", score: 55, weight: 0.1, detail: "fixture", bullish: true }],
);

// ── 1. Indicators ───────────────────────────────────────────

add("indicators", "sma_250_p20", () => { sma(closes, 20); }, { targetMs: 60, maxIterations: 5000 });
add("indicators", "ema_250_p20", () => { ema(closes, 20); }, { targetMs: 60, maxIterations: 5000 });
add("indicators", "rsi_250_p14", () => { rsi(closes, 14); }, { targetMs: 80, maxIterations: 5000 });
add("indicators", "macd_250_12_26_9", () => { macd(closes, 12, 26, 9); }, { targetMs: 100, maxIterations: 3000 });
add("indicators", "bollingerBands_250_p20", () => { bollingerBands(closes, 20, 2); }, { targetMs: 100, maxIterations: 3000 });
add("indicators", "atr_250_p14", () => { atr(highs, lows, closes, 14); }, { targetMs: 80, maxIterations: 4000 });
add("indicators", "adx_250_p14", () => { adx(highs, lows, closes, 14); }, { targetMs: 100, maxIterations: 3000 });
add("indicators", "obv_250", () => { obv(closes, volumes); }, { targetMs: 60, maxIterations: 5000 });
add("indicators", "roc_250_p12", () => { roc(closes, 12); }, { targetMs: 50, maxIterations: 8000 });
add("indicators", "stochRSI_250", () => { stochRSI(closes, 14, 14, 3, 3); }, { targetMs: 100, maxIterations: 3000 });
add("indicators", "findSupportResistance_250", () => { findSupportResistance(highs, lows, closes, 5); }, { targetMs: 80, maxIterations: 4000 });
add("indicators", "last_250", () => { last(closes); }, { targetMs: 40, maxIterations: 20000 });
add("indicators", "sma_1000_p20", () => { sma(fixtures.mixed1000.closes, 20); }, { targetMs: 100, maxIterations: 3000 });
add("indicators", "rsi_1000_p14", () => { rsi(fixtures.mixed1000.closes, 14); }, { targetMs: 150, maxIterations: 3000 });
add("indicators", "adx_1000_p14", () => { adx(fixtures.mixed1000.highs, fixtures.mixed1000.lows, fixtures.mixed1000.closes, 14); }, { targetMs: 150, maxIterations: 2000 });

// ── 2. Engine (generateSignalV2) ────────────────────────────

add("engine", "bare_mixed_250", () => { generateSignalV2(engineInputs.bare); }, { targetMs: 350, maxIterations: 2000 });
for (const { name, input } of engineInputs.byType) {
  add("engine", name, () => { generateSignalV2(input); }, { targetMs: 350, maxIterations: 2000 });
}
add("engine", "with_microstructure", () => { generateSignalV2(engineInputs.withMicro); }, { targetMs: 350, maxIterations: 2000 });
add("engine", "with_snapshot_news", () => { generateSignalV2(engineInputs.withSnapshotNews); }, { targetMs: 350, maxIterations: 2000 });
add("engine", "trend_120_bars", () => { generateSignalV2(engineInputs.trend120); }, { targetMs: 250, maxIterations: 2000 });
add("engine", "ranging_60_bars", () => { generateSignalV2(engineInputs.range60); }, { targetMs: 250, maxIterations: 2000 });
add("engine", "bare_mixed_1000", () => {
  generateSignalV2({ pair: "BTC/USDC", klines: fixtures.mixed1000.klines });
}, { targetMs: 500, maxIterations: 1000 });

// ── 3. Batch (route cold CPU shape) ─────────────────────────

add("batch", "single_pass_8pairs_250", () => { generateSignalsV2(batchInput); }, { targetMs: 500, maxIterations: 400 });
add("batch", "route_cold_3passes", () => {
  generateSignalsV2(batchInput);
  generateSignalsV2(batchInputA);
  generateSignalsV2(batchInputB);
}, { targetMs: 900, maxIterations: 300 });

// ── 4. Backtest ─────────────────────────────────────────────

const backtestKlines = fixtures.mixed1000.klines;
add("backtest", "runBacktest_1000bars_lb60", () => {
  runBacktest(backtestKlines, "BTC/USDC", { lookback: 60, step: 4, resolution: 12, tradingType: "intraday" });
}, { targetMs: 1200, maxIterations: 60 });

// ── 5. Microstructure sub-engines ───────────────────────────

add("micro", "analyzeSMC_250", () => { analyzeSMC(fixtures.mixed250.klines); }, { targetMs: 150, maxIterations: 2000 });
add("micro", "analyzeSMC_1000", () => { analyzeSMC(fixtures.mixed1000.klines); }, { targetMs: 250, maxIterations: 800 });
add("micro", "analyzeTradeFlow_100", () => { analyzeTradeFlow(microFixtures.trades); }, { targetMs: 60, maxIterations: 5000 });
add("micro", "analyzeDepth_20", () => { analyzeDepth(microFixtures.orderbook, 20); }, { targetMs: 60, maxIterations: 5000 });
add("micro", "analyzeFunding", () => { analyzeFunding(microFixtures.perps, microFixtures.hlFunding); }, { targetMs: 40, maxIterations: 20000 });

// ── 6. Components (attribution of engine cost) ──────────────

add("components", "normalizeKlines_250", () => { normalizeKlines(fixtures.mixed250.klines); }, { targetMs: 80, maxIterations: 3000 });
add("components", "scoreTrend", () => { scoreTrend(closes, adxResult); }, { targetMs: 200, maxIterations: 2000 });
add("components", "scoreMomentum", () => { scoreMomentum(closes); }, { targetMs: 200, maxIterations: 2000 });
add("components", "scoreVolatility", () => { scoreVolatility(closes, highs, lows); }, { targetMs: 200, maxIterations: 2000 });
add("components", "scoreVolume", () => { scoreVolume(closes, volumes); }, { targetMs: 80, maxIterations: 4000 });
add("components", "scoreStructure", () => { scoreStructure(closes, highs, lows); }, { targetMs: 80, maxIterations: 4000 });
add("components", "buildDimensions", () => {
  buildDimensions(closes, undefined, [], undefined, undefined, undefined, undefined, 60);
}, { targetMs: 150, maxIterations: 3000 });
add("components", "detectRegime", () => {
  detectRegime(closes, highs, lows, last(adxResult.adx), last(bb.width), last(atrArr), last(atrArr), last(ema(closes, 20)), last(ema(closes, 50)), last(ema(closes, 200)));
}, { targetMs: 150, maxIterations: 3000 });
add("components", "calculateConfluence", () => { calculateConfluence(sampleConfluence.factors); }, { targetMs: 60, maxIterations: 8000 });
add("components", "classifySignal_guardrail_filter", () => {
  const action = applyCoverageGuardrail(sampleConfluence, classifySignal(sampleConfluence));
  passesFilter(sampleConfluence, action);
}, { targetMs: 60, maxIterations: 8000 });
add("components", "classifyTradeSetup", () => {
  classifyTradeSetup({ action: "LONG", regime: "TRENDING_UP", factors: sampleConfluence.factors });
}, { targetMs: 80, maxIterations: 5000 });
add("components", "calibrateSignalQuality", () => {
  const setup = classifyTradeSetup({ action: "LONG", regime: "TRENDING_UP", factors: sampleConfluence.factors });
  calibrateSignalQuality({ action: "LONG", rawConfidence: 70, setup, regime: "TRENDING_UP", tradingType: "intraday" });
}, { targetMs: 100, maxIterations: 4000 });
add("components", "calculateTPSL", () => {
  calculateTPSL(60_000, 900, "LONG", "TRENDING_UP", "intraday");
}, { targetMs: 60, maxIterations: 10000 });

// ── 7. Repeated identical calls (memoization headroom) ─────

add("repeat", "engine_same_input_100x", () => {
  for (let i = 0; i < 100; i++) generateSignalV2(engineInputs.bare);
}, { targetMs: 300, maxIterations: 200 });
add("repeat", "batch_same_maps_3passes", () => {
  generateSignalsV2(batchInput);
  generateSignalsV2(batchInput);
  generateSignalsV2(batchInput);
}, { targetMs: 400, maxIterations: 200 });
add("repeat", "smc_same_klines_50x", () => {
  for (let i = 0; i < 50; i++) analyzeSMC(fixtures.mixed250.klines);
}, { targetMs: 200, maxIterations: 400 });

// ── Execute, aggregate, emit ────────────────────────────────

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

const iterationsByDef = defs.map((def) => calibrate(() => def.fn(0), def.targetMs, def.maxIterations));
const runsByDef: BenchRow[][] = defs.map(() => []);
const startedAt = process.hrtime.bigint();

for (let run = 0; run < RUNS; run++) {
  for (let i = 0; i < defs.length; i++) {
    const def = defs[i];
    runsByDef[i].push(bench(def.group, def.name, def.fn, { iterations: iterationsByDef[i] }));
  }
}

const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;

const rows: BenchRow[] = defs.map((def, i) => {
  const runs = runsByDef[i];
  const msPerOp = median(runs.map((r) => r.msPerOp));
  return {
    group: def.group,
    name: def.name,
    iterations: iterationsByDef[i],
    warmup: runs[0].warmup,
    samples: iterationsByDef[i] * RUNS,
    msPerOp: round(msPerOp, 6),
    cpuMsPerOp: round(median(runs.map((r) => r.cpuMsPerOp)), 6),
    opsPerSec: Math.round((1_000 / msPerOp) * 10) / 10,
    p50Ms: round(median(runs.map((r) => r.p50Ms)), 6),
    p95Ms: round(median(runs.map((r) => r.p95Ms)), 6),
    p99Ms: round(median(runs.map((r) => r.p99Ms)), 6),
    minMs: round(Math.min(...runs.map((r) => r.minMs)), 6),
    maxMs: round(Math.max(...runs.map((r) => r.maxMs)), 6),
    totalMs: Math.round(runs.reduce((sum, r) => sum + r.totalMs, 0) * 100) / 100,
  };
});

const results: BenchResults = buildResults(rows, {
  fixtureMethod:
    "benchmarks/fixtures.ts — deterministic mulberry32 PRNG; regimes trending_up/trending_down/ranging/volatile/mixed; primary TF 250 bars (1h), 1000-bar scaling fixtures; route-shaped 8-pair kline maps (250/120/60 bars).",
  scenarioDefinitions: {
    "engine/*": "one generateSignalV2 call on the named fixture (cold CPU only; no network)",
    "batch/*": "generateSignalsV2 over 8 pairs; route_cold_3passes mirrors /api/signals: primary TF (250 bars) + 2 confluence TFs (120/60 bars)",
    "backtest/*": "runBacktest over 1000 bars, lookback=60, step=4, resolution=12, tradingType=intraday",
    "repeat/*": "looped identical calls on the same input objects => pure recompute cost a memo/cache could remove",
    "components/*": "individual engine sub-functions, used to attribute generateSignalV2 cost",
  },
  routeLevelNote:
    "The real /api/signals latency is network-bound (SoDEX/SoSoValue/Hyperliquid) and behind a 5-minute in-memory+file cache. Route-level E2E measurement is owned by the Lead (separate harness). This file measures CPU only.",
  iterationsPolicy:
    "Per-row iterations calibrated to a target measured time (~150ms normal, 20% in --quick); each row is the median of --runs independent full-suite runs (default 2).",
  runs: RUNS,
  wallTimeSeconds: Math.round(elapsedSeconds * 100) / 100,
});

writeResults(OUT_PATH, results);

if (JSON_ONLY) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log("");
  console.log(`SignalFlow engine benchmarks — ${results.environment.node} / ${results.environment.cpu} (${results.environment.cpuCount} logical)`);
  console.log(`git ${results.environment.gitCommit} on ${results.environment.gitBranch} | pnpm ${results.environment.pnpm}`);
  console.log(`rows: ${results.rows.length} | runs: ${RUNS} | wall: ${elapsedSeconds.toFixed(1)}s | written: ${OUT_PATH}`);
  console.log("");
  console.log(formatTable(results));
  console.log("");
  for (const [group, info] of Object.entries(results.groups)) {
    console.log(`  ${group}: ${info.rows} rows, ${info.totalMs} ms measured (all runs)`);
  }
}
