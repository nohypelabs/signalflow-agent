/**
 * Hyperliquid public-info client tests (wave-4 data migration).
 *
 * Covers the historical invariants that used to live in sodex-timeouts.test.ts:
 * fetch timeouts, in-process TTL caching and bounded concurrency — plus the new
 * upstream-shape mappings (candles, L2 book, trades, perps context) that replace
 * the SoDEX wire formats.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearHyperliquidCache,
  getHyperliquidKlines,
  getHyperliquidOrderbook,
  getHyperliquidRecentTrades,
  getHyperliquidTickers,
  hlCoinFromBase,
  hlCoinFromSymbol,
  hyperliquidInfo,
  sodexSymbolFromHlCoin,
  toHyperliquidInterval,
} from '@/lib/hyperliquid';
import { getPerpsTickers } from '@/lib/sodex-perps';

type FetchMock = ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function metaPayload() {
  return [
    {
      universe: [
        { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
        { name: 'PAXG', szDecimals: 3, maxLeverage: 10 },
      ],
    },
    [
      {
        funding: '0.0001', openInterest: '1234', prevDayPx: '50000', dayNtlVlm: '1000000',
        dayBaseVlm: '20', markPx: '52000', midPx: '52001', oraclePx: '51999', premium: '0.0000',
      },
      {
        funding: '-0.0002', openInterest: '999', prevDayPx: '2000', dayNtlVlm: '500000',
        dayBaseVlm: '250', markPx: '2050', midPx: '2051', oraclePx: '2049', premium: '0.0000',
      },
    ],
  ];
}

let fetchMock: FetchMock;

beforeEach(() => {
  clearHyperliquidCache();
  fetchMock = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(impl: (body: Record<string, unknown>, signal?: AbortSignal) => Promise<Response>) {
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
    return impl(body, init.signal ?? undefined);
  });
  vi.stubGlobal('fetch', fetchMock);
}

describe('symbol mapping (SoDEX display symbols ↔ Hyperliquid coins)', () => {
  it('maps app symbols to Hyperliquid coins, including the gold alias', () => {
    expect(hlCoinFromSymbol('vBTC_vUSDC')).toBe('BTC');
    expect(hlCoinFromSymbol('BTC/USDC')).toBe('BTC');
    expect(hlCoinFromSymbol('BTC-USD')).toBe('BTC');
    expect(hlCoinFromBase('XAUT')).toBe('PAXG');
    expect(sodexSymbolFromHlCoin('PAXG')).toBe('vXAUT_vUSDC');
    expect(sodexSymbolFromHlCoin('BTC')).toBe('vBTC_vUSDC');
  });

  it('normalises intervals and rejects unsupported ones', () => {
    expect(toHyperliquidInterval('1h')).toBe('1h');
    expect(toHyperliquidInterval('1D')).toBe('1d');
    expect(toHyperliquidInterval('4h')).toBe('4h');
    expect(toHyperliquidInterval('7m')).toBeNull();
    expect(toHyperliquidInterval('1y')).toBeNull();
  });
});

describe('candle mapping', () => {
  it('maps Hyperliquid candleSnapshot to SoDEXKline shape (ascending, bounded, numeric strings)', async () => {
    stubFetch(async () => jsonResponse([
      { t: 2000, T: 2999, s: 'BTC', i: '1h', o: '101', c: '102', h: '103', l: '100', v: '5', n: 3 },
      { t: 1000, T: 1999, s: 'BTC', i: '1h', o: '100', c: '101', h: '102', l: '99', v: '2', n: 2 },
    ]));
    const klines = await getHyperliquidKlines('vBTC_vUSDC', '1h', 50);
    expect(klines).toHaveLength(2);
    expect(klines.map((k) => k.t)).toEqual([1000, 2000]);
    expect(klines[1]).toMatchObject({ t: 2000, o: '101', c: '102', h: '103', l: '100', v: '5' });
    expect(klines[1].q).toBe('510'); // volume × close (numeric string)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.hyperliquid.xyz/info');
  });

  it('returns [] without a network call for unknown intervals', async () => {
    stubFetch(async () => jsonResponse([]));
    const klines = await getHyperliquidKlines('vBTC_vUSDC', '7m', 50);
    expect(klines).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('orderbook and trades mapping', () => {
  it('maps l2Book levels to OrderBook bids/asks as [px, sz] string tuples', async () => {
    stubFetch(async () => jsonResponse({
      coin: 'BTC', time: 123456,
      levels: [
        [{ px: '100', sz: '1.5', n: 2 }],
        [{ px: '101', sz: '2.5', n: 1 }],
      ],
    }));
    const book = await getHyperliquidOrderbook('vBTC_vUSDC', 20);
    expect(book.lastUpdateId).toBe(123456);
    expect(book.bids).toEqual([['100', '1.5']]);
    expect(book.asks).toEqual([['101', '2.5']]);
  });

  it('maps recentTrades B/A sides to BUY/SELL SoDEXTrade rows', async () => {
    stubFetch(async () => jsonResponse([
      { coin: 'BTC', side: 'B', px: '50000', sz: '0.5', time: 111, tid: 7 },
      { coin: 'BTC', side: 'A', px: '50001', sz: '0.25', time: 112, tid: 8 },
    ]));
    const trades = await getHyperliquidRecentTrades('vBTC_vUSDC', 100);
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ t: 7, T: 111, S: 'BUY', p: '50000', q: '0.5' });
    expect(trades[1].S).toBe('SELL');
  });
});

describe('perp context mapping', () => {
  it('maps metaAndAssetCtxs to app tickers and perps tickers with funding/OI', async () => {
    stubFetch(async () => jsonResponse(metaPayload()));
    const tickers = await getHyperliquidTickers();
    const btc = tickers.find((t) => t.symbol === 'vBTC_vUSDC');
    expect(btc).toBeDefined();
    expect(btc!.lastPx).toBe('52000');
    expect(btc!.openPx).toBe('50000');
    expect(btc!.changePct).toBeCloseTo(4, 5); // (52000-50000)/50000*100
    const gold = tickers.find((t) => t.symbol === 'vXAUT_vUSDC');
    expect(gold).toBeDefined(); // PAXG alias surfaces as the app's XAUT pair

    const perps = await getPerpsTickers();
    const btcPerp = perps.find((t) => t.symbol === 'BTC-USD');
    expect(btcPerp).toMatchObject({ fundingRate: '0.0001', openInterest: '1234', markPrice: '52000' });
    expect(btcPerp!.nextFundingTime % 3_600_000).toBe(0);
  });
});

describe('client safety invariants (historical 049/097 contract)', () => {
  it('aborts a hanging upstream after the configured timeout', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })));
    await expect(hyperliquidInfo({ type: 'meta' }, { timeoutMs: 50 })).rejects.toThrow();
  });

  it('caches identical requests within the TTL', async () => {
    stubFetch(async () => jsonResponse({ ok: 1 }));
    await hyperliquidInfo({ type: 'allMids' }, { ttlMs: 60_000 });
    await hyperliquidInfo({ type: 'allMids' }, { ttlMs: 60_000 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caps concurrent upstream requests (never exceeds the Hyperliquid client limit)', async () => {
    let active = 0;
    let maxActive = 0;
    stubFetch(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      return jsonResponse({ ok: true });
    });
    await Promise.all(
      Array.from({ length: 18 }, (_, i) => hyperliquidInfo({ type: 'probe', i }, { ttlMs: 0 })),
    );
    expect(maxActive).toBeLessThanOrEqual(8);
    expect(fetchMock).toHaveBeenCalledTimes(18);
  });

  it('throws a descriptive error on non-2xx responses', async () => {
    stubFetch(async () => new Response('rate limited', { status: 429 }));
    await expect(hyperliquidInfo({ type: 'meta' })).rejects.toThrow(/Hyperliquid 429/);
  });
});
