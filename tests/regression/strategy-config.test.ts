/**
 * Historical bug class: strategy/type configuration accepted out-of-range values,
 * lost custom Thinking-Framework profiles, or silently changed defaults between
 * releases (per-type tuning regressions).
 *
 * Commits covered: 021 (per-type weight + TP/SL tuning), 053 (relaxed V2 confluence
 * engine — lower min-confidence gates), 094 (V3 default config).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_STRATEGY_CONFIG,
  LIQUIDITY_FLOW_STRATEGY_CONFIG,
  PRESETS,
  STRATEGY_CONFIG_STORAGE_KEY,
  deserializeStrategyConfig,
  getPresetName,
  sanitizeStrategyConfig,
  serializeStrategyConfig,
  strategyConfigKey,
  toActiveStrategySummary,
} from '@/lib/strategy/config';
import {
  TRADING_TYPES,
  getRecommendedType,
} from '@/lib/types/trading-type';

describe('sanitizeStrategyConfig: clamps hostile persisted config (commits 021/053)', () => {
  it('clamps every numeric knob into its documented range', () => {
    const sanitized = sanitizeStrategyConfig({
      engine: 'confluence',
      etfFlow: 500,
      sentiment: -20,
      macro: Number.NaN,
      momentum: 'abc',
      treasury: 55,
      minConfidence: -5,
      maxPositionSize: 999,
      autoExecute: true,
      slippage: 99,
      maxDailyTrades: 1_000,
    });
    expect(sanitized.etfFlow).toBe(100);
    expect(sanitized.sentiment).toBe(0);
    expect(sanitized.macro).toBe(DEFAULT_STRATEGY_CONFIG.macro);
    expect(sanitized.momentum).toBe(DEFAULT_STRATEGY_CONFIG.momentum);
    expect(sanitized.treasury).toBe(55);
    expect(sanitized.minConfidence).toBe(20);
    expect(sanitized.maxPositionSize).toBe(20);
    expect(sanitized.slippage).toBe(5);
    expect(sanitized.maxDailyTrades).toBe(50);
  });

  it('keeps V3 defaults when given garbage / null', () => {
    for (const garbage of [null, undefined, 42, 'x', [], { minConfidence: Number.NaN }]) {
      const sanitized = sanitizeStrategyConfig(garbage);
      expect(sanitized.engine).toBe('confluence');
      expect(sanitized.minConfidence).toBe(DEFAULT_STRATEGY_CONFIG.minConfidence);
      expect(sanitized.maxPositionSize).toBe(DEFAULT_STRATEGY_CONFIG.maxPositionSize);
    }
  });

  it('uses the liquidity-flow base when that engine is selected', () => {
    const sanitized = sanitizeStrategyConfig({ engine: 'liquidityFlow' });
    expect(sanitized.engine).toBe('liquidityFlow');
    expect(sanitized.minConfidence).toBe(LIQUIDITY_FLOW_STRATEGY_CONFIG.minConfidence);
    expect(sanitized.momentum).toBe(LIQUIDITY_FLOW_STRATEGY_CONFIG.momentum);
  });

  it('clamps custom type-profile weights and drops malformed profiles', () => {
    const sanitized = sanitizeStrategyConfig({
      typeProfiles: {
        scalping: { weights: { trend: 999, momentum: 40, volatility: 25, volume: 20, structure: 5 } },
        intraday: { weights: 'nope' },
        swing: {},
        position: null,
      },
    });
    expect(sanitized.typeProfiles?.scalping?.weights.trend).toBe(60);
    expect(sanitized.typeProfiles?.scalping?.weights.momentum).toBe(40);
    expect(sanitized.typeProfiles?.intraday).toBeUndefined();
    expect(sanitized.typeProfiles?.swing).toBeUndefined();
    expect(sanitized.typeProfiles?.position).toBeUndefined();
    expect(sanitizeStrategyConfig({ typeProfiles: {} }).typeProfiles).toBeUndefined();
  });
});

describe('serialize / deserialize round-trip (cache key stability, commit 094)', () => {
  it('serialization is stable and deserialization is idempotent', () => {
    const raw = serializeStrategyConfig(PRESETS.balanced);
    expect(serializeStrategyConfig(deserializeStrategyConfig(raw))).toBe(raw);
    expect(strategyConfigKey(deserializeStrategyConfig(raw))).toBe(raw);
  });

  it('falls back to defaults for null / malformed JSON', () => {
    expect(deserializeStrategyConfig(null)).toEqual(DEFAULT_STRATEGY_CONFIG);
    expect(deserializeStrategyConfig('{not json')).toEqual(DEFAULT_STRATEGY_CONFIG);
    expect(deserializeStrategyConfig('{"minConfidence":999}').minConfidence).toBe(98);
  });
});

describe('presets: risk ladder is monotonic (commit 021)', () => {
  it('confidence gates tighten and position size loosens with risk', () => {
    expect(PRESETS.conservative.minConfidence).toBeGreaterThan(PRESETS.balanced.minConfidence);
    expect(PRESETS.balanced.minConfidence).toBeGreaterThan(PRESETS.aggressive.minConfidence);
    expect(PRESETS.conservative.maxPositionSize).toBeLessThan(PRESETS.balanced.maxPositionSize);
    expect(PRESETS.balanced.maxPositionSize).toBeLessThan(PRESETS.aggressive.maxPositionSize);
    expect(PRESETS.conservative.maxDailyTrades).toBeLessThan(PRESETS.balanced.maxDailyTrades);
    expect(PRESETS.balanced.maxDailyTrades).toBeLessThan(PRESETS.aggressive.maxDailyTrades);
  });

  it('detects a known preset by value and returns null for custom configs', () => {
    expect(getPresetName(PRESETS.conservative)).toBe('conservative');
    expect(getPresetName({ ...PRESETS.balanced, minConfidence: 61 })).toBeNull();
  });

  it('active summary label distinguishes legacy engine', () => {
    expect(toActiveStrategySummary(DEFAULT_STRATEGY_CONFIG).label).toBe('Confluence V3');
    expect(toActiveStrategySummary(LIQUIDITY_FLOW_STRATEGY_CONFIG).label).toContain('Liquidity Flow');
  });

  it('property: sanitize is idempotent (persisted config never drifts on reload)', () => {
    fc.assert(
      fc.property(
        fc.record({
          minConfidence: fc.double({ noNaN: true }),
          maxPositionSize: fc.double({ noNaN: true }),
          slippage: fc.double({ noNaN: true }),
          maxDailyTrades: fc.integer(),
          autoExecute: fc.boolean(),
        }),
        (input) => {
          const once = sanitizeStrategyConfig(input);
          const twice = sanitizeStrategyConfig(JSON.parse(serializeStrategyConfig(once)));
          expect(twice).toEqual(once);
        },
      ),
      { seed: 5353, numRuns: 100 },
    );
  });
});

describe('trading type registry: per-type tuning invariants (commit 021)', () => {
  it('factor weights sum to 100 for every type', () => {
    for (const type of Object.values(TRADING_TYPES)) {
      const total = Object.values(type.weights).reduce((sum, w) => sum + w, 0);
      expect(total).toBe(100);
    }
  });

  it('min confidence increases and leverage decreases with the holding horizon', () => {
    expect(TRADING_TYPES.scalping.minConfidence).toBeLessThan(TRADING_TYPES.intraday.minConfidence);
    expect(TRADING_TYPES.intraday.minConfidence).toBeLessThan(TRADING_TYPES.swing.minConfidence);
    expect(TRADING_TYPES.swing.minConfidence).toBeLessThan(TRADING_TYPES.position.minConfidence);

    expect(TRADING_TYPES.scalping.maxLeverage).toBeGreaterThan(TRADING_TYPES.intraday.maxLeverage);
    expect(TRADING_TYPES.intraday.maxLeverage).toBeGreaterThan(TRADING_TYPES.swing.maxLeverage);
    expect(TRADING_TYPES.swing.maxLeverage).toBeGreaterThan(TRADING_TYPES.position.maxLeverage);
  });

  it('TP/SL ATR multiplier windows are ordered and valid', () => {
    const ordered = ['scalping', 'intraday', 'swing', 'position'] as const;
    for (let i = 0; i < ordered.length; i++) {
      const type = TRADING_TYPES[ordered[i]];
      expect(type.tpMultiplier.min).toBeGreaterThan(0);
      expect(type.tpMultiplier.min).toBeLessThanOrEqual(type.tpMultiplier.max);
      expect(type.slMultiplier.min).toBeGreaterThan(0);
      expect(type.slMultiplier.min).toBeLessThanOrEqual(type.slMultiplier.max);
      if (i > 0) {
        const prev = TRADING_TYPES[ordered[i - 1]];
        expect(type.tpMultiplier.min).toBeGreaterThan(prev.tpMultiplier.min);
        expect(type.slMultiplier.min).toBeGreaterThan(prev.slMultiplier.min);
      }
    }
  });

  it('regime recommendation mapping is exhaustive and deterministic', () => {
    expect(getRecommendedType('TRENDING_UP')).toBe('swing');
    expect(getRecommendedType('TRENDING_DOWN')).toBe('swing');
    expect(getRecommendedType('RANGING')).toBe('scalping');
    expect(getRecommendedType('VOLATILE')).toBe('intraday');
    expect(getRecommendedType('BREAKOUT')).toBe('intraday');
    expect(getRecommendedType('UNKNOWN')).toBe('intraday');
  });

  it('exposes a stable localStorage key', () => {
    expect(STRATEGY_CONFIG_STORAGE_KEY).toBe('signalflow-strategy-config');
  });
});
