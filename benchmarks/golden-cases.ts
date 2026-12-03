/**
 * Golden-master case definitions for the signal-generation CPU parity harness.
 *
 * `benchmarks/write-golden.ts` captures the CURRENT engine outputs with these
 * cases into `tests/perf/golden/*.json`; `tests/perf/engine-parity.test.ts`
 * recomputes them and requires byte-identical canonical JSON (tolerance 0).
 *
 * Canonicalization rules:
 * - numbers keep full IEEE-754 identity via JSON shortest round-trip; NaN,
 *   +Infinity, -Infinity and -0 are encoded as sentinel strings so they survive
 *   JSON and compare exactly;
 * - object keys are sorted;
 * - `SignalV2.id` embeds `Date.now()`; only that trailing timestamp is
 *   normalized (everything else, including timeAgo, must stay identical).
 */
import { createHash } from "node:crypto";
import {
  ema,
  sma,
  rsi,
  macd,
  bollingerBands,
  atr,
  stochRSI,
  last,
} from "@/lib/strategy/indicators";
import {
  adx,
  obv,
  roc,
  findSupportResistance,
  normalizeKlines,
} from "@/lib/strategy/signal-engine-v2/indicator-engine";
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
import { generateSignalV2, generateSignalsV2 } from "@/lib/strategy/signal-engine-v2";
import { runBacktest } from "@/lib/strategy/backtest";
import { analyzeSMC } from "@/lib/strategy/smc-engine";
import { analyzeTradeFlow, analyzeDepth, analyzeFunding } from "@/lib/strategy/order-flow-engine";
import type { SoDEXKline } from "@/lib/sodex-types";
import type { TradingType } from "@/lib/types/trading-type";
import type { TradingTypeProfiles } from "@/lib/strategy/thinking-framework";
import type { ConfluenceFactor } from "@/lib/strategy/signal-engine-v2/types";
import {
  BENCH_PAIRS,
  hashString,
  makeKlines,
  makeKlinesMap,
  makeNews,
  makeOrderbook,
  makePerpsTicker,
  makeSnapshot,
  makeTrades,
} from "./fixtures";

// ── Canonicalization ────────────────────────────────────────

export type Canonical = null | boolean | string | number | Canonical[] | { [key: string]: Canonical };

/** Encoding for special numeric values, so JSON round-trips keep them exact. */
const SPECIAL = {
  nan: "$NaN",
  inf: "$Infinity",
  negInf: "$-Infinity",
  negZero: "$-0",
} as const;

export function canonicalize(value: unknown): Canonical {
  if (value === undefined) return "$undefined";
  if (value === null) return null;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return SPECIAL.nan;
    if (value === Infinity) return SPECIAL.inf;
    if (value === -Infinity) return SPECIAL.negInf;
    if (Object.is(value, -0)) return SPECIAL.negZero;
    return value;
  }
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, Canonical> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = canonicalize(source[key]);
    }
    return out;
  }
  // Defensive: functions/symbols/bigints are outside the engine's data surface.
  return String(value);
}

/** Canonical JSON with 2-space indent; suitable for committing as golden data. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value), null, 2);
}

/** Stable SHA-256 over the canonical JSON form of a value. */
export function canonicalHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * Normalize the non-deterministic parts of SignalV2 ids:
 * `v2-<base>-<epochMs>-<monotonicSeq>` -> `v2-<base>-<timestamp>-<seq>`.
 * Both numbers are runtime state (wall clock + a module-level counter), so they
 * cannot be part of a golden snapshot; the base and format are still asserted.
 */
function normalizeSignalId(id: unknown): unknown {
  if (typeof id !== "string") return id;
  const match = /^v2-([a-z0-9]+)-(\d+)-(\d+)$/.exec(id);
  if (!match) return id;
  return `v2-${match[1]}-<timestamp>-<seq>`;
}

function normalizeSignal<T>(signal: T): T {
  if (!signal || typeof signal !== "object") return signal;
  return { ...(signal as Record<string, unknown>), id: normalizeSignalId((signal as { id?: unknown }).id) } as T;
}

// ── Fixtures used by golden cases ───────────────────────────

function seriesOf(klines: SoDEXKline[]) {
  const closes = klines.map((k) => parseFloat(k.c));
  const highs = klines.map((k) => parseFloat(k.h));
  const lows = klines.map((k) => parseFloat(k.l));
  const volumes = klines.map((k) => parseFloat(k.v));
  return { klines, closes, highs, lows, volumes };
}

