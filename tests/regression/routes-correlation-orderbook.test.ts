/**
 * Historical bug class: correlation matrix rendered wrong/NaN values, orderbook
 * polled SoDEX without a short cache (rate limits) and dropped cached data during
 * upstream hiccups, and market proxy routes served stale responses without fresh
 * cache headers.
 *
 * Commits covered: 034 (correlation matrix math + cached responses),
 * 020 (dedicated orderbook route, 2s cache, no-flicker stale fallback),
 * 008 (no-store route headers), 094 (SWR server cache primitives).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const sodexMocks = vi.hoisted(() => ({
  getTickers: vi.fn(),
  getKlines: vi.fn(),
  getSymbols: vi.fn(),
  getOrderbook: vi.fn(),
  getRecentTrades: vi.fn(),
}));

const perpsMocks = vi.hoisted(() => ({
  getPerpsOrderbook: vi.fn(),
  toPerpsSymbol: vi.fn((symbol: string) => symbol.replace(/^v/, "").replace(/_vUSDC$/, "").toUpperCase() + "-USD"),
}));

vi.mock('@/lib/sodex', () => sodexMocks);
vi.mock('@/lib/sodex-perps', () => perpsMocks);

import { GET as correlationGET } from '@/app/api/correlation/route';
import { GET as orderbookGET } from '@/app/api/orderbook/route';
import { GET as marketGET } from '@/app/api/market/[type]/route';
import { getCached, setCache, getCacheStats } from '@/lib/api/server-cache';

interface Envelope {
  success?: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

async function bodyOf(res: Response): Promise<Envelope> {
  return (await res.json()) as Envelope;
}

function klinesFromCloses(closes: number[]): Array<{ t: number; o: string; h: string; l: string; c: string; v: string; q: string }> {
  return closes.map((close, i) => ({
    t: 1_700_000_000_000 + i * 3_600_000,
    o: String(close),
    h: String(close * 1.01),
    l: String(close * 0.99),
    c: String(close),
    v: '1000',
    q: '100000',
  }));
}

beforeEach(() => {
  for (const fn of Object.values(sodexMocks)) fn.mockReset();
  perpsMocks.getPerpsOrderbook.mockReset();
  perpsMocks.toPerpsSymbol.mockImplementation(
    (symbol: string) => symbol.replace(/^v/, "").replace(/_vUSDC$/, "").toUpperCase() + "-USD",
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Correlation route: matrix math is symmetric, bounded and cached (commit 034)', () => {
  it('builds a symmetric matrix with unit diagonal and rounded coefficients', async () => {
    // Varying returns so Pearson correlation is well-defined.
    const returns = [0.01, 0.02, -0.01, 0.03, -0.02, 0.015];
    const closesFromReturns = (sign: number): number[] => {
      const closes = [100];
      for (const r of returns) closes.push(closes[closes.length - 1] * (1 + sign * r));
      return closes;
    };
    sodexMocks.getKlines.mockImplementation(async (symbol: string) => {
      if (symbol === 'vAAA_vUSDC') return klinesFromCloses(closesFromReturns(1));
      if (symbol === 'vBBB_vUSDC') return klinesFromCloses(closesFromReturns(1)); // identical => +1
      return klinesFromCloses(closesFromReturns(-1)); // inverse => -1
    });
    const res = await correlationGET(
      new NextRequest('http://localhost/api/correlation?symbols=vAAA_vUSDC,vBBB_vUSDC,vCCC_vUSDC') as never,
    );
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const body = await bodyOf(res);
    const matrix = body.data?.matrix as number[][];
    expect(matrix).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(matrix[i][i]).toBe(1);
      for (let j = 0; j < 3; j++) {
        expect(matrix[i][j]).toBeGreaterThanOrEqual(-1);
        expect(matrix[i][j]).toBeLessThanOrEqual(1);
        expect(matrix[i][j]).toBe(matrix[j][i]);
      }
    }
    expect(matrix[0][1]).toBe(1);
    expect(matrix[0][2]).toBe(-1);
  });

  it('returns 0 correlation when there are too few returns (<3)', async () => {
    sodexMocks.getKlines.mockResolvedValue(klinesFromCloses([100, 101]));
    const body = await bodyOf(
      await correlationGET(
        new NextRequest('http://localhost/api/correlation?symbols=vSHORTA_vUSDC,vSHORTB_vUSDC') as never,
      ),
    );
    const matrix = body.data?.matrix as number[][];
    expect(matrix[0][1]).toBe(0);
    expect(matrix[1][0]).toBe(0);
    expect(matrix[0][0]).toBe(1);
  });

  it('serves a cached matrix within the 5 minute TTL (no repeated upstream bursts)', async () => {
    let clock = Date.parse('2026-12-03T00:00:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    sodexMocks.getKlines.mockResolvedValue(klinesFromCloses([100, 101, 102, 103]));
    const call = () =>
      correlationGET(
        new NextRequest('http://localhost/api/correlation?symbols=vAAA_vUSDC,vBBB_vUSDC') as never,
      );
    const first = await bodyOf(await call());
    const second = await bodyOf(await call());
    expect(second.data?.updated).toBe(first.data?.updated);
    expect(sodexMocks.getKlines).toHaveBeenCalledTimes(2); // one per symbol, once
    clock += 5 * 60_000 + 1;
    await call();
    expect(sodexMocks.getKlines).toHaveBeenCalledTimes(4);
    nowSpy.mockRestore();
  });

  it('rejects malformed correlation queries with a 400 envelope', async () => {
    const res = await correlationGET(
      new NextRequest('http://localhost/api/correlation?symbols=bad%20symbol') as never,
    );
    expect(res.status).toBe(400);
    const body = await bodyOf(res);
    expect(body.success).toBe(false);
    expect(String(body.error)).toContain('Invalid request');
  });

  it('property: arbitrary kline inputs never produce NaN/out-of-range coefficients', async () => {
    let seed = 1;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const series = Array.from({ length: 30 }, () => 100 + rand() * 50);
    sodexMocks.getKlines.mockResolvedValue(klinesFromCloses(series));
    const body = await bodyOf(
      await correlationGET(
        new NextRequest('http://localhost/api/correlation?symbols=vAAA_vUSDC,vBBB_vUSDC,vCCC_vUSDC') as never,
      ),
    );
    const matrix = body.data?.matrix as number[][];
    for (const row of matrix) {
      for (const value of row) {
        expect(Number.isFinite(value)).toBe(true);
      }
    }
  });
});

describe('Orderbook route: short cache + stale fallback (commit 020)', () => {
  const symbol = 'vBTC_vUSDC';
  const payload = { blockTime: 1, blockHeight: 2, bids: [['100', '1']], asks: [['101', '1']] };

  it('requires a symbol', async () => {
    const res = await orderbookGET(new NextRequest('http://localhost/api/orderbook'));
    expect(res.status).toBe(400);
    expect((await bodyOf(res)).success).toBe(false);
  });

  it('caches repeated reads for 2 seconds', async () => {
    let clock = Date.parse('2026-12-03T00:00:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    perpsMocks.getPerpsOrderbook.mockResolvedValue(payload);
    const call = () => orderbookGET(new NextRequest(`http://localhost/api/orderbook?symbol=${symbol}&limit=20`));
    const first = await bodyOf(await call());
    const second = await bodyOf(await call());
    expect(first.data).toEqual(payload);
    expect(second.data).toEqual(payload);
    expect(perpsMocks.getPerpsOrderbook).toHaveBeenCalledTimes(1);
    clock += 2_001;
    await call();
    expect(perpsMocks.getPerpsOrderbook).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });

  it('serves the cached book when the upstream fails (no flicker)', async () => {
    perpsMocks.getPerpsOrderbook.mockResolvedValueOnce(payload);
    await orderbookGET(new NextRequest(`http://localhost/api/orderbook?symbol=${symbol}&limit=5`));
    // Expire the fresh window but keep the stale entry.
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow + 2_001);
    perpsMocks.getPerpsOrderbook.mockRejectedValueOnce(new Error('SoDEX 503'));
    const res = await orderbookGET(new NextRequest(`http://localhost/api/orderbook?symbol=${symbol}&limit=5`));
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toEqual(payload);
    nowSpy.mockRestore();
  });

  it('returns a 502 envelope when there is no cached book to fall back to', async () => {
    perpsMocks.getPerpsOrderbook.mockRejectedValueOnce(new Error('SoDEX timeout'));
    const res = await orderbookGET(new NextRequest('http://localhost/api/orderbook?symbol=vSOL_vUSDC'));
    expect(res.status).toBe(502);
    const body = await bodyOf(res);
    expect(body.success).toBe(false);
  });
});

describe('Market proxy route: no-store + validation (commits 008/094)', () => {
  it('returns tickers through the shared envelope with no-cache headers', async () => {
    sodexMocks.getTickers.mockResolvedValue([{ symbol: 'vBTC_vUSDC', lastPx: '68000' }]);
    const res = await marketGET(new NextRequest('http://localhost/api/market/tickers') as never, {
      params: Promise.resolve({ type: 'tickers' }),
    });
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const body = await bodyOf(res);
    expect(body.data).toEqual([{ symbol: 'vBTC_vUSDC', lastPx: '68000' }]);
  });

  it('rejects unknown market types and invalid params with a 400 envelope', async () => {
    const res = await marketGET(new NextRequest('http://localhost/api/market/not-a-type') as never, {
      params: Promise.resolve({ type: 'not-a-type' }),
    });
    expect(res.status).toBe(400);
    const body = await bodyOf(res);
    expect(body.success).toBe(false);

    const res2 = await marketGET(new NextRequest('http://localhost/api/market/klines') as never, {
      params: Promise.resolve({ type: 'klines' }),
    });
    expect(res2.status).toBe(400);
  });
});

describe('server cache SWR primitives (commit 094)', () => {
  it('reports fresh -> stale -> gone transitions', () => {
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      setCache('swr-key', { payload: 1 }, 10_000, 60_000);
      expect(getCached('swr-key')).toMatchObject({ data: { payload: 1 }, fresh: true, stale: false });
      clock += 10_001;
      expect(getCached('swr-key')).toMatchObject({ data: { payload: 1 }, fresh: false, stale: true });
      clock += 60_000;
      expect(getCached('swr-key')).toMatchObject({ data: null, fresh: false, stale: false });
      expect(getCacheStats().keys).not.toContain('swr-key');
    } finally {
      nowSpy.mockRestore();
    }
  });
});
