/**
 * Historical bug class: SoDEX calls without timeouts hung signal generation for
 * minutes, and unbounded parallel requests tripped rate limits / 5-8s timeouts.
 *
 * Commits covered: 049 (bounded timeouts on all SoDEX fetch calls),
 * 097 (bounded concurrency for upstream bursts — same root cause in SoDEX client),
 * 020/026 (symbol normalization used by orderbook/chart routes).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SodexModule = typeof import('@/lib/sodex');
type PerpsModule = typeof import('@/lib/sodex-perps');

const envSnapshot = {
  network: process.env.SODEX_NETWORK,
  keyName: process.env.SODEX_API_KEY_NAME,
};

beforeEach(() => {
  vi.resetModules();
  delete process.env.SODEX_NETWORK;
  delete process.env.SODEX_API_KEY_NAME;
});

afterEach(() => {
  process.env.SODEX_NETWORK = envSnapshot.network;
  process.env.SODEX_API_KEY_NAME = envSnapshot.keyName;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** fetch mock that never resolves but rejects when the caller aborts. */
function abortableHangingFetch() {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      }),
  );
}

describe('SoDEX spot client timeouts (commit 049)', () => {
  it('aborts a hung ticker request after the bounded timeout instead of hanging', async () => {
    vi.useFakeTimers();
    const fetchMock = abortableHangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const sodex: SodexModule = await import('@/lib/sodex');

    const pending = sodex.getTickers();
    const assertion = expect(pending).rejects.toThrow(/abort/i);
    // No abort before the deadline.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Abort once the client deadline elapses.
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it('passes an AbortSignal on every request', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const sodex: SodexModule = await import('@/lib/sodex');
    await sodex.getTickers();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(
      ((init.headers ?? {}) as Record<string, string>).Accept,
    ).toBe('application/json');
  });

  it('caches identical reads for 10s (throttle) then refreshes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ symbol: 'vBTC_vUSDC' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const sodex: SodexModule = await import('@/lib/sodex');

    await sodex.getTickers();
    await sodex.getTickers();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_001);
    await sodex.getTickers();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces HTTP errors instead of caching a broken payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('upstream down', { status: 503 })),
    );
    const sodex: SodexModule = await import('@/lib/sodex');
    await expect(sodex.getTickers()).rejects.toThrow('SoDEX 503');
  });

  it('never exceeds 6 concurrent upstream requests (commit 097)', async () => {
    let active = 0;
    let maxActive = 0;
    const fetchMock = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const sodex: SodexModule = await import('@/lib/sodex');
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => sodex.getKlines(`vC${i}_vUSDC`, '1h', 100)),
    );
    expect(fetchMock).toHaveBeenCalledTimes(12);
    expect(maxActive).toBeLessThanOrEqual(6);
  });
});

describe('SoDEX perps client timeouts (commit 049)', () => {
  it('aborts a hung perps request after 8s', async () => {
    vi.useFakeTimers();
    const fetchMock = abortableHangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const perps: PerpsModule = await import('@/lib/sodex-perps');
    const pending = perps.getPerpsTickers();
    const assertion = expect(pending).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(7_999);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it('rejects API envelopes with non-zero code instead of returning undefined', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: 500, message: 'perps error' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    const perps: PerpsModule = await import('@/lib/sodex-perps');
    await expect(perps.getPerpsTickers()).rejects.toThrow('perps error');
  });

  it('parses a successful envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: 0, data: [{ symbol: 'BTC-USD' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    const perps: PerpsModule = await import('@/lib/sodex-perps');
    await expect(perps.getPerpsTickers()).resolves.toEqual([{ symbol: 'BTC-USD' }]);
  });
});

describe('toPerpsSymbol: display pair -> SoDEX perps symbol (commits 020/026)', () => {
  it('normalizes spot-style and perps-style symbols', async () => {
    const perps: PerpsModule = await import('@/lib/sodex-perps');
    expect(perps.toPerpsSymbol('vBTC_vUSDC')).toBe('BTC-USD');
    expect(perps.toPerpsSymbol('BTC/USDC')).toBe('BTC-USD');
    expect(perps.toPerpsSymbol('btc/usdc')).toBe('BTC-USD');
    expect(perps.toPerpsSymbol('BTC-USDC')).toBe('BTC-USD');
    expect(perps.toPerpsSymbol('  vXLM_vUSDC ')).toBe('XLM-USD');
    expect(perps.toPerpsSymbol('ETH')).toBe('ETH-USD');
  });

  it('rejects empty/invalid symbol input', async () => {
    const perps: PerpsModule = await import('@/lib/sodex-perps');
    expect(() => perps.toPerpsSymbol('')).toThrow(/required/);
    expect(() => perps.toPerpsSymbol(' USD')).not.toThrow();
    expect(perps.perpsBaseSymbol('vSOL_vUSDC')).toBe('SOL');
  });
});
