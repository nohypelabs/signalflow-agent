/**
 * SoSoValue decommission invariants (wave-4 data migration).
 *
 * The SoSoValue client is replaced by local stubs: no network calls, no API key,
 * and every consumer receives typed empty/degraded data. These assertions make a
 * silent re-introduction of the old quota-bound client fail the suite.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sosovalue from '@/lib/sosovalue';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SoSoValue decommissioned', () => {
  it('flags the decommission and makes zero network calls for any data function', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(sosovalue.SOSOVALUE_DECOMMISSIONED).toBe(true);

    const results = await Promise.all([
      sosovalue.getCurrencies(),
      sosovalue.getMarketSnapshot('btc-id'),
      sosovalue.getKlines('btc-id'),
      sosovalue.getETFSummary(),
      sosovalue.getETFList('BTC'),
      sosovalue.getMacroEvents(),
      sosovalue.getMacroEventHistory('CPI'),
      sosovalue.getBTCTreasuries(),
      sosovalue.getBTCPurchaseHistory('MSTR'),
      sosovalue.getNewsHot(),
      sosovalue.getIndexSnapshot('ssimag7'),
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(results[0]).toEqual([]);
    expect(results[3]).toEqual([]);
    expect(results[10]).toMatchObject({ price: 0, change_pct_24h: 0, ytd: 0 });
  });

  it('returns a fully-finite neutral market snapshot (no NaN leaks into the engine)', async () => {
    const snap = await sosovalue.getMarketSnapshot('anything');
    for (const value of Object.values(snap)) {
      if (typeof value === 'number') expect(Number.isFinite(value)).toBe(true);
    }
    expect(snap).toMatchObject({ price: 0, change_pct_24h: 0, high_24h: 0, low_24h: 0 });
  });

  it('returns well-formed empty envelopes for news and purchase history', async () => {
    await expect(sosovalue.getNewsHot(2, 10)).resolves.toEqual({ list: [], page: 2, page_size: 10, total: 0 });
    await expect(sosovalue.getBTCPurchaseHistory('MSTR', 30)).resolves.toEqual([]);
  });
});