export const GOLDEN_FIXTURES = {
  mixed250: makeKlines({ bars: 250, regime: "mixed", seed: hashString("BTC:mixed:250") }),
  trending250: makeKlines({ bars: 250, regime: "trending_up", seed: hashString("BTC:trending_up:250") }),
  ranging250: makeKlines({ bars: 250, regime: "ranging", seed: hashString("BTC:ranging:250") }),
  volatile250: makeKlines({ bars: 250, regime: "volatile", seed: hashString("BTC:volatile:250") }),
  mixed1000: makeKlines({ bars: 1000, regime: "mixed", seed: hashString("BTC:mixed:1000") }),
  minimal60: makeKlines({ bars: 60, regime: "mixed", seed: hashString("BTC:mixed:60") }),
  lowPrice60: makeKlines({ bars: 60, regime: "ranging", seed: hashString("BTC:lowprice:60"), startPrice: 100, stepSeconds: 60 }),
  monotone60: Array.from({ length: 60 }, (_, i) => {
    const price = 100 + i;
    return {
      t: 1_735_689_600 + i * 60,
      o: price.toFixed(2),
      h: (price + 0.5).toFixed(2),
      l: (price - 0.5).toFixed(2),
      c: price.toFixed(2),
      v: String(100 + i * 3),
      q: String((100 + i * 3) * price),
    } satisfies SoDEXKline;
  }),
  tiny5: makeKlines({ bars: 5, regime: "mixed", seed: 7 }),
  empty: [] as SoDEXKline[],
};

export type FixtureName = keyof typeof GOLDEN_FIXTURES;

const CUSTOM_PROFILES: TradingTypeProfiles = {
  intraday: { weights: { trend: 22, momentum: 33, volatility: 18, volume: 12, structure: 15 } },
  swing: { weights: { trend: 40, momentum: 18, volatility: 8, volume: 10, structure: 24 } },
};

// Pre-built micro inputs (deterministic; same seeds as benchmarks/run.ts).
const MICRO = {
  trades: makeTrades(hashString("BTC:trades"), 100),
  orderbook: makeOrderbook(hashString("BTC:book"), 20),
  perps: makePerpsTicker(),
  news: makeNews(10),
  snapshot: makeSnapshot(),
  hlFunding: 0.00012,
};

// ── Case builders ──────────────────────────────────────────
// Each builder returns a plain object: case name -> raw value. Callers
// canonicalize; the parity test recomputes the same map and compares.

const TRADING_TYPES: TradingType[] = ["scalping", "intraday", "swing", "position"];

/**
 * Indicator arrays for long fixtures are stored as {length, hash, tail} to keep
 * the committed golden data small; the hash is exact (canonical JSON SHA-256),
 * so parity is still tolerance 0. Short/edge fixtures keep full arrays for
 * human-readable diagnostics.
 */
function indicatorValue(value: unknown, barCount: number): unknown {
  if (barCount <= 120) return value;
  const compact = (node: Canonical): unknown => {
    if (Array.isArray(node)) {
      return { length: node.length, hash: canonicalHash(node), tail: node.slice(-10) };
    }
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(node as Record<string, Canonical>)) {
        out[key] = compact((node as Record<string, Canonical>)[key]);
      }
      return out;
    }
    return node;
  };
  return compact(canonicalize(value));
}

export function indicatorCases(): Record<string, unknown> {
  const cases: Record<string, unknown> = {};
  for (const [fixtureName, klines] of Object.entries(GOLDEN_FIXTURES)) {
    const { closes, highs, lows, volumes } = seriesOf(klines);
    const bars = klines.length;
    const add = (name: string, value: unknown) => {
      cases[`${fixtureName}/${name}`] = indicatorValue(value, bars);
    };
    add("sma5", sma(closes, 5));
    add("sma20", sma(closes, 20));
    add("ema9", ema(closes, 9));
    add("ema21", ema(closes, 21));
    add("rsi14", rsi(closes, 14));
    add("rsi2", rsi(closes, 2));
    add("macd", macd(closes, 12, 26, 9));
    add("bollingerBands", bollingerBands(closes, 20, 2));
    add("atr14", atr(highs, lows, closes, 14));
    // ATR(1) is the raw true range (semantic fix 2026-12-03): guard it too.
    add("atr1", atr(highs, lows, closes, 1));
    add("adx14", adx(highs, lows, closes, 14));
    add("obv", obv(closes, volumes));
    add("roc12", roc(closes, 12));
    add("stochRSI", stochRSI(closes, 14, 14, 3, 3));
    add("findSupportResistance", findSupportResistance(highs, lows, closes, 5));
    add("last", last(closes));
    add("normalizeKlines", normalizeKlines(klines));
  }
  return cases;
}

