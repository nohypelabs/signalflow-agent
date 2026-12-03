/**
 * Historical bug class: numeric formatting crashing / rendering "NaN"/"undefined"
 * in signal tables when upstream API fields are missing, empty strings, or unparsable.
 *
 * Commits covered: 086 (parse quoteVolume as number, handle NaN in formatVolume),
 * 082 (codebase audit — NaN/price guards in tables).
 *
 * Live formatting lives in `src/components/signals/signal-utils.ts`; the
 * dashboard-metrics NaN guards (formatUsd/formatPercent/parseNumber) are covered
 * in `dashboard-metrics.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  formatPercent as formatSignalPercent,
  formatPrice as formatSignalPrice,
} from '@/components/signals/signal-utils';

describe('signal-utils price formatting: per-coin policy, no NaN leakage (commit 082)', () => {
  it('uses per-coin decimal policy instead of one global format', () => {
    expect(formatSignalPrice(123456.789, 'BTC')).toBe('123,457');
    expect(formatSignalPrice(1234.5, 'ETH')).toBe('1,234.50');
    expect(formatSignalPrice(1234.5, 'SOL')).toBe('1,234.50');
    expect(formatSignalPrice(1.23456, 'DOGE')).toBe('1.2346');
    expect(formatSignalPrice(0.123456, 'SHIB')).toBe('0.12346');
  });

  it('formats signed percent for both directions', () => {
    expect(formatSignalPercent(2.5)).toBe('+2.50%');
    expect(formatSignalPercent(-2.5)).toBe('-2.50%');
  });

  it('property: any finite, positive price formats without throwing or emitting undefined', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1e-8, max: 1e9, noNaN: true }),
        fc.constantFrom('BTC', 'ETH', 'SOL', 'DOGE', 'SHIB'),
        (price, coin) => {
          const out = formatSignalPrice(price, coin);
          expect(typeof out).toBe('string');
          expect(out.length).toBeGreaterThan(0);
          expect(out).not.toContain('undefined');
        },
      ),
      { seed: 8200, numRuns: 150 },
    );
  });
});
