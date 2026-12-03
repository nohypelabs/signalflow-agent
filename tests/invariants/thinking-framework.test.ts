/**
 * Invariants for the trading-type registry, Thinking Framework weight
 * adaptation and strategy-config sanitisation.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FRAMEWORK_DEFAULT_WEIGHTS,
  applyThinkingFramework,
  getEffectiveWeights,
  getFrameworkDefaults,
} from "@/lib/strategy/thinking-framework";
import {
  DEFAULT_STRATEGY_CONFIG,
  PRESET_ORDER,
  PRESETS,
  getPresetName,
  sanitizeStrategyConfig,
  serializeStrategyConfig,
  strategyConfigKey,
  toActiveStrategySummary,
} from "@/lib/strategy/config";
import {
  TRADING_TYPE_LIST,
  TRADING_TYPES,
  getRecommendedType,
  type TradingType,
} from "@/lib/types/trading-type";
import type { MarketRegime } from "@/lib/strategy/signal-engine-v2/types";

const TYPES = TRADING_TYPE_LIST.map((t) => t.id);
const REGIMES: (MarketRegime | undefined)[] = [
  undefined,
  "TRENDING_UP",
  "TRENDING_DOWN",
  "RANGING",
  "VOLATILE",
  "BREAKOUT",
];

const sumWeights = (w: Record<string, number>) => Object.values(w).reduce((s, v) => s + v, 0);

describe("trading-type registry", () => {
  it("I-TT-WEIGHT-SUM (PROOF-BY-EXHAUSTION over 4 types): every type's factor weights sum to 100", () => {
    expect(TYPES).toHaveLength(4);
    for (const type of TYPES) {
      const w = TRADING_TYPES[type].weights;
      expect(sumWeights(w)).toBe(100);
      expect(Object.keys(w).sort()).toEqual(["momentum", "structure", "trend", "volatility", "volume"]);
    }
  });

  it("I-TT-DUAL-REGISTRY: framework defaults equal the trading-type registry weights (duplicate registry stays in sync)", () => {
    const defaults = getFrameworkDefaults();
    for (const type of TYPES) {
      expect(defaults[type]!.weights).toEqual(TRADING_TYPES[type].weights);
      expect(FRAMEWORK_DEFAULT_WEIGHTS[type]).toEqual(TRADING_TYPES[type].weights);
    }
  });

  it("I-TT-CONFIG-BOUNDS (PROOF-BY-EXHAUSTION over 4 types): leverage/multiplier/threshold configurations are coherent", () => {
    for (const type of TRADING_TYPE_LIST) {
      expect(type.maxLeverage).toBeGreaterThanOrEqual(1);
      expect(type.defaultLeverage).toBeGreaterThanOrEqual(1);
      expect(type.defaultLeverage).toBeLessThanOrEqual(type.maxLeverage);
      expect(type.minConfidence).toBeGreaterThanOrEqual(0);
      expect(type.minConfidence).toBeLessThanOrEqual(100);
      expect(type.tpMultiplier.min).toBeGreaterThan(0);
      expect(type.tpMultiplier.min).toBeLessThanOrEqual(type.tpMultiplier.max);
      expect(type.slMultiplier.min).toBeGreaterThan(0);
      expect(type.slMultiplier.min).toBeLessThanOrEqual(type.slMultiplier.max);
    }
    // Registry table ordering: shorter horizons allow more leverage.
    const lev = TYPES.map((t) => TRADING_TYPES[t].maxLeverage);
    for (let i = 1; i < lev.length; i++) expect(lev[i]).toBeLessThanOrEqual(lev[i - 1]);
  });

  it("I-TT-RECOMMEND: getRecommendedType always returns a registered type for every regime", () => {
    const regimes: string[] = [...REGIMES.filter((r): r is MarketRegime => Boolean(r)), "UNKNOWN", ""];
    for (const regime of regimes) {
      const rec = getRecommendedType(regime);
      expect(TYPES).toContain(rec);
    }
  });
});

describe("applyThinkingFramework", () => {
  it("I-TF-DEFAULT-SUM (PROOF-BY-EXHAUSTION over 4 types x 6 regimes = 24 cases): defaults re-normalise to exactly 100", () => {
    let cases = 0;
    for (const type of TYPES) {
      for (const regime of REGIMES) {
        const result = applyThinkingFramework(getFrameworkDefaults(), regime ? { regime } : undefined);
        const w = result.profiles[type]!.weights;
        expect(sumWeights(w)).toBe(100);
        for (const v of Object.values(w)) expect(v).toBeGreaterThanOrEqual(0);
        cases++;
      }
    }
    expect(cases).toBe(24);
  });

  it("I-TF-CUSTOM-SUM-REFUTED: user profiles bypass the re-normalisation when final clamps fire", () => {
    // Contract in code comment: "Re-normalizes weights to ~100".
    const position = applyThinkingFramework({
      position: { weights: { trend: 0, momentum: 60, volatility: 60, volume: 60, structure: 60 } },
    } as never);
    expect(sumWeights(position.profiles.position!.weights)).toBe(118);
    const scalping = applyThinkingFramework({
      scalping: { weights: { trend: 60, momentum: 0, volatility: 60, volume: 60, structure: 60 } },
    } as never);
    expect(sumWeights(scalping.profiles.scalping!.weights)).toBe(115);
  });

  it("I-TF-SANITIZE-NO-NORMALISE-REFUTED: sanitizeStrategyConfig clamps each weight but leaves the sum unbounded", () => {
    const sanitized = sanitizeStrategyConfig({
      typeProfiles: { swing: { weights: { trend: 60, momentum: 60, volatility: 60, volume: 60, structure: 60 } } },
    });
    expect(sanitized.typeProfiles?.swing).toBeDefined();
    expect(sumWeights(sanitized.typeProfiles!.swing!.weights)).toBe(300); // not 100
  });

  it("I-TF-CAP-REFUTED: default position profile reaches 47% in trend regimes (principle says <= ~45%)", () => {
    const result = applyThinkingFramework(getFrameworkDefaults(), { regime: "TRENDING_UP" });
    const max = Math.max(...Object.values(result.profiles.position!.weights));
    expect(max).toBe(47);
    expect(max).toBeGreaterThan(45);
  });

  it("I-TF-TRACE: changes recorded in the trace reflect the final before/after pairs for each type", () => {
    for (let i = 0; i < TYPES.length; i++) {
      const result = applyThinkingFramework(getFrameworkDefaults(), { regime: "VOLATILE" });
      for (const entry of result.trace) {
        for (const change of entry.changes) {
          expect(change.before).not.toBe(change.after);
          expect(typeof change.reason).toBe("string");
        }
      }
      expect(result.note.length).toBeGreaterThan(0);
      expect(result.regime).toBe("VOLATILE");
    }
  });

  it("I-TF-DEFAULT-NO-MUTATION: framework execution does not mutate the input profiles", () => {
    const input = getFrameworkDefaults();
    const snapshot = JSON.stringify(input);
    applyThinkingFramework(input, { regime: "BREAKOUT" });
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});

describe("getEffectiveWeights", () => {
  it("I-EFF-CUSTOM: custom profiles win over registry defaults and are returned verbatim", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TYPES),
        fc.record({
          trend: fc.integer({ min: 0, max: 60 }),
          momentum: fc.integer({ min: 0, max: 60 }),
          volatility: fc.integer({ min: 0, max: 60 }),
          volume: fc.integer({ min: 0, max: 60 }),
          structure: fc.integer({ min: 0, max: 60 }),
        }),
        (type, weights) => {
          const got = getEffectiveWeights(type, { [type]: { weights } });
          expect(got).toEqual(weights);
        },
      ),
    );
  });

  it("I-EFF-DEFAULT (PROOF-BY-EXHAUSTION over 4 types): without custom profiles the registry weights are returned", () => {
    for (const type of TYPES) {
      expect(getEffectiveWeights(type)).toEqual(TRADING_TYPES[type].weights);
      expect(getEffectiveWeights(type, {})).toEqual(TRADING_TYPES[type].weights);
    }
  });

  it("I-EFF-RANGE: effective weights are finite and in [0,60] for any sanitised config", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TYPES),
        fc.array(fc.oneof(fc.integer({ min: 0, max: 60 }), fc.constant(NaN), fc.constant(Infinity)), { minLength: 5, maxLength: 5 }),
        (type, raw) => {
          const sanitized = sanitizeStrategyConfig({
            typeProfiles: { [type]: { weights: { trend: raw[0], momentum: raw[1], volatility: raw[2], volume: raw[3], structure: raw[4] } } },
          });
          if (!sanitized.typeProfiles?.[type]) return;
          const got = getEffectiveWeights(type as TradingType, sanitized.typeProfiles);
          for (const v of Object.values(got)) {
            expect(Number.isFinite(v)).toBe(true);
            expect(v).toBeGreaterThanOrEqual(0);
            expect(v).toBeLessThanOrEqual(60);
          }
        },
      ),
    );
  });
});

describe("strategy config sanitisation", () => {
  it("I-CFG-IDEMPOTENT: sanitize(sanitize(x)) == sanitize(x)", () => {
    fc.assert(
      fc.property(
        fc.record(
          {
            minConfidence: fc.oneof(fc.integer({ min: -500, max: 500 }), fc.constant(NaN)),
            maxPositionSize: fc.oneof(fc.double({ min: -10, max: 100, noNaN: true }), fc.constant(NaN)),
            slippage: fc.oneof(fc.double({ min: -5, max: 50, noNaN: true }), fc.constant(Infinity)),
            maxDailyTrades: fc.oneof(fc.integer({ min: -100, max: 100 }), fc.constant(NaN)),
            engine: fc.constantFrom("confluence", "liquidityFlow", "bogus"),
            autoExecute: fc.boolean(),
          },
          { requiredKeys: [] },
        ),
        (raw) => {
          const once = sanitizeStrategyConfig(raw);
          const twice = sanitizeStrategyConfig(once);
          expect(twice).toEqual(once);
          expect(Number.isFinite(once.minConfidence)).toBe(true);
          expect(once.minConfidence).toBeGreaterThanOrEqual(20);
          expect(once.minConfidence).toBeLessThanOrEqual(98);
          expect(once.maxPositionSize).toBeGreaterThanOrEqual(0.1);
          expect(once.maxPositionSize).toBeLessThanOrEqual(20);
          expect(once.slippage).toBeGreaterThanOrEqual(0.01);
          expect(once.slippage).toBeLessThanOrEqual(5);
          expect(Number.isInteger(once.maxDailyTrades)).toBe(true);
          expect(once.maxDailyTrades).toBeGreaterThanOrEqual(1);
          expect(once.maxDailyTrades).toBeLessThanOrEqual(50);
          expect(["confluence", "liquidityFlow"]).toContain(once.engine);
        },
      ),
    );
  });

  it("I-CFG-PRESETS (PROOF-BY-EXHAUSTION over 3 presets): each preset round-trips through getPresetName", () => {
    for (const name of PRESET_ORDER) {
      expect(getPresetName(PRESETS[name])).toBe(name);
    }
    expect(getPresetName(DEFAULT_STRATEGY_CONFIG)).not.toBe("conservative");
  });

  it("I-CFG-SERIALIZE: serialization is stable and deterministic; summary mirrors sanitised values", () => {
    const cfg = sanitizeStrategyConfig({ minConfidence: 999, slippage: -1, maxDailyTrades: 999 });
    expect(serializeStrategyConfig(cfg)).toBe(serializeStrategyConfig(sanitizeStrategyConfig(cfg)));
    expect(strategyConfigKey(cfg)).toBe(strategyConfigKey(sanitizeStrategyConfig(cfg)));
    const summary = toActiveStrategySummary(cfg);
    expect(summary.minConfidence).toBe(cfg.minConfidence);
    expect(summary.maxPositionSize).toBe(cfg.maxPositionSize);
    expect(summary.label).toBe("Confluence V3");
  });
});
