/**
 * Historical bug class: signal engine produced chronic HOLD / no-trade signals on
 * healthy trends, under-triggered on moderate ADX regimes, used hardcoded 5% TP/SL
 * instead of ATR-based levels, and intermittently emitted NaN from fused factors.
 *
 * Commits covered: 021 (per-type weights & TP/SL tuning), 053 (relaxed V2 confluence
 * classification/regime detection), 055 (TP/SL from engine ATR levels, not 5%),
 * 083 (V3 fusion stability — SMC/micro factors must not poison the engine).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  classifySignal,
  applyCoverageGuardrail,
  passesFilter,
} from '@/lib/strategy/signal-engine-v2/score-engine';
import { detectRegime } from '@/lib/strategy/signal-engine-v2/regime-engine';
import { calculateTPSL } from '@/lib/strategy/signal-engine-v2/execution-plan-builder';
import { generateSignalsV2, type SignalV2 } from '@/lib/strategy/signal-engine-v2';
import type {
  ConfluenceFactor,
  ConfluenceResult,
  MarketRegime,
  SignalActionV2,
} from '@/lib/strategy/signal-engine-v2/types';
import { TRADING_TYPES, type TradingType } from '@/lib/types/trading-type';
import { mkSeries } from './helpers';

const LONG_ACTIONS: SignalActionV2[] = ['STRONG_LONG', 'LONG', 'WEAK_LONG'];
const SHORT_ACTIONS: SignalActionV2[] = ['STRONG_SHORT', 'SHORT', 'WEAK_SHORT'];

function factor(name: ConfluenceFactor['name'], score: number): ConfluenceFactor {
  return { name, score, weight: 0.2, detail: name, bullish: score > 50 };
}

function confluence(overrides: Partial<ConfluenceResult> = {}): ConfluenceResult {
  return {
    score: 50,
    factors: [],
    bullishCount: 0,
    bearishCount: 0,
    ...overrides,
  };
}

describe('calculateTPSL: volatility-adjusted levels, never hardcoded 5% (commits 021/055)', () => {
  it('places TP/SL on the correct side of entry for every action', () => {
    for (const action of [...LONG_ACTIONS, ...SHORT_ACTIONS]) {
      const plan = calculateTPSL(100, 2, action, 'TRENDING_UP');
      expect(plan.entry).toBe(100);
      if (LONG_ACTIONS.includes(action)) {
        expect(plan.takeProfit).toBeGreaterThan(plan.entry);
        expect(plan.stopLoss).toBeLessThan(plan.entry);
      } else {
        expect(plan.takeProfit).toBeLessThan(plan.entry);
        expect(plan.stopLoss).toBeGreaterThan(plan.entry);
      }
      expect(plan.takeProfit).toBeGreaterThan(0);
      expect(plan.stopLoss).toBeGreaterThan(0);
    }
  });

  it('HOLD uses a neutral bracket and explicit hold position size', () => {
    const plan = calculateTPSL(100, 2, 'HOLD', 'RANGING');
    expect(plan.takeProfit).toBeGreaterThan(plan.entry);
    expect(plan.stopLoss).toBeLessThan(plan.entry);
    expect(plan.positionSize).toContain('hold');
    expect(plan.orderType).toBe('Limit');
  });

  it('TP distance scales linearly with ATR percentage (regression for fixed 5%)', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 250_000, noNaN: true }),
        fc.double({ min: 0.1, max: 50, noNaN: true }),
        (price, atrPct) => {
          const atr = (atrPct / 100) * price;
          const plan = calculateTPSL(price, atr, 'LONG', 'TRENDING_UP');
          const tpPct = ((plan.takeProfit - plan.entry) / plan.entry) * 100;
          const slPct = ((plan.entry - plan.stopLoss) / plan.entry) * 100;
          expect(tpPct / atrPct).toBeCloseTo(3.0, 3);
          expect(slPct / atrPct).toBeCloseTo(1.2, 3);
          expect(Number.isFinite(plan.takeProfit)).toBe(true);
          expect(Number.isFinite(plan.stopLoss)).toBe(true);
        },
      ),
      { seed: 5500, numRuns: 100 },
    );
  });

  it('wider holding horizons get wider ATR targets (per-type multipliers)', () => {
    const types: TradingType[] = ['scalping', 'intraday', 'swing', 'position'];
    const plans = types.map((tradingType) => {
      const plan = calculateTPSL(100, 2, 'LONG', 'TRENDING_UP', tradingType);
      return (plan.takeProfit - plan.entry) / plan.entry;
    });
    for (let i = 1; i < plans.length; i++) {
      expect(plans[i]).toBeGreaterThan(plans[i - 1]);
    }
    expect(plans[3]).toBeGreaterThan(plans[0]);
  });

  it('ranging regimes tighten targets versus trending regimes for the same type', () => {
    const ranging = calculateTPSL(100, 2, 'LONG', 'RANGING', 'intraday');
    const trending = calculateTPSL(100, 2, 'LONG', 'TRENDING_UP', 'intraday');
    expect(trending.takeProfit - trending.entry).toBeGreaterThan(ranging.takeProfit - ranging.entry);
  });

  it('reports a risk/reward string consistent with its own levels', () => {
    const plan = calculateTPSL(100, 2.5, 'SHORT', 'TRENDING_DOWN', 'swing');
    const risk = Math.abs(plan.entry - plan.stopLoss);
    const reward = Math.abs(plan.takeProfit - plan.entry);
    const reported = parseFloat(plan.riskReward.split(':')[0]);
    expect(reported).toBeCloseTo(Number((reward / risk).toFixed(2)), 2);
  });

  it('degenerate ATR (zero) stays finite and non-throwing', () => {
    const plan = calculateTPSL(100, 0, 'LONG', 'RANGING');
    expect(Number.isFinite(plan.takeProfit)).toBe(true);
    expect(Number.isFinite(plan.stopLoss)).toBe(true);
    expect(plan.riskReward).toContain(':1');
  });

  it('trading type configs drive the multipliers (no orphaned hardcoded levels)', () => {
    const plan = calculateTPSL(100, 1, 'LONG', 'TRENDING_UP', 'scalping');
    const expected = TRADING_TYPES.scalping.tpMultiplier.max;
    expect(((plan.takeProfit - plan.entry) / plan.entry) * 100).toBeCloseTo(expected, 6);
  });
});

describe('classifySignal: relaxed but conflict-aware (commit 053)', () => {
  it('produces STRONG tiers only with broad agreement and no conflict', () => {
    const strongBull = confluence({
      score: 80,
      factors: [
        factor('TREND', 90),
        factor('MOMENTUM', 80),
        factor('VOLATILITY', 70),
        factor('VOLUME', 80),
        factor('STRUCTURE', 85),
      ],
      bullishCount: 5,
      bearishCount: 0,
    });
    expect(classifySignal(strongBull)).toBe('STRONG_LONG');

    const conflicting = confluence({
      score: 80,
      factors: [
        factor('TREND', 90),
        factor('MOMENTUM', 20),
        factor('VOLATILITY', 70),
        factor('VOLUME', 80),
        factor('STRUCTURE', 85),
      ],
      bullishCount: 4,
      bearishCount: 1,
    });
    // Conflicting strong factors downgrade the tier instead of producing a
    // decisive LONG (pre-fix classifier fired LONG on score alone).
    expect(classifySignal(conflicting)).not.toBe('LONG');
    expect(classifySignal(conflicting)).toBe('WEAK_LONG');
  });

  it('returns HOLD in the neutral band instead of inventing a direction', () => {
    expect(classifySignal(confluence({ score: 50, bullishCount: 1, bearishCount: 1 }))).toBe('HOLD');
    expect(classifySignal(confluence({ score: 47, bullishCount: 1, bearishCount: 0 }))).toBe('HOLD');
  });

  it('fires WEAK tiers on a genuine two-factor bias (anti chronic-HOLD)', () => {
    const weakBull = confluence({
      score: 57,
      factors: [factor('TREND', 62), factor('MOMENTUM', 61), factor('VOLUME', 45)],
      bullishCount: 2,
      bearishCount: 0,
    });
    expect(classifySignal(weakBull)).toBe('WEAK_LONG');
  });

  it('property: classification is deterministic and never contradicts strong factors', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 6 }),
        fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 5, maxLength: 5 }),
        (score, bullishCount, bearishCount, scores) => {
          const c = confluence({
            score,
            factors: scores.map((s, i) =>
              factor((['TREND', 'MOMENTUM', 'VOLATILITY', 'VOLUME', 'STRUCTURE'] as const)[i], s),
            ),
            bullishCount,
            bearishCount,
          });
          const action = classifySignal(c);
          // determinism
          expect(classifySignal(c)).toBe(action);
          // conflict guard: a factor >65 and a factor <35 must not yield a directional
          // LONG/SHORT classification stronger than WEAK unless one side dominates.
          const strongBull = scores.filter((s) => s > 65).length;
          const strongBear = scores.filter((s) => s < 35).length;
          if (strongBull > 0 && strongBear > 0 && action === 'STRONG_LONG') {
            expect(strongBull).toBeGreaterThan(strongBear);
          }
        },
      ),
      { seed: 5300, numRuns: 200 },
    );
  });

  it('cancelGuardrail only upgrades genuine HOLDs', () => {
    const weak = classifySignal(
      confluence({
        score: 58,
        factors: [factor('TREND', 62), factor('MOMENTUM', 63)],
        bullishCount: 2,
        bearishCount: 0,
      }),
    );
    // Non-HOLD actions pass through untouched.
    if (weak !== 'HOLD') expect(applyCoverageGuardrail(confluence({ score: 58, bullishCount: 2 }), weak)).toBe(weak);
    expect(applyCoverageGuardrail(confluence({ score: 58, bullishCount: 2, bearishCount: 0 }), 'HOLD')).toBe('WEAK_LONG');
    expect(applyCoverageGuardrail(confluence({ score: 52, bullishCount: 1, bearishCount: 0 }), 'HOLD')).toBe('HOLD');
    expect(applyCoverageGuardrail(confluence({ score: 42, bullishCount: 0, bearishCount: 2 }), 'HOLD')).toBe('WEAK_SHORT');
  });

  it('passesFilter enforces multi-factor agreement per tier', () => {
    expect(passesFilter(confluence({ bullishCount: 4, bearishCount: 0 }), 'STRONG_LONG')).toBe(true);
    expect(passesFilter(confluence({ bullishCount: 2, bearishCount: 2 }), 'STRONG_LONG')).toBe(false);
    expect(passesFilter(confluence({ bullishCount: 3, bearishCount: 1 }), 'LONG')).toBe(true);
    expect(passesFilter(confluence({ bullishCount: 2, bearishCount: 1 }), 'LONG')).toBe(false);
    expect(passesFilter(confluence({ bearishCount: 3, bullishCount: 1 }), 'SHORT')).toBe(true);
    expect(passesFilter(confluence({ bullishCount: 1, bearishCount: 0 }), 'WEAK_LONG')).toBe(false);
    expect(passesFilter(confluence({ score: 50 }), 'HOLD')).toBe(true);
  });
});

describe('detectRegime: moderate ADX trends are not misclassified as RANGING (commit 053)', () => {
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i * 0.5);
  const highs = closes.map((c) => c + 0.5);
  const lows = closes.map((c) => c - 0.5);
  const flatEmas = { ema20: 100, ema50: 100, ema200: 100 };

  it('classifies ADX 22 with partial EMA alignment as TRENDING_UP', () => {
    const regime = detectRegime(
      closes,
      highs,
      lows,
      22,
      2,
      1,
      1,
      105, // ema20 above ema50 → partial bull alignment
      104,
      90,
    );
    expect(regime).toBe('TRENDING_UP');
  });

  it('classifies weak-ADX price-above-EMA200 as trend continuation', () => {
    const regime = detectRegime(closes, highs, lows, 19, 2, 1, 1, 100, 100, 90);
    expect(regime).toBe('TRENDING_UP');
  });

  it('classifies strong-ADX full bear stack as TRENDING_DOWN', () => {
    const down = Array.from({ length: 30 }, (_, i) => 120 - i * 0.5);
    const regime = detectRegime(down, down.map((c) => c + 0.5), down.map((c) => c - 0.5), 30, 2, 1, 1, 100, 105, 110);
    expect(regime).toBe('TRENDING_DOWN');
  });

  it('volatility expansion without trend yields VOLATILE', () => {
    const regime = detectRegime(closes, highs, lows, 15, 9, 2, 1, ...Object.values(flatEmas) as [number, number, number]);
    expect(regime).toBe('VOLATILE');
  });

  it('fallback is RANGING', () => {
    const regime = detectRegime(closes, highs, lows, 12, 2, 1, 1, ...Object.values(flatEmas) as [number, number, number]);
    expect(regime).toBe('RANGING');
  });

  it('property: always returns one of the five documented regimes', () => {
    const regimes: MarketRegime[] = ['TRENDING_UP', 'TRENDING_DOWN', 'RANGING', 'VOLATILE', 'BREAKOUT'];
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: 1, max: 1000, noNaN: true }), { minLength: 25, maxLength: 30 }),
        fc.double({ min: 0, max: 60, noNaN: true }),
        fc.double({ min: 0.1, max: 12, noNaN: true }),
        (series, adxVal, atrVal) => {
          const len = series.length;
          const regime = detectRegime(
            series,
            series.map((c) => c * 1.01),
            series.map((c) => c * 0.99),
            adxVal,
            3,
            atrVal,
            atrVal,
            series[len - 1],
            series[len - 2] ?? series[len - 1],
            series[len - 3] ?? series[len - 1],
          );
          expect(regimes).toContain(regime);
        },
      ),
      { seed: 5301, numRuns: 100 },
    );
  });
});

describe('generateSignalsV2: non-hardcoded pairs + NaN-free execution (commits 027/053/055/083)', () => {
  it('generates a signal for an arbitrary, non-hardcoded pair', () => {
    const klines = mkSeries(250, { drift: 0.0015, volatility: 0.004, seed: 7 });
    const signals = generateSignalsV2({
      pairs: ['XLM/USDC'],
      klinesMap: new Map([['XLM', klines]]),
    });
    expect(signals).toHaveLength(1);
    expect(signals[0].pair).toBe('XLM/USDC');
  });

  it('skips pairs without enough market data instead of throwing', () => {
    expect(
      generateSignalsV2({ pairs: ['BTC/USDC', 'MISSING/USDC'], klinesMap: new Map() }),
    ).toEqual([]);
    const shortSeries = mkSeries(40, { seed: 1 });
    expect(
      generateSignalsV2({ pairs: ['BTC/USDC'], klinesMap: new Map([['BTC', shortSeries]]) }),
    ).toEqual([]);
  });

  it('is deterministic for identical inputs (excluding the timestamped id)', () => {
    const klines = mkSeries(250, { drift: 0.001, volatility: 0.006, seed: 11 });
    const makeInput = () => ({ pairs: ['BTC/USDC'], klinesMap: new Map([['BTC', klines]]) });
    const pick = (s: SignalV2) => ({
      action: s.action,
      confidence: s.confidence,
      confluence: s.confluence,
      regime: s.regime,
      factors: s.factors.map((f) => ({ name: f.name, score: f.score })),
      execution: s.execution,
    });
    const first = generateSignalsV2(makeInput());
    const second = generateSignalsV2(makeInput());
    expect(first.length).toBe(1);
    expect(pick(first[0])).toEqual(pick(second[0]));
  });

  it('property: emitted signals are internally consistent and NaN-free', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), (seed) => {
        const klines = mkSeries(250, { drift: 0.0008, volatility: 0.008, seed });
        const signals = generateSignalsV2({
          pairs: ['ETH/USDC'],
          klinesMap: new Map([['ETH', klines]]),
          tradingType: (['scalping', 'intraday', 'swing', 'position'] as const)[seed % 4],
        });
        if (signals.length === 0) return;
        const s = signals[0];
        expect(Number.isFinite(s.confidence)).toBe(true);
        expect(s.confidence).toBeGreaterThanOrEqual(0);
        expect(s.confidence).toBeLessThanOrEqual(100);
        expect(Number.isFinite(s.confluence)).toBe(true);
        expect(s.price).toBeGreaterThan(0);
        expect(Number.isFinite(s.change24h)).toBe(true);
        for (const f of s.factors) {
          expect(Number.isFinite(f.score)).toBe(true);
          expect(f.score).toBeGreaterThanOrEqual(0);
          expect(f.score).toBeLessThanOrEqual(100);
          expect(Number.isFinite(f.weight)).toBe(true);
        }
        const { entry, takeProfit, stopLoss } = s.execution;
        expect(Number.isFinite(entry)).toBe(true);
        expect(Number.isFinite(takeProfit)).toBe(true);
        expect(Number.isFinite(stopLoss)).toBe(true);
        if (LONG_ACTIONS.includes(s.action)) {
          expect(takeProfit).toBeGreaterThan(entry);
          expect(stopLoss).toBeLessThan(entry);
        } else if (SHORT_ACTIONS.includes(s.action)) {
          expect(takeProfit).toBeLessThan(entry);
          expect(stopLoss).toBeGreaterThan(entry);
        } else {
          // HOLD keeps a neutral ATR bracket instead of NaN levels.
          expect(takeProfit).toBeGreaterThan(entry);
          expect(stopLoss).toBeLessThan(entry);
        }
        expect(s.reasoning.length).toBeGreaterThan(0);
      }),
      { seed: 5302, numRuns: 12 },
    );
  });

  it('trading type is propagated and changes the execution plan width', () => {
    const klines = mkSeries(250, { drift: 0.002, volatility: 0.003, seed: 21 });
    const types: TradingType[] = ['scalping', 'position'];
    const signals = types.map((tradingType) =>
      generateSignalsV2({
        pairs: ['BTC/USDC'],
        klinesMap: new Map([['BTC', klines]]),
        tradingType,
      }),
    );
    if (signals[0].length && signals[1].length) {
      expect(signals[0][0].tradingType).toBe('scalping');
      expect(signals[1][0].tradingType).toBe('position');
      const width = (s: SignalV2) =>
        Math.abs(s.execution.takeProfit - s.execution.entry) / s.execution.entry;
      expect(width(signals[1][0])).toBeGreaterThan(width(signals[0][0]));
    }
  });
});