export function engineCases(): Record<string, unknown> {
  const cases: Record<string, unknown> = {};
  const fixtures: Array<[string, SoDEXKline[]]> = [
    ["mixed250", GOLDEN_FIXTURES.mixed250],
    ["trending250", GOLDEN_FIXTURES.trending250],
    ["ranging250", GOLDEN_FIXTURES.ranging250],
    ["volatile250", GOLDEN_FIXTURES.volatile250],
    ["mixed1000", GOLDEN_FIXTURES.mixed1000],
    ["minimal60", GOLDEN_FIXTURES.minimal60],
    ["lowPrice60", GOLDEN_FIXTURES.lowPrice60],
    ["monotone60", GOLDEN_FIXTURES.monotone60],
  ];
  for (const [fixtureName, klines] of fixtures) {
    for (const tradingType of TRADING_TYPES) {
      cases[`${fixtureName}/${tradingType}`] = normalizeSignal(
        generateSignalV2({ pair: "BTC/USDC", klines, tradingType }),
      );
    }
  }
  const base = GOLDEN_FIXTURES.mixed250;
  cases["mixed250/bare_default_type"] = normalizeSignal(generateSignalV2({ pair: "BTC/USDC", klines: base }));
  cases["mixed250/with_microstructure"] = normalizeSignal(
    generateSignalV2({
      pair: "BTC/USDC",
      klines: base,
      orderbook: MICRO.orderbook,
      recentTrades: MICRO.trades,
      perpsTicker: MICRO.perps,
      hlFundingRate: MICRO.hlFunding,
    }),
  );
  cases["mixed250/with_snapshot_news"] = normalizeSignal(
    generateSignalV2({ pair: "BTC/USDC", klines: base, snapshot: MICRO.snapshot, news: MICRO.news }),
  );
  cases["mixed250/custom_type_profiles"] = normalizeSignal(
    generateSignalV2({
      pair: "BTC/USDC",
      klines: base,
      tradingType: "intraday",
      typeProfiles: CUSTOM_PROFILES,
      orderbook: MICRO.orderbook,
      recentTrades: MICRO.trades,
      perpsTicker: MICRO.perps,
      hlFundingRate: MICRO.hlFunding,
    }),
  );
  cases["too_few_bars_returns_null"] = generateSignalV2({ pair: "BTC/USDC", klines: GOLDEN_FIXTURES.minimal60.slice(0, 59) });
  return cases;
}

export function batchCases(): Record<string, unknown> {
  const pairs = BENCH_PAIRS.map((base) => `${base}/USDC`);
  const klinesMap = makeKlinesMap(BENCH_PAIRS, 250, "mixed");
  const perpsMap = new Map(BENCH_PAIRS.map((base) => [base, makePerpsTicker()]));
  const fundingMap = new Map(BENCH_PAIRS.map((base) => [base, 0.00012]));
  const tradesMap = new Map(BENCH_PAIRS.map((base) => [base, MICRO.trades]));
  const orderbooks = new Map(BENCH_PAIRS.map((base) => [base, MICRO.orderbook]));
  const snapshots = new Map([["BTC", MICRO.snapshot]]);

  return {
    "batch/8pairs_mixed250_intraday": generateSignalsV2({
      pairs,
      klinesMap,
      news: MICRO.news,
      snapshots,
      tradingType: "intraday",
      typeProfiles: CUSTOM_PROFILES,
      orderbooks,
      recentTrades: tradesMap,
      perpsTickers: perpsMap,
      hlFundingRates: fundingMap,
    }).map((signal) => normalizeSignal(signal)),
    "batch/8pairs_mixed250_bare": generateSignalsV2({ pairs, klinesMap }).map((signal) => normalizeSignal(signal)),
  };
}

export interface BacktestGolden {
  lookback: number;
  step: number;
  resolution: number;
  tradingType: string;
  hash: string;
  totalBars: number;
  totalCandidates: number;
  totalSignals: number;
  summary: Record<string, unknown>;
  equityCurveHash: string;
  equityPoints: number;
  firstSignals: unknown[];
  lastSignals: unknown[];
}

