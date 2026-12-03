/**
 * Invariants for the strategy policy gate (policy-engine.ts) and the legacy
 * TA signal engine (signal-engine.ts) kept as a fallback path.
 */
import { describe, expect, it } from "vitest";
import {
  applyConfluenceStrategyPolicy,
  generateLiquidityFlowSignals,
} from "@/lib/strategy/policy-engine";
import {
  dynamicWeightScore,
  generateSignal,
  generateSignals,
  scoreETF,
  scoreMacro,
  scoreMomentum,
  scoreSentiment,
  scoreTreasury,
} from "@/lib/strategy/signal-engine";
import { DEFAULT_STRATEGY_CONFIG, sanitizeStrategyConfig } from "@/lib/strategy/config";
import type { Signal, SignalAction } from "@/lib/types/signal";
import { synthKlines } from "./helpers";

function legacySignal(overrides: Partial<Signal> = {}): Signal {
  return {
    id: "sig-1",
    pair: "BTC/USDC",
    action: "LONG" as SignalAction,
    confidence: 70,
    price: 100,
    change24h: 1.2,
    reasoning: "reason",
    dimensions: { etfFlow: 50, sentiment: 50, macro: 50, momentum: 60, treasury: 50 },
    execution: {
      orderType: "Market",
      entry: 100,
      takeProfit: 110,
      stopLoss: 95,
      positionSize: "2-4%",
      riskReward: "2.00:1",
    },
    sources: ["SoDEX Klines"],
    timeAgo: "just now",
    quality: {
      rawConfidence: 70,
      calibratedConfidence: 70,
      confidenceAdjustment: 0,
      minConfidence: 55,
      status: "actionable",
      blockedReasons: [],
      lesson: {
        setupType: "trend_continuation",
        regime: "ANY" as never,
        source: "baseline_rule" as never,
        sampleSize: 0,
        winRate: null,
        profitFactor: null,
        confidenceAdjustment: 0,
        minConfidence: 55,
        status: "trusted" as never,
        note: "",
      },
    },
    ...overrides,
  };
}

