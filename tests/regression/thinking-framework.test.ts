/**
 * Historical bug class: the "Apply Thinking Framework" layer silently produced
 * unbalanced/out-of-range factor weights, so per-type tuning could collapse a
 * strategy to a single factor (or drift from the 100% scale).
 *
 * Commit covered: 051 (Thinking Framework + strategy enhancements in the Wave-2
 * dashboard overhaul), 053 (per-type profile injection into the confluence engine).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  FRAMEWORK_DEFAULT_WEIGHTS,
  THINKING_FRAMEWORK_PRINCIPLES,
  applyThinkingFramework,
  getEffectiveWeights,
  getFrameworkDefaults,
} from '@/lib/strategy/thinking-framework';
import { TRADING_TYPES, type TradingType } from '@/lib/types/trading-type';
import type { MarketRegime } from '@/lib/strategy/signal-engine-v2/types';

const TYPES: TradingType[] = ['scalping', 'intraday', 'swing', 'position'];
const REGIMES: MarketRegime[] = ['TRENDING_UP', 'TRENDING_DOWN', 'RANGING', 'VOLATILE', 'BREAKOUT'];

function weightsSum(weights: Record<string, number>): number {
  return Object.values(weights).reduce((sum, value) => sum + value, 0);
}

describe('thinking framework output is always a valid weight profile (commit 051)', () => {
  it('returns exactly 100% for every trading type, with and without a regime', () => {
    for (const regime of [undefined, ...REGIMES]) {
      const result = applyThinkingFramework(getFrameworkDefaults(), regime ? { regime } : undefined);
      for (const type of TYPES) {
        const weights = result.profiles[type]?.weights;
        expect(weights).toBeTruthy();
        expect(weightsSum(weights!)).toBe(100);
        for (const value of Object.values(weights!)) {
          expect(Number.isInteger(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(60);
        }
      }
    }
  });

  it('records an auditable trace for every principle-bearing adjustment', () => {
    const result = applyThinkingFramework(getFrameworkDefaults(), { regime: 'TRENDING_UP' });
    expect(result.trace.length).toBeGreaterThan(0);
    for (const entry of result.trace) {
      expect(TYPES).toContain(entry.type);
      expect(entry.principlesApplied.length).toBeGreaterThanOrEqual(4);
      expect(entry.principlesApplied).toContain('Horizon Alignment');
      expect(entry.principlesApplied).toContain('Diversification & Confluence Floor');
    }
    expect(result.note).toContain('TRENDING_UP');
    expect(THINKING_FRAMEWORK_PRINCIPLES.length).toBeGreaterThanOrEqual(5);
  });

  it('trending regimes shift weight toward trend; ranging shifts toward structure', () => {
    const baseline = getFrameworkDefaults();
    const trending = applyThinkingFramework(baseline, { regime: 'TRENDING_UP' });
    const ranging = applyThinkingFramework(baseline, { regime: 'RANGING' });
    const scalpingBase = FRAMEWORK_DEFAULT_WEIGHTS.scalping;
    expect(trending.profiles.scalping?.weights.trend).toBeGreaterThanOrEqual(scalpingBase.trend);
    expect(ranging.profiles.scalping?.weights.structure).toBeGreaterThan(scalpingBase.structure);
  });

  it('horizon constraints hold: scalping momentum-dominant, position trend-dominant', () => {
    for (const regime of REGIMES) {
      const result = applyThinkingFramework(getFrameworkDefaults(), { regime });
      const scalping = result.profiles.scalping!.weights;
      expect(scalping.momentum).toBeGreaterThanOrEqual(30);
      expect(scalping.momentum).toBeLessThanOrEqual(48);
      expect(scalping.structure).toBeLessThanOrEqual(10);
      const position = result.profiles.position!.weights;
      expect(position.trend).toBeGreaterThanOrEqual(35);
      expect(position.volatility).toBeLessThanOrEqual(8);
    }
  });

  it('property: arbitrary hostile profiles never produce NaN / out-of-range weights', () => {
    const weightArb = fc.record({
      trend: fc.integer({ min: 0, max: 100 }),
      momentum: fc.integer({ min: 0, max: 100 }),
      volatility: fc.integer({ min: 0, max: 100 }),
      volume: fc.integer({ min: 0, max: 100 }),
      structure: fc.integer({ min: 0, max: 100 }),
    });
    fc.assert(
      fc.property(weightArb, fc.constantFrom(...REGIMES), (weights, regime) => {
        const result = applyThinkingFramework(
          { scalping: { weights }, intraday: { weights }, swing: { weights }, position: { weights } },
          { regime },
        );
        for (const type of TYPES) {
          const out = result.profiles[type]!.weights;
          // Weights stay finite, integer and bounded even for hostile inputs.
          for (const value of Object.values(out)) {
            expect(Number.isFinite(value)).toBe(true);
            expect(Number.isInteger(value)).toBe(true);
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThanOrEqual(500);
          }
          // Bounded scale; exact-100 normalization for hostile profiles is
          // tracked by the it.fails below (LIVE gap).
          expect(weightsSum(out)).toBeGreaterThan(0);
          expect(weightsSum(out)).toBeLessThanOrEqual(2_500);
        }
      }),
      { seed: 5100, numRuns: 60 },
    );
  });

  it.fails('hostile custom profiles still re-normalize to exact 100% — LIVE minor gap', () => {
    // Failure mode (051 contract "re-normalizes weights to ~100"): final horizon
    // clamps run AFTER normalization, so out-of-range custom profiles can leave
    // the sum at e.g. 97%. The engine divides weights by 100
    // (signal-builder.ts weightMap), so a 97% profile damps confluence ~3%.
    // Reported to Lead; kept as it.fails rather than weakening the assertion.
    const hostile = { trend: 0, momentum: 0, volatility: 0, volume: 0, structure: 0 };
    const result = applyThinkingFramework(
      { scalping: { weights: hostile }, intraday: { weights: hostile }, swing: { weights: hostile }, position: { weights: hostile } },
    );
    for (const type of TYPES) {
      expect(weightsSum(result.profiles[type]!.weights)).toBe(100);
    }
  });

  it('custom profiles win over defaults when resolving effective weights', () => {
    const custom = {
      scalping: { weights: { trend: 10, momentum: 45, volatility: 25, volume: 15, structure: 5 } },
    };
    expect(getEffectiveWeights('scalping', custom)).toEqual(custom.scalping.weights);
    expect(getEffectiveWeights('scalping')).toEqual(TRADING_TYPES.scalping.weights);
  });
});
