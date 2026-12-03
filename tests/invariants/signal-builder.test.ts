/**
 * End-to-end invariants of generateSignalV2 (signal-engine-v2/signal-builder.ts).
 * Includes the shrunk refutations for confluence scale, factor weights,
 * signal-id determinism and factor bullish-flag contract.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSignalV2, generateSignalsV2 } from "@/lib/strategy/signal-engine-v2";
import {
  calculateConfluence,
  classifySignal,
  passesFilter,
} from "@/lib/strategy/signal-engine-v2/score-engine";
import { detectRegime } from "@/lib/strategy/signal-engine-v2/regime-engine";
import { TRADING_TYPES } from "@/lib/types/trading-type";
import type { ConfluenceResult, MarketRegime, SignalActionV2 } from "@/lib/strategy/signal-engine-v2/types";
import { constantKlines, highConfluenceMarket, synthKlines } from "./helpers";

const ACTIONS: SignalActionV2[] = [
  "STRONG_LONG",
  "LONG",
  "WEAK_LONG",
  "HOLD",
  "WEAK_SHORT",
  "SHORT",
  "STRONG_SHORT",
];
const REGIMES: MarketRegime[] = ["TRENDING_UP", "TRENDING_DOWN", "RANGING", "VOLATILE", "BREAKOUT"];

function signalFor(seed: number, tradingType?: keyof typeof TRADING_TYPES) {
  return generateSignalV2({
    pair: "BTC/USDC",
    klines: synthKlines(120, seed),
    tradingType,
  });
}

function confluenceOf(signal: NonNullable<ReturnType<typeof signalFor>>): ConfluenceResult {
  return {
    score: signal.confluence,
    factors: signal.factors,
    bullishCount: signal.factors.filter((f) => f.score > 60).length,
    bearishCount: signal.factors.filter((f) => f.score < 40).length,
  };
}

describe("generateSignalV2 — core shape invariants", () => {
  it("I-BUILD-MINBARS: fewer than 60 bars returns null; 60+ bars returns a signal", () => {
    expect(generateSignalV2({ pair: "BTC/USDC", klines: synthKlines(59, 1) })).toBeNull();
    expect(generateSignalV2({ pair: "BTC/USDC", klines: synthKlines(60, 1) })).not.toBeNull();
  });

  it("I-BUILD-DOMAIN: enum/range invariants hold for every generated signal", () => {
    for (let seed = 0; seed < 80; seed++) {
      const type = (["scalping", "intraday", "swing", "position"] as const)[seed % 4];
      const signal = generateSignalV2({ pair: "BTC/USDC", klines: synthKlines(90 + (seed % 60), seed), tradingType: type });
      if (!signal) continue;
      expect(ACTIONS).toContain(signal.action);
      expect(REGIMES).toContain(signal.regime);
      expect(signal.tradingType).toBe(type);
      expect(Number.isInteger(signal.confidence)).toBe(true);
      expect(signal.confidence).toBeGreaterThanOrEqual(0);
      expect(signal.confidence).toBeLessThanOrEqual(98);
      expect(Number.isInteger(signal.confluence)).toBe(true);
      expect(Number.isFinite(signal.price)).toBe(true);
      expect(signal.price).toBe(Number(synthKlines(90 + (seed % 60), seed).at(-1)!.c));
      expect(signal.execution.entry).toBe(signal.price);
      expect(Number.isFinite(signal.change24h)).toBe(true);
      // factors
      expect(signal.factors.length).toBeGreaterThanOrEqual(5);
      for (const f of signal.factors) {
        expect(Number.isInteger(f.score)).toBe(true);
        expect(f.score).toBeGreaterThanOrEqual(0);
        expect(f.score).toBeLessThanOrEqual(100);
        expect(f.weight).toBeGreaterThan(0);
        expect(f.weight).toBeLessThanOrEqual(1);
        expect(typeof f.detail).toBe("string");
        expect(f.detail.length).toBeGreaterThan(0);
      }
      // quality/confidence coupling
      expect(signal.quality.rawConfidence).toBeGreaterThanOrEqual(20);
      expect(signal.quality.rawConfidence).toBeLessThanOrEqual(98);
      expect(signal.quality.calibratedConfidence).toBeGreaterThanOrEqual(0);
      expect(signal.quality.calibratedConfidence).toBeLessThanOrEqual(98);
      expect(["actionable", "watch", "blocked"]).toContain(signal.quality.status);
      if (signal.action === "HOLD") {
        expect(signal.confidence).toBeLessThanOrEqual(55);
        expect(signal.quality.status).toBe("blocked");
        expect(signal.quality.blockedReasons.join(" ")).toContain("Base classifier returned HOLD.");
        expect(signal.confidence).toBe(Math.min(55, signal.quality.calibratedConfidence));
      } else {
        expect(signal.confidence).toBe(signal.quality.calibratedConfidence);
      }
      if (signal.action.startsWith("STRONG_")) expect(signal.quality.status).not.toBe("blocked");
      // dimensions are always normalised 0-100
      for (const v of Object.values(signal.dimensions)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
    }
  });

  it("I-BUILD-CONFLUENCE-IDENTITY: reported confluence equals round(sum(score*weight)) of the emitted factors", () => {
    for (let seed = 0; seed < 40; seed++) {
      const signal = signalFor(seed);
      if (!signal) continue;
      const expected = Math.round(signal.factors.reduce((s, f) => s + f.score * f.weight, 0));
      expect(signal.confluence).toBe(expected);
    }
  });

  it("I-BUILD-ACTION-FILTER: every emitted directional action passes passesFilter on its own confluence", () => {
    for (let seed = 0; seed < 60; seed++) {
      const signal = signalFor(seed);
      if (!signal || signal.action === "HOLD") continue;
      expect(passesFilter(confluenceOf(signal), signal.action), `seed=${seed} action=${signal.action}`).toBe(true);
    }
  });

  it("I-BUILD-TPSL: execution TP/SL respect direction ordering and entry equals signal price", () => {
    for (let seed = 0; seed < 40; seed++) {
      const signal = signalFor(seed);
      if (!signal) continue;
      const { entry, takeProfit, stopLoss } = signal.execution;
      if (signal.action.includes("LONG") || signal.action === "HOLD") {
        expect(stopLoss).toBeLessThan(entry);
        expect(takeProfit).toBeGreaterThan(entry);
      } else {
        expect(stopLoss).toBeGreaterThan(entry);
        expect(takeProfit).toBeLessThan(entry);
      }
      expect(["Market", "Limit"]).toContain(signal.execution.orderType);
      expect(signal.execution.positionSize.length).toBeGreaterThan(0);
      expect(signal.execution.riskReward).toMatch(/^(\d+\.\d{2}|—):1$/);
    }
  });

  it("I-BUILD-SOURCES: engine sources are always present and conditional sources follow the inputs", () => {
    const plain = generateSignalV2({ pair: "BTC/USDC", klines: synthKlines(120, 4) })!;
    expect(plain.sources).toContain("SoDEX Klines");
    expect(plain.sources).toContain("Multi-Factor Confluence Engine V2");
    expect(plain.sources).not.toContain("SoSoValue News");
    const withNews = generateSignalV2({
      pair: "BTC/USDC",
      klines: synthKlines(120, 4),
      news: [{ title: "ETF inflow surge", content: "bullish", source: "x", url: "", date: "", sentiment: 0 } as never],
    })!;
    expect(withNews.sources).toContain("SoSoValue News");
  });
});

describe("generateSignalV2 — refuted confluence/weight contracts", () => {
  it("I-BUILD-WEIGHT-SUM-REFUTED: emitted factor weights never sum to 1 (fraction contract violated)", () => {
    const plain = signalFor(11)!;
    const plainSum = plain.factors.reduce((s, f) => s + f.weight, 0);
    // 5 base = 1.00 always; optional RSI .10, STOCH_RSI .08, SNIPER_ENTRY .12,
    // SMC_STRUCTURE .12 and SMC sniper .08 are appended on top, never renormalised.
    expect(plainSum).toBeGreaterThan(1);
    expect(plainSum).toBeLessThanOrEqual(1.5);
    expect(plain.factors.map((f) => f.name)).toContain("RSI");
    expect(plain.factors.map((f) => f.name)).toContain("STOCH_RSI");

    const market = highConfluenceMarket(155);
    const rich = generateSignalV2({
      pair: "BTC/USDC",
      klines: market.klines,
      tradingType: "intraday",
      orderbook: market.orderbook as never,
      recentTrades: market.recentTrades as never,
      perpsTicker: market.perpsTicker as never,
    })!;
    const richSum = rich.factors.reduce((s, f) => s + f.weight, 0);
    expect(richSum).toBeCloseTo(1.75, 10); // + SNIPER .12 + ORDER_FLOW .13 + DEPTH .11 + FUNDING .09 + SMC .12
    expect(rich.factors.length).toBe(12);
  });

  it("I-BUILD-CONFLUENCE-RANGE-REFUTED: a real signal emits confluence 119, outside the documented 0-100", () => {
    const market = highConfluenceMarket(155);
    const rich = generateSignalV2({
      pair: "BTC/USDC",
      klines: market.klines,
      tradingType: "intraday",
      orderbook: market.orderbook as never,
      recentTrades: market.recentTrades as never,
      perpsTicker: market.perpsTicker as never,
    })!;
    expect(rich.confluence).toBe(119);
    expect(rich.confluence).toBeGreaterThan(100);
    expect(rich.action).toBe("WEAK_LONG");
    expect(rich.confidence).toBe(98); // raw distance scaling saturates at the 98 cap
  });

  it("I-BUILD-NEUTRAL-SCALE-REFUTED: all-neutral factors aggregate to 59, not 50 (base+RSI+Stoch set)", () => {
    const neutralFactors = [
      { score: 50, weight: 0.3 },
      { score: 50, weight: 0.25 },
      { score: 50, weight: 0.15 },
      { score: 50, weight: 0.15 },
      { score: 50, weight: 0.15 },
      { score: 50, weight: 0.1 },
      { score: 50, weight: 0.08 },
    ].map((f, i) => ({ ...f, name: (["TREND", "MOMENTUM", "VOLATILITY", "VOLUME", "STRUCTURE", "RSI", "STOCH_RSI"] as const)[i], detail: "", bullish: false }));
    expect(calculateConfluence(neutralFactors as never).score).toBe(59);
  });
});

describe("generateSignalV2 — factor-flag and id contracts", () => {
  it("I-BUILD-FACTOR-FLAG-REFUTED: RSI/STOCH_RSI factors set bullish inconsistently with score>50", () => {
    const signal = generateSignalV2({ pair: "BTC/USDC", klines: synthKlines(120, 1) })!;
    const mismatches = signal.factors.filter((f) => f.bullish !== (f.score > 50));
    expect(mismatches.length).toBeGreaterThan(0);
    for (const f of mismatches) expect(["RSI", "STOCH_RSI"]).toContain(f.name);
  });

  it("I-BUILD-ID-FORMAT: signal ids follow v2-<base>-<epoch-ms>", () => {
    const signal = signalFor(5)!;
    expect(signal.id).toMatch(/^v2-[a-z0-9]+-\d+-\d+$/);
  });

  // TRNG-ID-FIX (2026-12-03): ids now carry a module-level monotonic sequence
  // suffix (`v2-<base>-<Date.now()>-<sequence>`), so same-millisecond calls no
  // longer collide. Order within the process is still deterministic given the
  // call sequence; the timestamp part keeps ids sortable by generation time.
  it("I-BUILD-ID-UNIQUE: ids are unique even for same-pair signals generated in the same millisecond", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const ids = Array.from({ length: 50 }, () => signalFor(7)!.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) expect(id).toMatch(/^v2-btc-1700000000000-\d+$/);
      // monotonic suffix within the frozen millisecond
      const seqs = ids.map((id) => Number(id.split("-").at(-1)));
      for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
      // same pair, same frozen clock, different result ids
      expect(ids[0]).not.toBe(ids[1]);
    } finally {
      now.mockRestore();
    }
    // real-clock uniqueness across many generations
    const real = Array.from({ length: 100 }, () => signalFor(3)!.id);
    expect(new Set(real).size).toBe(real.length);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("I-BUILD-DETERMINISM: everything except id is deterministic for identical input", () => {
    const a = signalFor(9)!;
    const b = signalFor(9)!;
    expect({ ...a, id: "" }).toEqual({ ...b, id: "" });
  });

  it("I-BUILD-BATCH: generateSignalsV2 emits one signal per eligible pair and preserves order", () => {
    const pairs = ["BTC/USDC", "ETH/USDC", "SOL/USDC"];
    const klinesMap = new Map([
      ["BTC", synthKlines(80, 1)],
      ["ETH", synthKlines(59, 2)], // too short -> skipped
      ["SOL", synthKlines(90, 3)],
    ]);
    const out = generateSignalsV2({ pairs, klinesMap });
    expect(out.map((s) => s.pair)).toEqual(["BTC/USDC", "SOL/USDC"]);
  });
});

describe("detectRegime — case analysis", () => {
  const closes = Array.from({ length: 100 }, (_, i) => 100 + i);
  const highs = closes.map((c) => c + 1);
  const lows = closes.map((c) => c - 1);

  it("I-REGIME-STRONG-TREND: strong ADX + aligned EMA stack classifies the matching trend", () => {
    // bullish: price above the stack, ema20 > ema50 > ema200
    expect(detectRegime(closes, highs, lows, 30, 2, 1, 10, 120, 110, 100)).toBe("TRENDING_UP");
    // bearish: price below the stack, ema20 < ema50 < ema200
    const down = Array.from({ length: 100 }, (_, i) => 200 - i);
    expect(detectRegime(down, down.map((c) => c + 1), down.map((c) => c - 1), 30, 2, 1, 10, 100, 110, 120)).toBe("TRENDING_DOWN");
  });

  it("I-REGIME-EXCLUSIVE-REFUTED: rising and falling trend predicates can both hold for moderate ADX", () => {
    // Pure-function counterexample: partial-alignment predicates use ORs that are not
    // mutually exclusive (ema20>ema50 while ema50<ema200 and price below both).
    const regime = detectRegime([1, 1, 1, 1, 1], [2, 2, 2, 2, 2], [0, 0, 0, 0, 0], 22, 3, 1, 1, 10, 5, 7);
    expect(regime).toBe("TRENDING_UP"); // both trendingUp and trendingDown hold; order decides
  });

  it("I-REGIME-VOLATILE: high ATR ratio without trend direction classifies VOLATILE", () => {
    const flatCloses = Array.from({ length: 100 }, (_, i) => 100 + (i % 2 === 0 ? 0.1 : -0.1));
    const regime = detectRegime(flatCloses, flatCloses.map((c) => c + 1), flatCloses.map((c) => c - 1), 10, 3, 10, 1, 100, 100, 100);
    expect(regime).toBe("VOLATILE");
  });

  it("I-REGIME-DEFAULT: no trend, no volatility -> RANGING", () => {
    const regime = detectRegime(closes, highs, lows, 15, 3, 1, 1, 100, 100.2, 100.1);
    expect(regime).toBe("RANGING");
  });

  it("I-REGIME-TOTAL: returns one of the five documented regimes for arbitrary finite inputs", () => {
    const rnd = (i: number) => ((i * 2654435761) % 1000) / 1000;
    for (let seed = 0; seed < 200; seed++) {
      const n = 25;
      const c = Array.from({ length: n }, (_, i) => 50 + rnd(seed + i) * 100);
      const h = c.map((v, i) => v + rnd(seed * 7 + i) * 5);
      const l = c.map((v, i) => v - rnd(seed * 13 + i) * 5);
      const regime = detectRegime(c, h, l, rnd(seed) * 60, rnd(seed + 3) * 20, rnd(seed + 4) * 10, 1 + rnd(seed + 5) * 10, 50 + rnd(seed + 6) * 100, 50 + rnd(seed + 7) * 100, 50 + rnd(seed + 8) * 100);
      expect(REGIMES).toContain(regime);
    }
  });

  it("I-REGIME-FLAT: constant price series never throws and returns a documented regime", () => {
    const flat = constantKlines(100, 100).map((k) => Number(k.c));
    const regime = detectRegime(flat, flat, flat, 20, 0, 0, 0, 100, 100, 100);
    expect(REGIMES).toContain(regime);
  });
});

describe("classification reachability on engine factor sets", () => {
  it("I-BUILD-CLASSIFY-CONSISTENT: emitted classified action equals classifySignal(confluence) modulo the filter fallback", () => {
    for (let seed = 0; seed < 40; seed++) {
      const signal = signalFor(seed);
      if (!signal) continue;
      const c = confluenceOf(signal);
      const classified = classifySignal(c);
      // Builder downgrades to HOLD when the classified action fails the coverage filter,
      // and suppresses blocked STRONG_* actions; otherwise the emitted action is the classifier output.
      if (signal.action !== "HOLD") expect(signal.action).toBe(classified);
      else expect(passesFilter(c, classified) === false || classified === "HOLD" || signal.quality.status === "blocked").toBe(true);
    }
  });
});
