/**
 * Historical bug class: upstream data providers being unavailable took whole pages
 * down (hard 500s / empty panels), balance read the wrong (spot) endpoint, orders
 * required auth for read-only data, and internal error strings were returned to the
 * client.
 *
 * Commits covered: 016 (graceful fallback for ETF/macro/news routes),
 * 046 (balance via perps endpoint), 050 (GET /api/orders auth-free + perp positions),
 * 072 (sanitized error messages).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const sosovalueMocks = vi.hoisted(() => ({
  getETFSummary: vi.fn(),
  getETFList: vi.fn(),
  getMacroEvents: vi.fn(),
  getMacroEventHistory: vi.fn(),
  getNewsHot: vi.fn(),
}));

const perpsMocks = vi.hoisted(() => ({
  getPerpsPositions: vi.fn(),
  placePerpOrder: vi.fn(),
  toPerpsSymbol: vi.fn((symbol: string) => symbol.replace(/^v/, "").replace(/_vUSDC$/, "").toUpperCase() + "-USD"),
  getPerpsTickers: vi.fn(),
  getPerpsOrderbook: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  requireTradingAuthorization: vi.fn(),
}));

vi.mock('@/lib/sosovalue', () => sosovalueMocks);
vi.mock('@/lib/sodex-perps', () => perpsMocks);
vi.mock('@/lib/security/trading-auth', () => authMocks);

import { GET as etfFlowGET } from '@/app/api/etf-flow/route';
import { GET as macroGET } from '@/app/api/macro/route';
import { GET as newsGET } from '@/app/api/news/route';
import { GET as balanceGET } from '@/app/api/balance/route';
import { GET as ordersGET, POST as ordersPOST } from '@/app/api/orders/route';

const ENVELOPE_KEYS = ['success', 'data'];

interface Envelope {
  success?: boolean;
  data?: Record<string, unknown>;
  error?: string;
  message?: string;
}

async function bodyOf(res: Response): Promise<Envelope> {
  return (await res.json()) as Envelope;
}

let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `198.51.100.${ipCounter}`;
}

beforeEach(() => {
  for (const fn of Object.values(sosovalueMocks)) fn.mockReset();
  for (const fn of Object.values(perpsMocks)) fn.mockReset();
  authMocks.requireTradingAuthorization.mockReset();
  perpsMocks.toPerpsSymbol.mockImplementation(
    (symbol: string) => symbol.replace(/^v/, "").replace(/_vUSDC$/, "").toUpperCase() + "-USD",
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ETF-flow route: graceful fallback when SoSoValue is down (commit 016)', () => {
  it('returns 200 with empty data instead of 502', async () => {
    sosovalueMocks.getETFSummary.mockRejectedValue(new Error('quota exhausted'));
    sosovalueMocks.getETFList.mockRejectedValue(new Error('quota exhausted'));
    const res = await etfFlowGET(new NextRequest('http://localhost/api/etf-flow?symbol=BTC'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const body = await bodyOf(res);
    expect(body.success).toBe(true);
    expect(body.data?.data).toEqual([]);
    expect(body.data?.etfs).toEqual([]);
    expect(body.data?.totalInflow).toBe(0);
    expect(body.data?.latestAUM).toBe(0);
  });

  it('aggregates real inflow/ETF data when available', async () => {
    sosovalueMocks.getETFSummary.mockResolvedValue([
      { total_net_inflow: 100, cum_net_inflow: 900, total_net_assets: 5000 },
      { total_net_inflow: -25, cum_net_inflow: 800, total_net_assets: 4900 },
    ]);
    sosovalueMocks.getETFList.mockResolvedValue([{ ticker: 'IBIT' }]);
    const res = await etfFlowGET(new NextRequest('http://localhost/api/etf-flow?symbol=ETH&country=US&limit=5'));
    const body = await bodyOf(res);
    expect(body.data?.data).toHaveLength(2);
    expect(body.data?.totalInflow).toBe(75);
    expect(body.data?.cumInflow).toBe(900);
    expect(body.data?.latestAUM).toBe(5000);
    expect(sosovalueMocks.getETFSummary).toHaveBeenCalledWith('ETH', 'US', 5);
  });

  it('survives partially-missing inflow fields with a finite sum', async () => {
    sosovalueMocks.getETFSummary.mockResolvedValue([
      { total_net_inflow: 10 },
      { total_net_inflow: null },
      {},
    ]);
    sosovalueMocks.getETFList.mockResolvedValue([]);
    const body = await bodyOf(await etfFlowGET(new NextRequest('http://localhost/api/etf-flow')));
    expect(Number.isFinite(body.data?.totalInflow as number)).toBe(true);
    expect(body.data?.totalInflow).toBe(10);
  });
});

describe('Macro route: graceful fallback + upcoming window (commit 016)', () => {
  it('returns empty structures when the provider is down', async () => {
    sosovalueMocks.getMacroEvents.mockRejectedValue(new Error('quota'));
    const res = await macroGET(new NextRequest('http://localhost/api/macro'));
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.data?.events).toEqual([]);
    expect(body.data?.upcoming).toEqual([]);
    expect(body.data?.totalEvents).toBe(0);
  });

  it('filters upcoming events to the next 7 days and totalEvents sums nested events', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    sosovalueMocks.getMacroEvents.mockResolvedValue([
      { date: '2026-12-03', events: [{}, {}] },
      { date: '2026-12-06', events: [{}] },
      { date: '2026-12-20', events: [{}] },
      { date: '2026-11-01', events: [{}, {}, {}] },
    ]);
    const body = await bodyOf(await macroGET(new NextRequest('http://localhost/api/macro')));
    const events = body.data?.events as Array<{ date: string }>;
    const upcoming = body.data?.upcoming as Array<{ date: string }>;
    const today = body.data?.today as Array<{ date: string }>;
    expect(events).toHaveLength(4);
    expect(upcoming.map((e) => e.date)).toEqual(['2026-12-03', '2026-12-06']);
    expect(today.map((e) => e.date)).toEqual(['2026-12-03']);
    expect(body.data?.totalEvents).toBe(2 + 1 + 1 + 3);
  });

  it('history mode falls back to empty history when only history fails', async () => {
    sosovalueMocks.getMacroEvents.mockResolvedValue([{ date: '2026-12-03', events: [] }]);
    sosovalueMocks.getMacroEventHistory.mockRejectedValue(new Error('nope'));
    const body = await bodyOf(
      await macroGET(new NextRequest('http://localhost/api/macro?history=true&event=FOMC')),
    );
    expect(body.data?.history).toEqual([]);
    expect(body.data?.eventName).toBe('FOMC');
  });
});

describe('News route: sentiment math + graceful fallback (commit 016)', () => {
  it('computes bullish/bearish/neutral counts and a bounded score', async () => {
    sosovalueMocks.getNewsHot.mockResolvedValue({
      list: [
        { title: 'BTC rallies to new high on inflow', content: 'bullish surge', matched_currencies: [{ symbol: 'BTC' }], tags: [{ name: 'BTC' }] },
        { title: 'ETH breakout confirmed', content: 'accumulation', matched_currencies: [{ symbol: 'ETH' }] },
        { title: 'Altcoin crash continues', content: 'sell-off', matched_currencies: [{ symbol: 'SOL' }] },
        { title: 'Macro uncertainty', content: 'sideways' },
      ],
      total: 4,
    });
    const body = await bodyOf(await newsGET(new NextRequest('http://localhost/api/news?page=1&pageSize=10')));
    const sentiment = body.data?.sentiment as Record<string, unknown>;
    expect(sentiment.bullish).toBe(2);
    expect(sentiment.bearish).toBe(1);
    expect(sentiment.neutral).toBe(1);
    expect(sentiment.score).toBe(60);
    expect(sentiment.label).toBe('Neutral');
    const topCoins = body.data?.topCoins as Array<{ symbol: string; count: number }>;
    expect(topCoins.map((c) => c.symbol)).toEqual(['BTC', 'ETH', 'SOL']);
    expect(body.data?.topTags).toEqual([{ name: 'BTC', count: 1 }]);
  });

  it('returns a neutral payload with an explicit error field when news is unavailable', async () => {
    sosovalueMocks.getNewsHot.mockRejectedValue(new Error('news quota'));
    const res = await newsGET(new NextRequest('http://localhost/api/news'));
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.data?.list).toEqual([]);
    expect(body.data?.error).toBe('news quota');
    const sentiment = body.data?.sentiment as Record<string, unknown>;
    expect(sentiment.score).toBe(50);
    expect(sentiment.label).toBe('Neutral');
  });
});

describe('Balance route: perps positions endpoint (commit 046)', () => {
  it('requires an address', async () => {
    const res = await balanceGET(new NextRequest('http://localhost/api/balance'));
    expect(res.status).toBe(400);
    const body = await bodyOf(res);
    expect(body.success).toBe(false);
  });

  it('returns positions from the perps endpoint with block metadata', async () => {
    perpsMocks.getPerpsPositions.mockResolvedValue({
      positions: [{ symbol: 'BTC-USD', size: '1' }],
      blockTime: 111,
      blockHeight: 222,
    });
    const addr = '0x' + 'ab'.repeat(20);
    const body = await bodyOf(await balanceGET(new NextRequest(`http://localhost/api/balance?address=${addr}`)));
    expect(body.data?.source).toBe('SoDEX Perps');
    expect(body.data?.positions).toHaveLength(1);
    expect(body.data?.blockTime).toBe(111);
    expect(perpsMocks.getPerpsPositions).toHaveBeenCalledWith(addr);
  });

  it('degrades to an empty position list on upstream failure', async () => {
    perpsMocks.getPerpsPositions.mockRejectedValue(new Error('perps down'));
    const res = await balanceGET(new NextRequest('http://localhost/api/balance?address=0x' + 'cd'.repeat(20)));
    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.success).toBe(false);
    expect(body.positions).toEqual([]);
    expect(body.error).toBe('perps down');
  });
});

describe('Orders GET: read-only, no auth required (commit 050)', () => {
  it('rejects malformed addresses with an empty list instead of a hard error', async () => {
    const res = await ordersGET(new NextRequest('http://localhost/api/orders?address=not-an-address'));
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.data).toEqual([]);
    expect(perpsMocks.getPerpsPositions).not.toHaveBeenCalled();
  });

  it('returns perp positions for a valid address', async () => {
    perpsMocks.getPerpsPositions.mockResolvedValue({ positions: [{ symbol: 'ETH-USD' }] });
    const addr = '0x' + '12'.repeat(20);
    const body = await bodyOf(await ordersGET(new NextRequest(`http://localhost/api/orders?address=${addr}`)));
    expect(body.data).toEqual([{ symbol: 'ETH-USD' }]);
  });

  it('returns an empty list when the perps upstream fails', async () => {
    perpsMocks.getPerpsPositions.mockRejectedValue(new Error('boom'));
    const addr = '0x' + '34'.repeat(20);
    const body = await bodyOf(await ordersGET(new NextRequest(`http://localhost/api/orders?address=${addr}`)));
    expect(body.data).toEqual([]);
  });
});

describe('Orders POST: validation + sanitized errors (commit 072)', () => {
  function postOrder(payload: unknown): Request {
    return new NextRequest('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': nextIp() },
      body: JSON.stringify(payload),
    });
  }

  it('rejects invalid order payloads with 400 and field errors', async () => {
    const res = await ordersPOST(postOrder({ symbol: 'BTC/USDC', side: 'SIDEWAYS', quantity: '0.1' }) as never);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; error: string; details?: unknown };
    expect(body.success).toBe(false);
    expect(body.error).toBe('Invalid order');
    expect(body.details).toBeTruthy();
  });

  it('returns 401 when trading authorization fails', async () => {
    authMocks.requireTradingAuthorization.mockResolvedValue(new Response('no', { status: 401 }));
    const res = await ordersPOST(
      postOrder({ symbol: 'BTC/USDC', side: 'LONG', quantity: '0.1', leverage: 5, clientOrderId: `cid-${nextIp()}` }) as never,
    );
    expect(res.status).toBe(401);
    const body = await bodyOf(res);
    expect(body.error).toContain('Authentication failed');
  });

  it('sanitizes internal error details (no upstream secret leakage)', async () => {
    authMocks.requireTradingAuthorization.mockResolvedValue({
      authorized: true,
      walletAddress: '0x' + '56'.repeat(20),
      apiKeyName: 'key',
      apiKeyPrivate: 'secret',
    });
    perpsMocks.placePerpOrder.mockRejectedValue(
      new Error('SECRET internal: db password hunter2 / internal host 10.0.0.1'),
    );
    const res = await ordersPOST(
      postOrder({ symbol: 'BTC/USDC', side: 'LONG', quantity: '0.1', leverage: 5, clientOrderId: `cid-${nextIp()}` }) as never,
    );
    expect(res.status).toBe(502);
    const raw = JSON.stringify(await res.json());
    expect(raw).not.toContain('SECRET');
    expect(raw).not.toContain('hunter2');
    expect(raw).not.toContain('10.0.0.1');
    expect(raw).toContain('Order placement failed. Please try again.');
  });

  it('sends a normalized perps symbol and order side mapping to the exchange', async () => {
    authMocks.requireTradingAuthorization.mockResolvedValue({
      authorized: true,
      walletAddress: '0x' + '78'.repeat(20),
      apiKeyName: 'key',
      apiKeyPrivate: 'secret',
    });
    perpsMocks.placePerpOrder.mockResolvedValue({ orderID: 'ord-1', status: 'NEW' });
    const res = await ordersPOST(
      postOrder({
        symbol: 'vBTC_vUSDC',
        side: 'SHORT',
        type: 'LIMIT',
        quantity: '0.2',
        leverage: 10,
        price: '60000',
        clientOrderId: `cid-${nextIp()}`,
      }) as never,
    );
    expect(res.status).toBe(200);
    // Successful order responses already carry `success: true`, so the helper
    // returns them verbatim (no extra data wrapper).
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.success).toBe(true);
    expect(body.symbol).toBe('BTC-USD');
    const passed = perpsMocks.placePerpOrder.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(passed[0]).toMatchObject({ side: 2, type: 1, quantity: '0.2', positionSide: 2, price: '60000' });
  });
});

// Guard the response envelope contract used across these routes.
describe('shared route envelope (commit 008)', () => {
  it('every fallback response is a machine-readable envelope', async () => {
    sosovalueMocks.getMacroEvents.mockRejectedValue(new Error('x'));
    const body = await bodyOf(await macroGET(new NextRequest('http://localhost/api/macro')));
    expect(Object.keys(body)).toEqual(expect.arrayContaining(ENVELOPE_KEYS));
  });
});
