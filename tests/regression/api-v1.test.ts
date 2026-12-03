/**
 * Historical bug class: the paid V1 API shipped without tier enforcement / response
 * envelope / request-schema limits, and route responses leaked internal error details.
 *
 * Commits covered: 056 (V1 API + subscription groundwork),
 * 098 (deduplicate Zod validation schemas — single source of limits),
 * 072 (sanitize error messages returned to clients).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TIER_CONFIGS,
  isEndpointAllowed,
} from '@/lib/api-v1/tier-limits';
import {
  buildTierResponse,
  filterDataByTier,
  filterSignalsByTier,
} from '@/lib/api-v1/response-builder';
import {
  buildCacheKey,
  clearCache,
  getCachedResponse,
  getStaleResponse,
  setCachedResponse,
} from '@/lib/api-v1/cache';
import { v1ApiError } from '@/lib/api-v1/errors';
import {
  correlationQuerySchema,
  etfFlowQuerySchema,
  marketKlinesQuerySchema,
  marketOrderbookQuerySchema,
  newsQuerySchema,
  signalsQuerySchema,
  systemDataQuerySchema,
} from '@/lib/api-v1/zod-schemas';
import { corsHeaders } from '@/lib/api-auth/cors';
import type { AuthContext, SubscriptionTier } from '@/lib/api-auth/context';
import type { Signal } from '@/lib/types/signal';

function authContext(tier: SubscriptionTier, usageToday = 7): AuthContext {
  return {
    walletAddress: '0x0000000000000000000000000000000000000001',
    normalizedWallet: '0x0000000000000000000000000000000000000001',
    walletProfileId: 'profile-1',
    tier,
    tierConfig: TIER_CONFIGS[tier],
    authMethod: 'session',
    apiKeyId: null,
    usageToday,
    quotaRemaining: 1,
  };
}

function tinySignal(i: number): Signal {
  return {
    id: `sig-${i}`,
    pair: 'BTC/USDC',
    action: 'LONG',
    confidence: 80 - i,
    price: 68000 + i,
    change24h: 1.5,
    reasoning: `reason-${i}`,
    regime: 'TRENDING_UP',
    factors: [],
    confluence: 70,
    dimensions: { etfFlow: 50, sentiment: 50, macro: 50, momentum: 60, treasury: 50 },
    execution: {
      orderType: 'Market',
      entry: 68000,
      takeProfit: 70000,
      stopLoss: 66000,
      riskReward: '1:1',
      positionSize: '2%',
    },
    sources: ['SoDEX Klines'],
    timeAgo: 'just now',
  } as unknown as Signal;
}

afterEach(() => {
  clearCache();
  vi.useRealTimers();
});

describe('tier configuration: monotonic limits and endpoint matrix (commit 056)', () => {
  it('expensive tiers get more quota, tighter rate limits and fresher data', () => {
    expect(TIER_CONFIGS.FREE.requestsPerDay).toBeLessThan(TIER_CONFIGS.PRO.requestsPerDay);
    expect(TIER_CONFIGS.PRO.requestsPerDay).toBeLessThan(Number.POSITIVE_INFINITY);
    expect(TIER_CONFIGS.WHALE.requestsPerDay).toBe(Number.POSITIVE_INFINITY);
    expect(TIER_CONFIGS.FREE.rateLimitPerMin).toBeLessThan(TIER_CONFIGS.PRO.rateLimitPerMin);
    expect(TIER_CONFIGS.PRO.rateLimitPerMin).toBeLessThan(TIER_CONFIGS.WHALE.rateLimitPerMin);
    expect(TIER_CONFIGS.FREE.cacheTtlSeconds).toBeGreaterThan(TIER_CONFIGS.PRO.cacheTtlSeconds);
    expect(TIER_CONFIGS.PRO.cacheTtlSeconds).toBeGreaterThan(TIER_CONFIGS.WHALE.cacheTtlSeconds);
    expect(TIER_CONFIGS.FREE.dataFreshness).toBe('delayed_15m');
    expect(TIER_CONFIGS.WHALE.dataFreshness).toBe('realtime');
    expect(TIER_CONFIGS.FREE.maxApiKeys).toBe(1);
  });

  it('enforces the endpoint matrix', () => {
    expect(isEndpointAllowed('FREE', 'SIGNALS')).toBe(true);
    expect(isEndpointAllowed('FREE', 'BACKTEST')).toBe(false);
    expect(isEndpointAllowed('FREE', 'CORRELATION')).toBe(false);
    expect(isEndpointAllowed('FREE', 'MARKET_ORDERBOOK')).toBe(false);
    expect(isEndpointAllowed('PRO', 'CORRELATION')).toBe(true);
    expect(isEndpointAllowed('PRO', 'SCREENER')).toBe(true);
    expect(isEndpointAllowed('PRO', 'SIGNALS_ANALYZE')).toBe(true);
    expect(isEndpointAllowed('PRO', 'BACKTEST')).toBe(false);
    expect(isEndpointAllowed('WHALE', 'BACKTEST')).toBe(true);
    expect(TIER_CONFIGS.WHALE.allowedEndpoints.size).toBeGreaterThan(
      TIER_CONFIGS.PRO.allowedEndpoints.size,
    );
  });

  it('free signals are capped and stripped of advanced fields (no leakage)', () => {
    const signals = Array.from({ length: 9 }, (_, i) => tinySignal(i));
    const free = filterSignalsByTier(signals, 'FREE');
    expect(free).toHaveLength(5);
    for (const signal of free) {
      expect(signal.reasoning).toBeUndefined();
      expect(signal.factors).toBeUndefined();
      expect(signal.execution).toBeUndefined();
      expect(signal.pair).toBe('BTC/USDC');
    }
    expect(filterSignalsByTier(signals, 'PRO')).toHaveLength(9);
    expect(filterSignalsByTier(signals, 'WHALE')).toHaveLength(9);
    expect(filterDataByTier('news', { articles: [] }, 'FREE')).toMatchObject({ _delayed: true });
  });
});

describe('buildTierResponse: meta envelope + tier cache headers (commits 056/072)', () => {
  it('returns success envelope with quota meta and no-store for WHALE', async () => {
    const res = buildTierResponse({ ok: true }, authContext('WHALE', 3), 'SIGNALS');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Cache')).toBe('MISS');
    expect(res.headers.get('X-Data-Freshness')).toBe('realtime');
    expect(res.headers.get('X-RateLimit-Limit')).toBe('120');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ ok: true });
    const meta = body.meta as Record<string, unknown>;
    expect(meta.tier).toBe('WHALE');
    expect(meta.quotaLimit).toBe(-1); // Infinity serialized as -1
    expect(meta.quotaUsed).toBe(3);
  });

  it('uses tier TTL for cached lower tiers', async () => {
    const res = buildTierResponse({}, authContext('PRO'), 'SIGNALS', Date.now());
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=60');
    expect(res.headers.get('X-Cache')).toBe('HIT');
  });
});

describe('tier-aware response cache (commit 056)', () => {
  it('expires entries according to tier TTL', () => {
    let now = Date.parse('2026-12-03T00:00:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      setCachedResponse('k1', { value: 1 }, 'FREE');
      expect(getCachedResponse('k1')).toEqual({ value: 1 });
      now += 14 * 60_000;
      expect(getCachedResponse('k1')).toEqual({ value: 1 });
      now += 2 * 60_000;
      // Stale lookup still serves last known data for degraded mode (checked
      // before the expiring read deletes the entry).
      expect(getStaleResponse('k1')).toEqual({ value: 1 });
      expect(getCachedResponse('k1')).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('scopes cache keys by endpoint, query and tier', () => {
    const a = buildCacheKey('SIGNALS', 'type=swing', 'FREE');
    const b = buildCacheKey('SIGNALS', 'type=swing', 'PRO');
    const c = buildCacheKey('SIGNALS', 'type=intraday', 'FREE');
    expect(new Set([a, b, c]).size).toBe(3);
    expect(a).toContain('SIGNALS');
    expect(a).toContain('FREE');
  });
});

describe('v1ApiError: stable error envelope + doc anchors (commit 056)', () => {
  it('maps codes to status, doc URL and retry hint', async () => {
    const res = v1ApiError('QUOTA_EXCEEDED', undefined, { retryAfter: 42, tier: 'FREE' });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('42');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string; docUrl: string };
      meta: { retryAfter: number };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('QUOTA_EXCEEDED');
    expect(body.error.docUrl).toContain('#quota-exceeded');
    expect(body.meta.retryAfter).toBe(42);

    expect(v1ApiError('AUTH_REQUIRED').status).toBe(401);
    expect(v1ApiError('TIER_FORBIDDEN').status).toBe(403);
    expect(v1ApiError('NOT_FOUND').status).toBe(404);
    expect(v1ApiError('SERVER_ERROR').status).toBe(500);
  });
});

describe('zod query schemas: single source of limits (commit 098)', () => {
  it('applies defaults and clamps pagination/limits', () => {
    expect(signalsQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(signalsQuerySchema.parse({ limit: '100' }).limit).toBe(100);
    expect(signalsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(signalsQuerySchema.safeParse({ type: 'daytrading' }).success).toBe(false);

    expect(marketKlinesQuerySchema.parse({ symbol: 'vBTC_vUSDC' })).toMatchObject({
      interval: '1h',
      limit: 100,
    });
    expect(marketOrderbookQuerySchema.parse({ symbol: 'vBTC_vUSDC' })).toMatchObject({ limit: 20 });
    expect(marketOrderbookQuerySchema.safeParse({ symbol: 'vBTC_vUSDC', limit: '101' }).success).toBe(false);
    expect(etfFlowQuerySchema.parse({}).limit).toBe(30);
    expect(etfFlowQuerySchema.safeParse({ limit: '201' }).success).toBe(false);
    expect(newsQuerySchema.parse({})).toMatchObject({ page: 1, pageSize: 10 });
    expect(newsQuerySchema.safeParse({ pageSize: '51' }).success).toBe(false);
  });

  it('validates symbol format against injection-ish input', () => {
    expect(marketKlinesQuerySchema.safeParse({ symbol: 'BTC/USDC' }).success).toBe(true);
    expect(marketKlinesQuerySchema.safeParse({ symbol: 'BTC USDC' }).success).toBe(false);
    expect(marketKlinesQuerySchema.safeParse({ symbol: '<script>' }).success).toBe(false);
    expect(marketKlinesQuerySchema.safeParse({ symbol: '' }).success).toBe(false);
  });

  it('correlation schema requires a bounded symbol list and applies defaults', () => {
    const parsed = correlationQuerySchema.parse({ symbols: 'vBTC_vUSDC,vETH_vUSDC' });
    expect(parsed).toMatchObject({ limit: 100, timeframe: '1h' });
    expect(correlationQuerySchema.safeParse({}).success).toBe(false);
    expect(correlationQuerySchema.safeParse({ symbols: 'x'.repeat(201) }).success).toBe(false);
  });

  it('system-data include parsing drops unknown modules', () => {
    expect(systemDataQuerySchema.parse({}).include).toEqual(['signals', 'market']);
    expect(systemDataQuerySchema.parse({ include: 'signals,bogus,news' }).include).toEqual([
      'signals',
      'news',
    ]);
  });
});

describe('cors headers are tier-aware (commit 056)', () => {
  it('sets max-age by tier and a fixed allowlist', () => {
    expect(corsHeaders('https://app.example', 'FREE')['Access-Control-Max-Age']).toBe('600');
    expect(corsHeaders('https://app.example', 'PRO')['Access-Control-Max-Age']).toBe('3600');
    expect(corsHeaders('https://app.example', 'WHALE')['Access-Control-Max-Age']).toBe('7200');
    const headers = corsHeaders('https://app.example', 'FREE');
    expect(headers['Access-Control-Allow-Methods']).toContain('GET');
    expect(headers['Access-Control-Allow-Headers']).toContain('Authorization');
  });
});
