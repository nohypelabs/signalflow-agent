/**
 * Historical bug class: chart / signal panels broke or showed no data when the
 * selected pair was not a hardcoded pair (XLM, etc.), because pair <-> SoDEX
 * symbol conversion was hardcoded or wrong.
 *
 * Commits covered: 027 (chart not updating for non-hardcoded pairs),
 * 033 (pair derivation from context), 109 / 115 (pair matching fallback),
 * 026 (pair sync when parent changes selection).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  pairToSodexSymbol,
  sodexSymbolToBase,
  SUPPORTED_SIGNAL_PAIRS,
} from '@/lib/pair-map';

describe('pairToSodexSymbol: non-hardcoded pairs must still resolve (commit 027)', () => {
  it('maps supported pairs to the vBASE_vUSDC ticker', () => {
    expect(pairToSodexSymbol('BTC/USDC')).toBe('vBTC_vUSDC');
    expect(pairToSodexSymbol('ETH/USDC')).toBe('vETH_vUSDC');
    expect(pairToSodexSymbol('XLM/USDC')).toBe('vXLM_vUSDC');
  });

  it('falls back to the dynamic vBASE_vUSDC convention for unknown bases', () => {
    expect(pairToSodexSymbol('PEPE/USDC')).toBe('vPEPE_vUSDC');
    expect(pairToSodexSymbol('ARB/USDT')).toBe('vARB_vUSDC');
  });

  it('is idempotent for already-SoDEX symbols and tolerant of casing', () => {
    expect(pairToSodexSymbol('vXLM_vUSDC')).toBe('vXLM_vUSDC');
    expect(pairToSodexSymbol('btc/usdc')).toBe('vBTC_vUSDC');
    expect(pairToSodexSymbol('vBTC/usdc')).toBe('vBTC_vUSDC');
  });

  it('round-trips every supported pair through symbol conversion', () => {
    for (const pair of SUPPORTED_SIGNAL_PAIRS) {
      const symbol = pairToSodexSymbol(pair);
      expect(sodexSymbolToBase(symbol)).toBe(pair.split('/')[0]);
      expect(symbol).toMatch(/^v[A-Z0-9]+_vUSDC$/);
    }
  });

  it('property: any pair-shaped input yields a valid SoDEX symbol or a v-prefixed fallback', () => {
    // Uppercase base letters only: pairToSodexSymbol strips a lowercase 'v' prefix
    // (already-a-SoDEX-symbol detection), so a lone 'v' base is a degenerate input.
    const baseArb = fc.stringMatching(/^[A-Z][A-Za-z0-9]{0,9}$/);
    fc.assert(
      fc.property(baseArb, fc.constantFrom('/USDC', '/USDT', ''), (base, quote) => {
        const symbol = pairToSodexSymbol(`${base}${quote}`);
        expect(symbol).toMatch(/^v[A-Za-z0-9]+_vUSDC$/);
        expect(pairToSodexSymbol(symbol)).toBe(symbol);
      }),
      { seed: 2700, numRuns: 150 },
    );
  });

  it('sodexSymbolToBase leaves non-matching symbols unchanged', () => {
    expect(sodexSymbolToBase('BTC/USDC')).toBe('BTC/USDC');
    expect(sodexSymbolToBase('vBTC_vUSDC')).toBe('BTC');
  });
});
