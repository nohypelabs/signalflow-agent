/**
 * Historical bug class: /api/signals returned WAITING/HOLD for pairs whose data was
 * fetched, dropped dimensions/scores for non-primary pairs, shipped an untyped
 * `cappedMap`, re-fired dozens of duplicate market tasks on cold start, lost its
 * 5-minute cache (and the persistent file cache) between lambdas, and emitted
 * leftover debug logData calls from the engine route.
 *
 * Commits covered: 021 (trading-type query adaptation), 089 (no leftover logData),
 * 094 (stale-while-revalidate + warm cache), 100 (persistent file cache),
 * 104 (parallel cold-start fetches), 108 (deduplicated market tasks + tight timeouts),
 * 111 (dynamic dimensions/scores for all pairs), 112 (typed capped map),
 * 116 (file-cache fallback path).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { mkSeries } from './helpers';

const sosoMocks = vi.hoisted(() => ({
  getETFSummary: vi.fn(),
  getMacroEvents: vi.fn(),
  getBTCTreasuries: vi.fn(),
  getBTCPurchaseHistory: vi.fn(),
  getMarketSnapshot: vi.fn(),
  getIndexSnapshot: vi.fn(),
  getNewsHot: vi.fn(),
}));

const sodexMocks = vi.hoisted(() => ({
  getKlines: vi.fn(),
  getOrderbook: vi.fn(),
  getRecentTrades: vi.fn(),
}));

const perpsMocks = vi.hoisted(() => ({
  getPerpsTickers: vi.fn(),
}));

const fileCacheMocks = vi.hoisted(() => ({
  getFileCache: vi.fn(),
  setFileCache: vi.fn(),
}));

vi.mock('@/lib/sosovalue', () => sosoMocks);
vi.mock('@/lib/sodex', () => sodexMocks);
vi.mock('@/lib/sodex-perps', () => perpsMocks);
vi.mock('@/lib/api/file-cache', () => fileCacheMocks);

import { SUPPORTED_SIGNAL_PAIRS } from '@/lib/pair-map';
import { signalLogBus } from '@/lib/signal-log-bus';

interface SignalsPayload {
  engine: string;
  updated: number;
  signals: Array<{ pair: string; action: string; confidence: number; actionV2: string; factors: unknown[] }>;
  dimensions: Record<string, unknown>;
  overall: Record<string, number>;
  weights: Record<string, Record<string, number>>;
  capped: Record<string, string[]>;
  sources: Record<string, unknown>;
  strategy: Record<string, unknown>;
  indices: Record<string, unknown>;
}

async function getPayload(res: Response): Promise<SignalsPayload> {
  const body = (await res.json()) as { success: boolean; data: SignalsPayload };
  expect(body.success).toBe(true);
  return body.data;
}

let hashSeed = 1;
function seedForSymbol(symbol: string, interval: string): number {
  let hash = 17;
  for (const char of `${symbol}:${interval}`) hash = (hash * 31 + char.charCodeAt(0)) % 2147483647;
  return hash + hashSeed;
}

let signalsGET: (req: NextRequest) => Promise<Response>;

beforeEach(async () => {
  hashSeed += 1;
  vi.resetModules();
  ({ GET: signalsGET } = await import('@/app/api/signals/route'));
  for (const fn of Object.values(sosoMocks)) fn.mockReset();
  for (const fn of Object.values(sodexMocks)) fn.mockReset();
  for (const fn of Object.values(perpsMocks)) fn.mockReset();
  for (const fn of Object.values(fileCacheMocks)) fn.mockReset();
  fileCacheMocks.getFileCache.mockReturnValue(null);
  fileCacheMocks.setFileCache.mockReturnValue(undefined);
  sosoMocks.getETFSummary.mockResolvedValue([{ total_net_inflow: 12_000_000, cum_net_inflow: 1, total_net_assets: 2 }]);
  sosoMocks.getMacroEvents.mockResolvedValue([{ date: '2026-12-03', events: [{}] }]);
  sosoMocks.getBTCTreasuries.mockResolvedValue([{ ticker: 'MSTR', name: 'MicroStrategy' }]);
  sosoMocks.getBTCPurchaseHistory.mockResolvedValue([]);
  sosoMocks.getMarketSnapshot.mockResolvedValue({ price: 100, change_pct_24h: 1.5 });
  sosoMocks.getIndexSnapshot.mockResolvedValue({ price: 100, change_pct_24h: 1 });
  sosoMocks.getNewsHot.mockResolvedValue({ list: [], page: 1, page_size: 20, total: 0 });
  sodexMocks.getKlines.mockImplementation(async (symbol: string, interval: string, limit: number) =>
    mkSeries(limit ?? 250, { drift: 0.001, volatility: 0.004, seed: seedForSymbol(symbol, interval) }),
  );
  sodexMocks.getOrderbook.mockResolvedValue({ lastUpdateId: 1, bids: [['100', '1']], asks: [['101', '1']] });
  sodexMocks.getRecentTrades.mockResolvedValue([]);
  perpsMocks.getPerpsTickers.mockResolvedValue([]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('/api/signals: confluence-v3 payload covers every pair (commits 111/112)', () => {
  it('returns dimensions, overall, weights and capped maps for every emitted signal', async () => {
    const res = await signalsGET(new NextRequest('http://localhost/api/signals?type=swing'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const payload = await getPayload(res);

    expect(payload.engine).toBe('v3');
    expect(Number.isFinite(payload.updated)).toBe(true);
    expect(payload.signals.length).toBe(SUPPORTED_SIGNAL_PAIRS.length);

    const coins = payload.signals.map((signal) => signal.pair.split('/')[0]).sort();
    const expectedCoins = SUPPORTED_SIGNAL_PAIRS.map((pair) => pair.split('/')[0]).sort();
    expect(coins).toEqual(expectedCoins);

    for (const coin of coins) {
      // Regression 111: every pair must have live dimensions/scores, not only BTC/ETH.
      expect(payload.dimensions[coin]).toBeTruthy();
      expect(Number.isFinite(payload.overall[coin])).toBe(true);
      expect(payload.weights[coin]).toBeTruthy();
      // Regression 112: capped map is a string[] per pair (was mistyped as boolean).
      expect(Array.isArray(payload.capped[coin])).toBe(true);
      for (const entry of payload.capped[coin]) expect(typeof entry).toBe('string');
    }
  });

  it('adapts the primary timeframe and confluence timeframes to the trading type (commit 021)', async () => {
    const swing = await getPayload(
      await signalsGET(new NextRequest('http://localhost/api/signals?type=swing')),
    );
    expect(swing.sources.primaryTF).toBe('4H');
    expect(swing.sources.confluenceTFs).toEqual(['1H', '1D']);

    const position = await getPayload(
      await signalsGET(new NextRequest('http://localhost/api/signals?type=position')),
    );
    expect(position.sources.primaryTF).toBe('1D');

    // Unknown types fall back to intraday rather than erroring.
    const bogus = await getPayload(
      await signalsGET(new NextRequest('http://localhost/api/signals?type=daytrading')),
    );
    expect(bogus.sources.primaryTF).toBe('1H');
  });

  it('emits internally consistent signals (finite values, valid actions)', async () => {
    const payload = await getPayload(
      await signalsGET(new NextRequest('http://localhost/api/signals?type=intraday')),
    );
    const validActions = ['LONG', 'SHORT', 'HOLD'];
    const validV2 = [
      'STRONG_LONG', 'LONG', 'WEAK_LONG', 'HOLD', 'WEAK_SHORT', 'SHORT', 'STRONG_SHORT',
    ];
    for (const signal of payload.signals) {
      expect(validActions).toContain(signal.action);
      expect(validV2).toContain(signal.actionV2);
      expect(Number.isFinite(signal.confidence)).toBe(true);
      expect(signal.confidence).toBeGreaterThanOrEqual(0);
      expect(signal.confidence).toBeLessThanOrEqual(100);
      expect(signal.factors.length).toBeGreaterThanOrEqual(5);
    }
    expect(Object.keys(payload.indices).sort()).toEqual(['BTC', 'ETH']);
  });

  it('does not emit engine debug logData entries (commit 089)', async () => {
    signalLogBus.getHistory(); // touch (no reset API; route must not import the bus)
    const before = signalLogBus.getHistory().length;
    await signalsGET(new NextRequest('http://localhost/api/signals?type=scalping'));
    expect(signalLogBus.getHistory().length).toBe(before);
  });
});

describe('/api/signals: cold-start fetch dedupe + cache (commits 094/100/104/108/116)', () => {
  it('fetches each pair/timeframe once (no duplicate market tasks)', async () => {
    await signalsGET(new NextRequest('http://localhost/api/signals?type=swing'));
    // swing => primary 4H + confluence 1H & 1D. One call per pair per timeframe.
    expect(sodexMocks.getKlines).toHaveBeenCalledTimes(SUPPORTED_SIGNAL_PAIRS.length * 3);
    const seen = new Set<string>();
    for (const call of sodexMocks.getKlines.mock.calls) {
      const [symbol, interval] = call as [string, string];
      const key = `${symbol}:${interval}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it('serves the second request from the in-memory cache without refetching', async () => {
    const first = await getPayload(await signalsGET(new NextRequest('http://localhost/api/signals?type=position')));
    const etfCalls = sosoMocks.getETFSummary.mock.calls.length;
    const klineCalls = sodexMocks.getKlines.mock.calls.length;
    const second = await getPayload(await signalsGET(new NextRequest('http://localhost/api/signals?type=position')));
    expect(second.updated).toBe(first.updated);
    expect(sosoMocks.getETFSummary.mock.calls.length).toBe(etfCalls);
    expect(sodexMocks.getKlines.mock.calls.length).toBe(klineCalls);
    // The persistent file cache is written for each generated payload (commit 100).
    expect(fileCacheMocks.setFileCache).toHaveBeenCalled();
    expect(String(fileCacheMocks.setFileCache.mock.calls[0][0])).toContain('signals_');
  });

  it('reads a persistent file cache entry before doing cold-start work (commit 100/116)', async () => {
    const cachedPayload = { engine: 'v3', updated: 123, signals: [], dimensions: {}, cached: true };
    fileCacheMocks.getFileCache.mockReturnValue({ data: cachedPayload, isExpired: false });
    const payload = (await getPayload(await signalsGET(new NextRequest('http://localhost/api/signals?type=scalping')))) as unknown as Record<string, unknown>;
    expect(payload.cached).toBe(true);
    expect(sodexMocks.getKlines).not.toHaveBeenCalled();
    expect(fileCacheMocks.getFileCache).toHaveBeenCalledWith(expect.stringContaining('signals_'), expect.any(Number));
  });

  it('returns stale data immediately and revalidates in the background (commit 094)', async () => {
    // Different type => unique cache key for this test.
    const stale = { engine: 'v3', updated: 42, signals: [], dimensions: {}, staleMarker: true };
    fileCacheMocks.getFileCache.mockReturnValue({ data: stale, isExpired: true });
    const res = await signalsGET(new NextRequest('http://localhost/api/signals?type=position&strategy=%7B%22minConfidence%22%3A80%7D'));
    const payload = (await getPayload(res)) as unknown as Record<string, unknown>;
    expect(payload.staleMarker).toBe(true);
    // Background regeneration starts (fire-and-forget); give it a microtask/turn.
    await vi.waitFor(() => expect(sodexMocks.getKlines).toHaveBeenCalled(), { timeout: 2_000 });
  });
});