describe("applyConfluenceStrategyPolicy", () => {
  const config = sanitizeStrategyConfig({ ...DEFAULT_STRATEGY_CONFIG, minConfidence: 60 });

  it("I-POLICY-PRESERVE: output is a new array of the same length/order; pair and id are never rewritten", () => {
    const input = [
      legacySignal({ id: "a", pair: "BTC/USDC" }),
      legacySignal({ id: "b", pair: "ETH/USDC", action: "SHORT" }),
      legacySignal({ id: "c", pair: "SOL/USDC", action: "HOLD", confidence: 90 }),
    ];
    const output = applyConfluenceStrategyPolicy(input, config);
    expect(output.length).toBe(input.length);
    output.forEach((s, i) => {
      expect(s.id).toBe(input[i].id);
      expect(s.pair).toBe(input[i].pair);
    });
  });

  it("I-POLICY-GATE: directional signals below minConfidence become HOLD with confidence <= 55 and status blocked", () => {
    const at = (action: SignalAction, confidence: number) =>
      applyConfluenceStrategyPolicy([legacySignal({ action, confidence })], config)[0];
    for (const action of ["LONG", "SHORT"] as SignalAction[]) {
      const blocked = at(action, 59);
      expect(blocked.action).toBe("HOLD");
      expect(blocked.actionV2).toBe("HOLD");
      expect(blocked.confidence).toBe(55);
      expect(blocked.quality?.status).toBe("blocked");
      expect(blocked.quality?.blockedReasons.join(" ")).toContain("60% minimum confidence");
      expect(blocked.reasoning.startsWith("[policy blocked]")).toBe(true);
      const passing = at(action, 60);
      expect(passing.action).toBe(action);
      expect(passing.confidence).toBe(60);
    }
  });

  it("I-POLICY-HOLD: HOLD signals are never blocked and keep their confidence", () => {
    const out = applyConfluenceStrategyPolicy([legacySignal({ action: "HOLD", confidence: 10 })], config)[0];
    expect(out.action).toBe("HOLD");
    expect(out.confidence).toBe(10);
    expect(out.reasoning).toBe("reason");
  });

  it("I-POLICY-MONOTONE: raising minConfidence can only add blocks, never remove them", () => {
    const signals = [30, 50, 60, 70, 80, 90, 98].map((confidence) => legacySignal({ id: `s${confidence}`, confidence }));
    const low = applyConfluenceStrategyPolicy(signals, sanitizeStrategyConfig({ ...config, minConfidence: 40 }));
    const high = applyConfluenceStrategyPolicy(signals, sanitizeStrategyConfig({ ...config, minConfidence: 80 }));
    low.forEach((s, i) => {
      if (s.action === "HOLD") expect(high[i].action).toBe("HOLD");
      if (high[i].action !== "HOLD") expect(s.action).not.toBe("HOLD");
    });
  });

  it("I-POLICY-IDEMPOTENT: applying the policy twice equals applying it once", () => {
    const signals = [
      legacySignal({ id: "a", confidence: 30 }),
      legacySignal({ id: "b", confidence: 90, action: "SHORT" }),
      legacySignal({ id: "c", action: "HOLD", confidence: 55 }),
    ];
    const once = applyConfluenceStrategyPolicy(signals, config);
    const twice = applyConfluenceStrategyPolicy(once, config);
    expect(twice).toEqual(once);
  });

  it("I-POLICY-PURE: the input signal objects are not mutated", () => {
    const input = [legacySignal({ confidence: 30 })];
    const snapshot = JSON.stringify(input);
    applyConfluenceStrategyPolicy(input, config);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it("I-POLICY-CONFIDENCE-BOUND: output confidence is finite and in [0,98]", () => {
    for (const confidence of [0, 20, 55, 56, 97, 98]) {
      for (const action of ["LONG", "SHORT", "HOLD"] as SignalAction[]) {
        const out = applyConfluenceStrategyPolicy([legacySignal({ action, confidence })], config)[0];
        expect(Number.isFinite(out.confidence)).toBe(true);
        expect(out.confidence).toBeGreaterThanOrEqual(0);
        expect(out.confidence).toBeLessThanOrEqual(98);
      }
    }
  });
});

describe("generateLiquidityFlowSignals", () => {
  const config = sanitizeStrategyConfig({ ...DEFAULT_STRATEGY_CONFIG, minConfidence: 55, maxPositionSize: 5 });
  const klines = synthKlines(80, 3);
  const base = "BTC";
  const orderbook = {
    bids: Array.from({ length: 10 }, (_, i) => [String(99.8 - i * 0.1), String(20 + i)] as [string, string]),
    asks: Array.from({ length: 10 }, (_, i) => [String(100.2 + i * 0.1), String(10 + i)] as [string, string]),
  };
  const trades = Array.from({ length: 30 }, (_, i) => ({
    T: 1_700_000_000 + i,
    p: "100.1",
    q: "2",
    S: i % 3 === 0 ? "SELL" : "BUY",
  }));

  const run = (overrides: Record<string, unknown> = {}) =>
    generateLiquidityFlowSignals({
      pairs: ["BTC/USDC"],
      klinesMap: new Map([[base, klines]]),
      orderbooks: new Map([[base, orderbook as never]]),
      config,
      recentTrades: new Map([[base, trades as never]]),
      ...overrides,
    });

  it("I-LIQ-DOMAIN: emitted signals stay in the documented action/confidence/regime ranges", () => {
    const signals = run();
    expect(signals.length).toBe(1);
    for (const s of signals) {
      expect(["LONG", "SHORT", "HOLD"]).toContain(s.action);
      expect(s.confidence).toBeGreaterThanOrEqual(20);
      expect(s.confidence).toBeLessThanOrEqual(98);
      expect(s.confluence).toBe(s.confidence);
      expect(s.price).toBeGreaterThan(0);
      expect(["TRENDING_UP", "TRENDING_DOWN", "RANGING"]).toContain(s.regime);
      expect(s.id).toMatch(/^liquidity-BTC-\d+$/);
      expect(s.execution.positionSize).toBe("5% max");
      const factors = s.factors ?? [];
      expect(factors.length).toBeGreaterThanOrEqual(3);
      for (const f of factors) {
        expect(Number.isFinite(f.score)).toBe(true);
        expect(f.weight).toBeGreaterThan(0);
      }
    }
  });

  it("I-LIQ-ORDER: directional executions satisfy TP > entry > SL for LONG and the reverse for SHORT", () => {
    for (let seed = 0; seed < 20; seed++) {
      const signals = generateLiquidityFlowSignals({
        pairs: ["BTC/USDC"],
        klinesMap: new Map([[base, synthKlines(80, seed)]]),
        orderbooks: new Map([[base, orderbook as never]]),
        config,
        recentTrades: new Map([[base, trades as never]]),
      });
      for (const s of signals) {
        if (s.action === "LONG") {
          expect(s.execution.takeProfit).toBeGreaterThan(s.execution.entry);
          expect(s.execution.stopLoss).toBeLessThan(s.execution.entry);
          expect(s.execution.riskReward).toMatch(/^\d+\.\d:1$/);
        } else if (s.action === "SHORT") {
          expect(s.execution.takeProfit).toBeLessThan(s.execution.entry);
          expect(s.execution.stopLoss).toBeGreaterThan(s.execution.entry);
          expect(s.execution.riskReward).toMatch(/^\d+\.\d:1$/);
        } else {
          expect(s.execution.riskReward).toBe("Stand aside");
          expect(s.execution.takeProfit).toBe(s.price);
          expect(s.execution.stopLoss).toBe(s.price);
        }
      }
    }
  });

  it("I-LIQ-POLICY: after the gate, every non-HOLD signal meets minConfidence", () => {
    const strict = sanitizeStrategyConfig({ ...config, minConfidence: 97 });
    const signals = run({ config: strict });
    for (const s of signals) {
      if (s.action !== "HOLD") expect(s.confidence).toBeGreaterThanOrEqual(97);
    }
  });

  it("I-LIQ-EMPTY: missing orderbook/trades still yields a bounded signal (no throw)", () => {
    const signals = generateLiquidityFlowSignals({
      pairs: ["BTC/USDC"],
      klinesMap: new Map([[base, klines]]),
      orderbooks: new Map(),
      config,
    });
    for (const s of signals) {
      expect(s.confidence).toBeGreaterThanOrEqual(20);
      expect(s.confidence).toBeLessThanOrEqual(98);
      expect(Number.isFinite(s.price)).toBe(true);
    }
  });
});

describe("legacy TA engine — dimension scorers", () => {
  const news = (title: string, content = "") => ({ title, content, source: "", url: "", date: "", sentiment: 0 }) as never;

  it("I-LEGACY-SCORE-BOUNDS: every dimension scorer returns [0,100] and falls back to 50 for empty input", () => {
    expect(scoreSentiment([]).score).toBe(50);
    expect(scoreETF([]).score).toBe(50);
    expect(scoreMacro([]).score).toBe(50);
    expect(scoreTreasury([]).score).toBe(50);
    for (let seed = 0; seed < 40; seed++) {
      const items = Array.from({ length: seed % 8 }, (_, i) => news(seed % 2 ? "surge rally" : "crash dump", `k${i}`));
      const scores = [
        scoreSentiment(items).score,
        scoreETF([{ total_net_inflow: seed % 2 ? seed * 1e6 : -seed * 1e6, cum_net_inflow: 1e9, total_net_assets: 5e9 } as never]).score,
        scoreMacro([{ date: new Date().toISOString().slice(0, 10), events: [`e${seed}`] } as never]).score,
        scoreTreasury([{ ticker: "MSTR", name: "MicroStrategy" }]).score,
        scoreMomentum({ change_pct_24h: seed - 20, price: 100, marketcap_rank: 1, turnover_24h: 1e9 } as never).score,
      ];
      for (const s of scores) {
        expect(Number.isInteger(s)).toBe(true);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(100);
      }
    }
  });

  it("I-LEGACY-DYNAMIC-WEIGHTS: weights stay within 4 points of 100 and overall is bounded", () => {
    const rnd = (i: number) => (i * 2654435761) % 1000;
    const cases = Array.from({ length: 100 }, (_, i) => ({
      etfFlow: { score: rnd(i) % 100, detail: "" },
      sentiment: { score: rnd(i + 1) % 100, detail: "" },
      macro: { score: rnd(i + 2) % 100, detail: "" },
      momentum: { score: rnd(i + 3) % 100, detail: "" },
      treasury: { score: rnd(i + 4) % 100, detail: "" },
    }));
    for (const dims of cases) {
      const result = dynamicWeightScore(dims);
      const sum = Object.values(result.weights).reduce((s, v) => s + v, 0);
      // Proven bound: after capping, totalWeight = 12*capped and at most 5-capped
      // rounded redistributions drift by at most (5-capped) <= 4 points.
      expect(sum).toBeGreaterThanOrEqual(96);
      expect(sum).toBeLessThanOrEqual(104);
      expect(Number.isInteger(result.overall)).toBe(true);
      expect(result.overall).toBeGreaterThanOrEqual(0);
      expect(result.overall).toBeLessThanOrEqual(104);
      expect(Object.keys(result.weights).sort()).toEqual(["etfFlow", "macro", "momentum", "sentiment", "treasury"]);
      for (const key of result.capped) expect(result.weights[key]).toBe(8);
    }
    // equal scores -> no capping -> exact base weights (sum 100)
    const flat = { etfFlow: { score: 50, detail: "" }, sentiment: { score: 50, detail: "" }, macro: { score: 50, detail: "" }, momentum: { score: 50, detail: "" }, treasury: { score: 50, detail: "" } };
    const flatResult = dynamicWeightScore(flat);
    expect(Object.values(flatResult.weights).reduce((s, v) => s + v, 0)).toBe(100);
    expect(flatResult.overall).toBe(50);
  });

  it("I-LEGACY-SIGNAL: fallback engine surfaces bounded, directionally-ordered signals", () => {
    for (let seed = 0; seed < 25; seed++) {
      const klines = synthKlines(90, seed);
      const signal = generateSignal({ pair: "BTC/USDC", klines, news: [] });
      if (!signal) continue;
      expect(["LONG", "SHORT", "HOLD"]).toContain(signal.action);
      expect(signal.confidence).toBeGreaterThanOrEqual(50);
      expect(signal.confidence).toBeLessThanOrEqual(98);
      expect(signal.price).toBe(Number(klines[klines.length - 1].c));
      expect(signal.execution.entry).toBe(signal.price);
      expect(signal.id).toMatch(/^ta-[a-z0-9]+-\d+$/);
      if (signal.action === "LONG") {
        expect(signal.execution.takeProfit).toBeGreaterThan(signal.price);
        expect(signal.execution.stopLoss).toBeLessThan(signal.price);
      } else if (signal.action === "SHORT") {
        expect(signal.execution.takeProfit).toBeLessThan(signal.price);
        expect(signal.execution.stopLoss).toBeGreaterThan(signal.price);
      } else {
        expect(signal.execution.takeProfit).toBeGreaterThan(signal.price);
        expect(signal.execution.stopLoss).toBeLessThan(signal.price);
      }
      expect(signal.execution.riskReward).toMatch(/^(\d+\.\d|—):1$/);
      for (const v of Object.values(signal.dimensions)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
      // deterministic apart from the Date.now() id
      const again = generateSignal({ pair: "BTC/USDC", klines, news: [] })!;
      expect({ ...again, id: "" }).toEqual({ ...signal, id: "" });
    }
  });

  it("I-LEGACY-BATCH: batch fallback keeps requested pair order and skips short histories", () => {
    const out = generateSignals({
      pairs: ["BTC/USDC", "ETH/USDC", "SOL/USDC"],
      klinesMap: new Map([
        ["BTC", synthKlines(90, 1)],
        ["ETH", synthKlines(10, 2)],
        ["SOL", synthKlines(70, 3)],
      ]),
      news: [],
    });
    expect(out.map((s) => s.pair)).toEqual(["BTC/USDC", "SOL/USDC"]);
  });
});
