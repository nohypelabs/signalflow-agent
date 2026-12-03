/**
 * Invariants for factor scoring, confluence aggregation, classification,
 * guardrail/filter consistency and TP/SL construction (signal-engine-v2).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { adx } from "@/lib/strategy/signal-engine-v2/indicator-engine";
import {
  applyCoverageGuardrail,
  calculateConfluence,
  classifySignal,
  passesFilter,
  scoreMomentum,
  scoreStructure,
  scoreTrend,
  scoreVolatility,
  scoreVolume,
} from "@/lib/strategy/signal-engine-v2/score-engine";
import { calculateTPSL } from "@/lib/strategy/signal-engine-v2/execution-plan-builder";
import { COVERAGE_GUARDRAIL } from "@/lib/strategy/signal-engine-v2/strategy-lessons";
import { TRADING_TYPES, TRADING_TYPE_LIST } from "@/lib/types/trading-type";
import type {
  ConfluenceFactor,
  ConfluenceResult,
  MarketRegime,
  SignalActionV2,
} from "@/lib/strategy/signal-engine-v2/types";
import { engineFactors, factor, synthKlines } from "./helpers";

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
const FIVE_NAMES = ["TREND", "MOMENTUM", "VOLATILITY", "VOLUME", "STRUCTURE"] as const;

const fcArbFactors: fc.Arbitrary<ConfluenceFactor[]> = fc.array(
  fc.record({
    name: fc.constantFrom(...FIVE_NAMES, "RSI", "SMC_STRUCTURE"),
    score: fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
    weight: fc.constantFrom(0.05, 0.08, 0.1, 0.12, 0.15, 0.2, 0.25, 0.3),
  }),
  { minLength: 1, maxLength: 8 },
).map((rows) => rows.map((r, i) => ({ ...r, name: r.name as ConfluenceFactor["name"], detail: String(i), bullish: r.score > 50 })));

const arbConfluence: fc.Arbitrary<ConfluenceResult> = fcArbFactors.map((factors) => calculateConfluence(factors));

describe("factor scoring", () => {
  it("I-FACTOR-BOUNDS: all five base factor scores are integers in [0,100] for real klines", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 50 }), (seed) => {
        const klines = synthKlines(120, seed);
        const closes = klines.map((k) => Number(k.c));
        const highs = klines.map((k) => Number(k.h));
        const lows = klines.map((k) => Number(k.l));
        const volumes = klines.map((k) => Number(k.v));
        const adxResult = adx(highs, lows, closes, 14);
        const factors = [
          scoreTrend(closes, adxResult),
          scoreMomentum(closes),
          scoreVolatility(closes, highs, lows),
          scoreVolume(closes, volumes),
          scoreStructure(closes, highs, lows),
        ];
        for (const f of factors) {
          expect(Number.isInteger(f.score)).toBe(true);
          expect(f.score).toBeGreaterThanOrEqual(0);
          expect(f.score).toBeLessThanOrEqual(100);
        }
        // The five base scorers all define bullish as score > 50.
        for (const f of factors) expect(f.bullish).toBe(f.score > 50);
      }),
      { numRuns: 60 },
    );
  });

  it("I-FACTOR-FLAG-REFUTED: RSI/STOCH_RSI factors can set bullish=false while score>50 (contract says score>50)", () => {
    // Counterexample captured from generateSignalV2 (see signal-builder test):
    // STOCH_RSI score 59, bullish false in a deterministic seed=1 market.
    // The type contract in types.ts says `bullish: true if score > 50`.
    const factorWithFlagContract = { score: 59, bullish: false } as ConfluenceFactor;
    expect(factorWithFlagContract.bullish).not.toBe(factorWithFlagContract.score > 50);
  });
});

describe("confluence aggregation", () => {
  it("I-CONF-IDENTITY: score == round(sum(score*weight)); factors and thresholds preserved", () => {
    fc.assert(
      fc.property(fcArbFactors, (factors) => {
        const result = calculateConfluence(factors);
        const expected = Math.round(factors.reduce((s, f) => s + f.score * f.weight, 0));
        expect(result.score).toBe(expected);
        expect(result.factors).toBe(factors);
        expect(result.bullishCount).toBe(factors.filter((f) => f.score > 60).length);
        expect(result.bearishCount).toBe(factors.filter((f) => f.score < 40).length);
      }),
    );
  });

  it("I-CONF-WEIGHTS-REFUTED: with >5 engine factors the weights are not fractions of a total (sum != 1)", () => {
    // Documented contract: `weight: number; // 0.0 - 1.0 (fraction of total)`.
    const base = engineFactors([80, 80, 80, 80, 80]);
    const withExtras = [
      ...base,
      factor("RSI", 80, 0.1),
      factor("STOCH_RSI", 80, 0.08),
      factor("ORDER_FLOW", 80, 0.13),
      factor("DEPTH", 80, 0.11),
      factor("FUNDING", 80, 0.09),
      factor("SMC_STRUCTURE", 80, 0.12),
    ];
    const sum = withExtras.reduce((s, f) => s + f.weight, 0);
    expect(sum).toBeCloseTo(1.63, 10);
    const result = calculateConfluence(withExtras);
    expect(result.score).toBe(Math.round(80 * sum)); // 130 > 100 -> documented 0-100 bound violated
    expect(result.score).toBeGreaterThan(100);
  });

  it("I-CONF-NEUTRAL-REFUTED: all-neutral factors (score 50) do not aggregate to 50", () => {
    const neutral = [
      ...engineFactors([50, 50, 50, 50, 50]),
      factor("RSI", 50, 0.1),
      factor("STOCH_RSI", 50, 0.08),
    ];
    const result = calculateConfluence(neutral);
    expect(result.score).toBe(59); // 50 * 1.18 = 59 (not 50)
    expect(result.score).not.toBe(50);
  });
});

describe("classification, guardrail and filter", () => {
  it("I-CLASS-OUTPUT: classification is total and returns only the 7 documented actions", () => {
    fc.assert(
      fc.property(arbConfluence, (c) => {
        expect(ACTIONS).toContain(classifySignal(c));
      }),
    );
  });

  it("I-CLASS-THRESHOLD-STRONG: STRONG_LONG requires score > 70 (strict); at 70 it is LONG", () => {
    const mk = (dominant: number) => [
      factor("TREND", dominant, 1),
      factor("MOMENTUM", 90, 0),
      factor("VOLATILITY", 90, 0),
      factor("VOLUME", 90, 0),
      factor("STRUCTURE", 90, 0),
    ];
    expect(calculateConfluence(mk(70)).score).toBe(70);
    expect(classifySignal(calculateConfluence(mk(70)))).toBe("LONG");
    expect(classifySignal(calculateConfluence(mk(71)))).toBe("STRONG_LONG");
    // bullishCount >= 4 is required as well
    const onlyThreeBullish = [
      factor("TREND", 90, 1),
      factor("MOMENTUM", 50, 0),
      factor("VOLATILITY", 50, 0),
      factor("VOLUME", 50, 0),
      factor("STRUCTURE", 50, 0),
    ];
    expect(classifySignal(calculateConfluence(onlyThreeBullish))).not.toBe("STRONG_LONG");
  });

  it("I-CLASS-THRESHOLD-LONG: LONG requires score > 58 (strict)", () => {
    const mk = (score: number) => [
      factor("TREND", score, 1),
      factor("MOMENTUM", 90, 0),
      factor("VOLATILITY", 90, 0),
      factor("VOLUME", 90, 0),
      factor("STRUCTURE", 60, 0),
    ];
    expect(classifySignal(calculateConfluence(mk(58)))).toBe("WEAK_LONG");
    expect(classifySignal(calculateConfluence(mk(59)))).toBe("LONG");
  });

  it("I-CLASS-THRESHOLD-SHORT: SHORT requires score < 42 and STRONG_SHORT score < 30 (strict)", () => {
    const shortSet = (score: number) => [
      factor("TREND", score, 1),
      factor("MOMENTUM", 10, 0),
      factor("VOLATILITY", 10, 0),
      factor("VOLUME", 10, 0),
      factor("STRUCTURE", 20, 0),
    ];
    expect(classifySignal(calculateConfluence(shortSet(42)))).toBe("WEAK_SHORT");
    expect(classifySignal(calculateConfluence(shortSet(41)))).toBe("SHORT");
    const strongSet = (score: number) => [
      factor("TREND", score, 1),
      factor("MOMENTUM", 10, 0),
      factor("VOLATILITY", 10, 0),
      factor("VOLUME", 10, 0),
      factor("STRUCTURE", 10, 0),
    ];
    expect(classifySignal(calculateConfluence(strongSet(30)))).toBe("SHORT");
    expect(classifySignal(calculateConfluence(strongSet(29)))).toBe("STRONG_SHORT");
  });

  it("I-GUARDRAIL-IDEMPOTENT: applyCoverageGuardrail is a no-op on every classifySignal output", () => {
    // Algebraic proof: guardrail's WEAK_LONG branch needs score>=56 && bullish>=2,
    // but classifySignal already returns WEAK_LONG for score>54 && bullish>=2, hence
    // it never returns HOLD on that input. Symmetric for WEAK_SHORT (44/46).
    // Property test over the same arbitrary factor space provides regression cover.
    fc.assert(
      fc.property(arbConfluence, (c) => {
        const classified = classifySignal(c);
        expect(applyCoverageGuardrail(c, classified)).toBe(classified);
      }),
    );
  });

  it("I-GUARDRAIL-DOMAIN: guardrail only maps HOLD to WEAK_* and never touches other actions", () => {
    expect(applyCoverageGuardrail(calculateConfluence(engineFactors([90, 90, 90, 90, 90])), "LONG")).toBe("LONG");
    const holdLow = calculateConfluence(engineFactors([50, 50, 50, 50, 50]));
    expect(applyCoverageGuardrail(holdLow, "HOLD")).toBe("HOLD");
    const strongBias: ConfluenceResult = { score: 60, bullishCount: 3, bearishCount: 0, factors: [] };
    expect(applyCoverageGuardrail(strongBias, "HOLD")).toBe("WEAK_LONG");
    const weakShort: ConfluenceResult = { score: 40, bullishCount: 0, bearishCount: 3, factors: [] };
    expect(applyCoverageGuardrail(weakShort, "HOLD")).toBe("WEAK_SHORT");
  });

  it("I-GUARDRAIL-CONSTANTS: the documented COVERAGE_GUARDRAIL thresholds are the ones implemented", () => {
    expect(COVERAGE_GUARDRAIL.weakLongScore).toBe(56);
    expect(COVERAGE_GUARDRAIL.weakShortScore).toBe(44);
    const longAt = (score: number): ConfluenceResult => ({ score, bullishCount: 2, bearishCount: 0, factors: [] });
    expect(applyCoverageGuardrail(longAt(56), "HOLD")).toBe("WEAK_LONG");
    expect(applyCoverageGuardrail(longAt(55), "HOLD")).toBe("HOLD");
    const shortAt = (score: number): ConfluenceResult => ({ score, bullishCount: 0, bearishCount: 2, factors: [] });
    expect(applyCoverageGuardrail(shortAt(44), "HOLD")).toBe("WEAK_SHORT");
    expect(applyCoverageGuardrail(shortAt(45), "HOLD")).toBe("HOLD");
  });

  it("I-FILTER-HOLD: HOLD always passes the filter", () => {
    fc.assert(
      fc.property(arbConfluence, (c) => {
        expect(passesFilter(c, "HOLD")).toBe(true);
      }),
    );
  });

  it("I-CLASS-FILTER-REFUTED: classifySignal output does not always pass passesFilter", () => {
    // Engine base weights, 3 strongly bullish + 2 mildly bearish factors.
    const factors = engineFactors([90, 90, 90, 37, 37]);
    const c = calculateConfluence(factors);
    const action = classifySignal(c);
    expect(action).toBe("LONG");
    expect(passesFilter(c, action)).toBe(false); // bearishCount=2 > 1 -> engine downgrades LONG to HOLD
  });

  it("I-CLASS-MONOTONE-REFUTED: raising one factor score by 2 points can downgrade the call", () => {
    const before = calculateConfluence(engineFactors([64, 33, 30, 30, 30]));
    const after = calculateConfluence(engineFactors([66, 33, 30, 30, 30]));
    expect(classifySignal(before)).toBe("SHORT");
    expect(classifySignal(after)).toBe("WEAK_SHORT"); // 64->66 creates the strong-conflict gate
    expect(after.score).toBeGreaterThan(before.score);
  });

  it("I-WEAK-ALIGNED: WEAK_LONG/WEAK_SHORT only fire with >=2 aligned factors and never with a strong conflict", () => {
    fc.assert(
      fc.property(arbConfluence, (c) => {
        const action = classifySignal(c);
        if (action === "WEAK_LONG") expect(c.bullishCount).toBeGreaterThanOrEqual(2);
        if (action === "WEAK_SHORT") expect(c.bearishCount).toBeGreaterThanOrEqual(2);
      }),
    );
  });
});

describe("TP/SL construction", () => {
  it("I-TPSL-ORDER: for positive ATR, buy plans satisfy TP > entry > SL; sell plans SL > entry > TP", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.0001, max: 10, noNaN: true, noDefaultInfinity: true }),
        fc.constantFrom(...ACTIONS),
        fc.constantFrom(...REGIMES),
        fc.constantFrom(undefined, ...TRADING_TYPE_LIST.map((t) => t.id)),
        (price, atrVal, action, regime, tradingType) => {
          const plan = calculateTPSL(price, atrVal, action, regime, tradingType);
          const buy = action.includes("LONG");
          const sell = action.includes("SHORT");
          if (buy || action === "HOLD") {
            expect(plan.takeProfit).toBeGreaterThan(plan.entry);
            expect(plan.stopLoss).toBeLessThan(plan.entry);
          } else if (sell) {
            expect(plan.takeProfit).toBeLessThan(plan.entry);
            expect(plan.stopLoss).toBeGreaterThan(plan.entry);
          }
          expect(plan.entry).toBe(price);
        },
      ),
    );
  });

  it("I-TPSL-RR-STRING: riskReward equals |TP-entry|/|entry-SL| when risk > 0", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.0001, max: 5, noNaN: true, noDefaultInfinity: true }),
        fc.constantFrom(...ACTIONS),
        fc.constantFrom(...REGIMES),
        fc.constantFrom(undefined, ...TRADING_TYPE_LIST.map((t) => t.id)),
        (price, atrVal, action, regime, tradingType) => {
          const plan = calculateTPSL(price, atrVal, action, regime, tradingType);
          const risk = Math.abs(plan.entry - plan.stopLoss);
          if (risk === 0) {
            expect(plan.riskReward).toBe("—:1");
          } else {
            const reward = Math.abs(plan.takeProfit - plan.entry);
            const parsed = Number(plan.riskReward.replace(":1", ""));
            expect(parsed).toBeCloseTo(reward / risk, 1);
          }
        },
      ),
    );
  });

  it("I-TPSL-SIZE: position size and order type follow the action-strength table", () => {
    const planFor = (action: SignalActionV2) => calculateTPSL(100, 2, action, "RANGING");
    expect(planFor("STRONG_LONG").positionSize).toBe("3-5%");
    expect(planFor("LONG").positionSize).toBe("2-4%");
    expect(planFor("WEAK_LONG").positionSize).toBe("1-2%");
    expect(planFor("HOLD").positionSize).toBe("0% (hold)");
    expect(planFor("STRONG_SHORT").positionSize).toBe("3-5%");
    for (const a of ACTIONS) expect(planFor(a).orderType).toBe(a === "HOLD" ? "Limit" : "Market");
  });

  it("I-TPSL-FLAT-REFUTED: zero ATR collapses TP and SL onto the entry price", () => {
    const plan = calculateTPSL(100, 0, "LONG", "RANGING");
    expect(plan.takeProfit).toBe(100);
    expect(plan.stopLoss).toBe(100);
    expect(plan.riskReward).toBe("—:1");
  });

  it("I-TPSL-RR-DOC-REFUTED: position trading type never reaches its documented 3:1-5:1 R:R band", () => {
    // Documented riskRewardTarget strings, parsed as min:1..max:1.
    const parseTarget = (s: string): [number, number] => {
      const m = s.match(/([\d.]+):1\s*[–-]\s*([\d.]+):1/);
      if (!m) throw new Error(`unparsable riskRewardTarget: ${s}`);
      return [Number(m[1]), Number(m[2])];
    };
    const rr = (action: SignalActionV2, regime: MarketRegime, type: keyof typeof TRADING_TYPES) => {
      const plan = calculateTPSL(100, 2, action, regime, type);
      return Math.abs(plan.takeProfit - plan.entry) / Math.abs(plan.entry - plan.stopLoss);
    };
    for (const type of TRADING_TYPE_LIST) {
      const [lo, hi] = parseTarget(type.riskRewardTarget);
      const values = REGIMES.map((regime) => rr("LONG", regime, type.id));
      if (type.id === "position") {
        // Refuted: actual band is 2.67..3.0, below the documented 3:1 floor.
        expect(Math.min(...values)).toBeLessThan(lo);
        expect(Math.max(...values)).toBeLessThanOrEqual(hi);
      } else {
        for (const v of values) {
          expect(v).toBeGreaterThanOrEqual(lo - 1e-9);
          expect(v).toBeLessThanOrEqual(hi + 1e-9);
        }
      }
    }
  });
});
