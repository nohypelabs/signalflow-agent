import { describe, expect, it } from 'vitest';
import { sma, rsi, atr } from '@/lib/strategy/indicators';

describe('test harness smoke', () => {
  it('resolves the @ alias and runs pure strategy code', () => {
    const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
    const s = sma(closes, 5);
    expect(s[0]).toBeNaN();
    expect(s[4]).toBe(102);
    expect(s.at(-1)).toBe(127);
  });

  it('rsi is finite and bounded for a monotone series', () => {
    const closes = Array.from({ length: 40 }, (_, i) => 100 + i);
    const values = rsi(closes, 14).filter((v) => !Number.isNaN(v));
    expect(values.length).toBeGreaterThan(0);
    for (const v of values) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });

  it('atr seed value equals mean true range', () => {
    const n = 20;
    const highs = Array.from({ length: n }, (_, i) => 101 + i);
    const lows = Array.from({ length: n }, (_, i) => 99 + i);
    const closes = Array.from({ length: n }, (_, i) => 100 + i);
    const a = atr(highs, lows, closes, 14);
    const seed = a[13];
    expect(seed).toBeCloseTo(2, 10);
  });
});
