/**
 * Historical bug class: stale/mock API data reaching the browser, routes returning
 * uncacheable-looking or leaking payloads, and the client hanging forever when the
 * server took too long.
 *
 * Commits covered: 008 (no-store cache headers + response envelope + client no-store),
 * 039 (client fetch timeout guards / maxDuration),
 * 072 (sanitized error payloads + generic failure messages),
 * 094/100 (SWR semantics are exercised through the shared server cache in route tests).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonNoCache } from '@/lib/api/no-cache';
import { apiError, apiSuccess } from '@/lib/api/response';
import { parseApiResponse, unwrapApiResponse } from '@/lib/api/client';
import { fetchAISignal, fetchSignals } from '@/lib/api/signals';
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit';
import { jsonResponse } from './helpers';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('jsonNoCache: every API route is uncacheable (commit 008)', () => {
  it('sets no-store headers and never lets a proxy revalidate', async () => {
    const res = jsonNoCache({ hello: 'world' });
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(res.headers.get('Cache-Control')).toContain('must-revalidate');
    expect(res.headers.get('Pragma')).toBe('no-cache');
    expect(res.headers.get('Expires')).toBe('0');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ hello: 'world' });
  });

  it('wraps arrays so clients never see a bare payload drift', async () => {
    const res = jsonNoCache([1, 2, 3]);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.success).toBe(true);
    expect(body.data).toEqual([1, 2, 3]);
  });

  it('keeps error payloads machine-readable and marked as failures', async () => {
    const res = jsonNoCache({ error: 'symbol required' }, { status: 400 });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.success).toBe(false);
    expect(body.error).toBe('symbol required');
  });

  it('passes already-enveloped payloads through unchanged', () => {
    const envelope = { success: true as const, data: { x: 1 }, message: '' };
    return jsonNoCache(envelope).json().then((body) => {
      expect(body).toEqual(envelope);
    });
  });
});

describe('apiSuccess / apiError helpers (commit 072)', () => {
  it('emit the shared envelope', async () => {
    const ok = apiSuccess({ price: 1 }, 'fetched');
    const okBody = (await ok.json()) as Record<string, unknown>;
    expect(okBody).toMatchObject({ success: true, message: 'fetched' });

    const bad = apiError('nope', 422);
    expect(bad.status).toBe(422);
    const badBody = (await bad.json()) as Record<string, unknown>;
    expect(badBody).toEqual({ success: false, error: 'nope' });
  });
});

describe('parseApiResponse: tolerant client-side unwrapping (commits 008/072)', () => {
  it('unwraps success envelopes and throws server error messages', async () => {
    await expect(
      parseApiResponse(jsonResponse({ success: true, data: { signals: [] }, message: '' })),
    ).resolves.toEqual({ signals: [] });

    await expect(
      parseApiResponse(jsonResponse({ success: false, error: 'upstream down' }, 502)),
    ).rejects.toThrow('upstream down');

    await expect(parseApiResponse(jsonResponse({ error: 'legacy error' }, 500))).rejects.toThrow(
      'legacy error',
    );
    await expect(parseApiResponse(jsonResponse({}, 500))).rejects.toThrow('HTTP 500');
  });

  it('passes legacy unwrapped bodies through for backwards compatibility', async () => {
    await expect(parseApiResponse(jsonResponse([{ pair: 'BTC/USDC' }]))).resolves.toEqual([
      { pair: 'BTC/USDC' },
    ]);
    expect(unwrapApiResponse({ success: true, data: 7, message: '' })).toBe(7);
    expect(() => unwrapApiResponse({ success: false, error: 'bad' })).toThrow('bad');
  });
});

describe('client fetch helpers: cache-busting and bounded wait (commits 008/039)', () => {
  it('fetchSignals sends cache: no-store and propagates the trading type', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ success: true, data: { signals: [] }, message: '' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchSignals('swing');
    expect(result).toEqual({ signals: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/signals?');
    expect(url).toContain('type=swing');
    expect(init.cache).toBe('no-store');
    // No custom timeout signal for the plain signals read (browser defaults);
    // the AI analyze call is the one that gets the 90s AbortController.
    expect(init.signal).toBeUndefined();
  });

  it('fetchAISignal aborts after 90s instead of hanging forever', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('This operation was aborted', 'AbortError'));
            });
          }),
      ),
    );
    const pending = fetchAISignal('BTC', { includeAI: false });
    const assertion = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(90_000);
    await assertion;
  });

  it('analyze route declares a longer serverless budget (commit 039)', async () => {
    const route = await import('@/app/api/signals/analyze/route');
    expect(route.maxDuration).toBe(60);
    expect(route.dynamic).toBe('force-dynamic');
  });
});

describe('rate limit buckets (commit 072 hardening)', () => {
  it('resolves the client IP from proxy headers', () => {
    expect(getClientIp(new Request('http://x', { headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' } }))).toBe('1.2.3.4');
    expect(getClientIp(new Request('http://x', { headers: { 'x-real-ip': '9.9.9.9' } }))).toBe('9.9.9.9');
    expect(getClientIp(new Request('http://x'))).toBe('unknown');
  });

  it('returns a 429 with Retry-After once the bucket is exhausted', async () => {
    const ip = '203.0.113.77';
    const makeReq = () => new Request('http://x', { headers: { 'x-forwarded-for': ip } });
    for (let i = 0; i < 10; i++) {
      expect(checkRateLimit(makeReq(), 'orders')).toBeNull();
    }
    const limited = checkRateLimit(makeReq(), 'orders');
    expect(limited).toBeInstanceOf(Response);
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get('Retry-After'))).toBeGreaterThan(0);
    const body = (await limited!.json()) as Record<string, unknown>;
    expect(body.success).toBe(false);
    expect(String(body.error)).toContain('Too many requests');
  });
});
