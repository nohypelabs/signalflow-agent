/**
 * Historical bug class: SoSoValue rate-limit storms (quota burn) and hard failures
 * when the monthly quota ran out, plus the wrong index ticker in the indices module.
 *
 * Commits covered: 000 (correct index ticker/path for the indices module),
 * 015/097 (parallel integration + bounded concurrency/retry),
 * 105 (smart TTL caching + stale fallback to preserve monthly quota).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sosoResponse } from './helpers';

type SosoModule = typeof import('@/lib/sosovalue');

const savedKey = process.env.SOSOVALUE_API_KEY;

beforeEach(() => {
  process.env.SOSOVALUE_API_KEY = 'test-key';
  vi.resetModules();
});

afterEach(() => {
  process.env.SOSOVALUE_API_KEY = savedKey;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function load(): Promise<SosoModule> {
  return import('@/lib/sosovalue');
}

describe('sosoFetch caching: TTL by data class (commit 105)', () => {
  it('caches news for 30 minutes and refetches after TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const sosovalue = await load();
    const payload = { list: [], page: 1, page_size: 20, total: 0 };
    const fetchMock = vi.fn(async () => sosoResponse(payload));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sosovalue.getNewsHot()).resolves.toEqual(payload);
    await sosovalue.getNewsHot();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 29:59 still fresh
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1_000);
    await sosovalue.getNewsHot();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // past TTL
    await vi.advanceTimersByTimeAsync(2_000);
    await sosovalue.getNewsHot();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives ETF data a 2h TTL and macro data a 4h TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const sosovalue = await load();
    const fetchMock = vi.fn(async () => sosoResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    await sosovalue.getETFSummary();
    await vi.advanceTimersByTimeAsync(30 * 60_000); // 30 min < 2h
    await sosovalue.getETFSummary();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    await sosovalue.getETFSummary();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const macroCallsBefore = fetchMock.mock.calls.length;
    await sosovalue.getMacroEvents();
    expect(fetchMock.mock.calls.length).toBe(macroCallsBefore + 1);
    // 2h later still inside the 4h macro TTL.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    await sosovalue.getMacroEvents();
    expect(fetchMock.mock.calls.length).toBe(macroCallsBefore + 1);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 + 1_000);
    await sosovalue.getMacroEvents();
    expect(fetchMock.mock.calls.length).toBe(macroCallsBefore + 2);
  });

  it('serves stale cache on HTTP 429 (quota preserved)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const sosovalue = await load();
    const fresh = [{ date: '2026-12-01', net_inflow: 1 }];
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) return sosoResponse(fresh);
        return new Response('rate limited', { status: 429 });
      }),
    );

    await expect(sosovalue.getNewsHot()).resolves.toEqual(fresh);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    // Stale fallback: no throw, previous payload returned.
    await expect(sosovalue.getNewsHot()).resolves.toEqual(fresh);
    expect(calls).toBe(2);
  });

  it('serves stale cache on API rate-limit code 402901', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const sosovalue = await load();
    const fresh = [{ ticker: 'MSTR' }] as unknown[];
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? sosoResponse(fresh)
        : new Response(JSON.stringify({ code: 402901, message: 'rate limited' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await sosovalue.getBTCTreasuries();
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000 + 1_000);
    await expect(sosovalue.getBTCTreasuries()).resolves.toEqual(fresh);
  });
});

describe('sosoFetch retry/backoff (commit 097)', () => {
  it('retries transient upstream failures with backoff and then succeeds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const sosovalue = await load();
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) return new Response('boom', { status: 500 });
        if (calls === 2) return new Response('boom', { status: 502 });
        return sosoResponse([{ currency_id: '1', symbol: 'btc', name: 'Bitcoin' }]);
      }),
    );
    const pending = sosovalue.getCurrencies();
    // Backoff waits: 1s then 2s between attempts.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toHaveLength(1);
    expect(calls).toBe(3);
  });

  it('includes the API key header and never exceeds 5 concurrent requests', async () => {
    const sosovalue = await load();
    let active = 0;
    let maxActive = 0;
    const fetchMock = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return sosoResponse({ price: 1, change_pct_24h: 0 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await Promise.all(
      Array.from({ length: 12 }, (_, i) => sosovalue.getMarketSnapshot(`currency-${i}`)),
    );
    expect(maxActive).toBeLessThanOrEqual(5);
    expect(fetchMock).toHaveBeenCalledTimes(12);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['x-soso-api-key']).toBe('test-key');
  });

  it('throws for API-level error codes instead of caching bogus data', async () => {
    const sosovalue = await load();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: 400001, message: 'bad request' }), { status: 200 }),
      ),
    );
    await expect(sosovalue.getCurrencies()).rejects.toThrow('bad request');
  });
});

describe('indices module: correct index ticker/path (commit 000)', () => {
  it('requests the exact index market-snapshot path for the given ticker', async () => {
    const sosovalue = await load();
    const payload = { price: 100, change_pct_24h: 1, roi_7d: 2, roi_1m: 3, roi_3m: 4, roi_1y: 5, ytd: 6 };
    const fetchMock = vi.fn(async () => sosoResponse(payload));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sosovalue.getIndexSnapshot('ssimag7');
    expect(result).toEqual(payload);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://openapi.sosovalue.com/openapi/v1/indices/ssimag7/market-snapshot');
  });

  it('does not silently substitute a hardcoded ticker', async () => {
    const sosovalue = await load();
    const fetchMock = vi.fn(async () => sosoResponse({ price: 1 }));
    vi.stubGlobal('fetch', fetchMock);
    await sosovalue.getIndexSnapshot('SSI_BTC');
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain('/indices/SSI_BTC/');
  });
});

describe('getBTCPurchaseHistory normalization', () => {
  it('coerces missing numeric fields to 0 instead of NaN', async () => {
    const sosovalue = await load();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sosoResponse([
          { date: '2026-11-01', ticker: 'MSTR', btc_holding: '100', btc_acq: '5' },
          { date: null, ticker: undefined, btc_holding: 'n/a' },
        ]),
      ),
    );
    const history = await sosovalue.getBTCPurchaseHistory('MSTR');
    expect(history).toHaveLength(2);
    for (const row of history) {
      expect(Number.isFinite(row.btc_holding)).toBe(true);
      expect(Number.isFinite(row.btc_acq)).toBe(true);
      expect(Number.isFinite(row.acq_cost)).toBe(true);
    }
    expect(history[1].btc_holding).toBe(0);
  });
});