export function backtestCases(): Record<string, unknown> {
  const klines = GOLDEN_FIXTURES.mixed1000;
  const options = { lookback: 60, step: 4, resolution: 12, tradingType: "intraday" as TradingType };
  const result = runBacktest(klines, "BTC/USDC", options);
  const { signals, equityCurve, ...summary } = result;
  const golden: BacktestGolden = {
    lookback: 60,
    step: 4,
    resolution: 12,
    tradingType: "intraday",
    hash: canonicalHash({ signals, equityCurve }),
    totalBars: result.totalBars,
    totalCandidates: result.totalCandidates,
    totalSignals: result.totalSignals,
    summary,
    equityCurveHash: canonicalHash(equityCurve),
    equityPoints: equityCurve.length,
    firstSignals: signals.slice(0, 3),
    lastSignals: signals.slice(-3),
  };
  return { "backtest/mixed1000_lb60_step4_res12": golden };
}

export function microCases(): Record<string, unknown> {
  const { closes, highs, lows, volumes } = seriesOf(GOLDEN_FIXTURES.mixed250);
  const adxResult = adx(highs, lows, closes, 14);
  const bb = bollingerBands(closes, 20, 2);
  const atrArr = atr(highs, lows, closes, 14);
  const factors: ConfluenceFactor[] = [
    { name: "TREND", score: 64, weight: 0.3, detail: "fixture trend", bullish: true },
    { name: "MOMENTUM", score: 58, weight: 0.25, detail: "fixture momentum", bullish: true },
    { name: "VOLATILITY", score: 44, weight: 0.15, detail: "fixture volatility", bullish: false },
    { name: "VOLUME", score: 55, weight: 0.15, detail: "fixture volume", bullish: true },
    { name: "STRUCTURE", score: 72, weight: 0.15, detail: "fixture structure", bullish: true },
  ];
  const confluence = calculateConfluence(factors);
  const action = applyCoverageGuardrail(confluence, classifySignal(confluence));
  const setup = classifyTradeSetup({ action, regime: "TRENDING_UP", factors });

  return {
    "micro/analyzeSMC_mixed250": analyzeSMC(GOLDEN_FIXTURES.mixed250),
    "micro/analyzeSMC_mixed1000": analyzeSMC(GOLDEN_FIXTURES.mixed1000),
    "micro/analyzeSMC_lowPrice60": analyzeSMC(GOLDEN_FIXTURES.lowPrice60),
    "micro/analyzeTradeFlow": analyzeTradeFlow(MICRO.trades),
    "micro/analyzeDepth": analyzeDepth(MICRO.orderbook, 20),
    "micro/analyzeDepth_empty": analyzeDepth(null, 20),
    "micro/analyzeFunding": analyzeFunding(MICRO.perps, MICRO.hlFunding),
    "micro/analyzeFunding_none": analyzeFunding(null),
    "components/scoreTrend": scoreTrend(closes, adxResult),
    "components/scoreMomentum": scoreMomentum(closes),
    "components/scoreVolatility": scoreVolatility(closes, highs, lows),
    "components/scoreVolume": scoreVolume(closes, volumes),
    "components/scoreStructure": scoreStructure(closes, highs, lows),
    "components/buildDimensions": buildDimensions(
      closes,
      MICRO.snapshot,
      MICRO.news,
      undefined,
      undefined,
      undefined,
      undefined,
      60,
    ),
    "components/detectRegime": detectRegime(
      closes,
      highs,
      lows,
      last(adxResult.adx),
      last(bb.width),
      last(atrArr),
      last(atrArr),
      last(ema(closes, 20)),
      last(ema(closes, 50)),
      last(ema(closes, 200)),
    ),
    "components/calculateConfluence": confluence,
    "components/classifySignal": classifySignal(confluence),
    "components/applyCoverageGuardrail": action,
    "components/passesFilter": passesFilter(confluence, action),
    "components/classifyTradeSetup": setup,
    "components/calibrateSignalQuality": calibrateSignalQuality({
      action,
      rawConfidence: 70,
      setup,
      regime: "TRENDING_UP",
      tradingType: "intraday",
    }),
    "components/calculateTPSL": calculateTPSL(60_000, 900, "LONG", "TRENDING_UP", "intraday"),
  };
}

/** All golden groups; `benchmarks/write-golden.ts` writes one file per group. */
export function goldenGroups(): Record<string, Record<string, unknown>> {
  return {
    indicators: indicatorCases(),
    engine: engineCases(),
    batch: batchCases(),
    backtest: backtestCases(),
    micro: microCases(),
  };
}

export { normalizeSignal };
