/**
 * Historical bug class: the in-app signal log streamed simulated/fake analysis
 * (hardcoded EMA/RSI/order-flow lines and a fake confluence score), showed no real
 * market data when SoDEX was reachable, and did not alternate real market data with
 * live signal analysis.
 *
 * Commits covered: 084 (SSE feed backed by real SoDEX market data),
 * 085 (remove simulated signal data — real market data only),
 * 088 (alternate real market data with live signal analysis),
 * 113 (log feed synced with the live decision hero: sorted board, NO TRADE for HOLD).
 *
 * Note: the route later became a proxy over the internal /api routes (rather than
 * duplicating ticker parsing); this test pins the observable contract that matters:
 * only real upstream data is logged, nothing is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as signalLogGET } from '@/app/api/signal-log/route';
import { jsonResponse, parseSse, readSseChunks } from './helpers';

interface LogEntry {
  ts: string;
  type: 'DATA' | 'SIGNAL' | 'RECALC' | 'WARNING' | 'ERROR';
  emoji: string;
  msg: string;
}

interface UpstreamOverrides {
  tickers?: () => Promise<Response>;
  orders?: () => Promise<Response>;
  signals?: () => Promise<Response>;
}

function upstreamFetch(overrides: UpstreamOverrides = {}) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/market/tickers')) {
      return overrides.tickers
        ? overrides.tickers()
        : jsonResponse({ success: true, data: [{ symbol: 'vBTC_vUSDC', lastPx: '68000', changePct: 2.5 }] });
    }
    if (url.includes('/api/orders')) {
      return overrides.orders ? overrides.orders() : jsonResponse({ success: true, data: [] });
    }
    if (url.includes('/api/signals')) {
      return overrides.signals
        ? overrides.signals()
        : jsonResponse({
            success: true,
            data: {
              engine: 'v3',
              updated: 123,
              sources: {
                news: true,
                etf: true,
                macro: true,
                treasuries: true,
                treasuryActivity: true,
                primaryTF: '1H',
              },
              signals: [
                { pair: 'ETH/USDC', action: 'LONG', confidence: 88, confluence: 80, regime: 'TRENDING_UP' },
                { pair: 'BTC/USDC', action: 'HOLD', confidence: 70 },
                { pair: 'SOL/USDC', action: 'SHORT', confidence: 60 },
              ],
            },
          });
    }
    return jsonResponse({ success: true, data: [] });
  });
}

async function collectEntries(expected: number): Promise<LogEntry[]> {
  const res = await signalLogGET(new Request('http://localhost/api/signal-log'));
  expect(res.status).toBe(200);
  expect(res.headers.get('Content-Type')).toBe('text/event-stream');
  const text = await readSseChunks(res, { count: expected, timeoutMs: 4_000, settleMs: 25 });
  return parseSse(text) as unknown as LogEntry[];
}

beforeEach(() => {
  vi.stubGlobal('fetch', upstreamFetch());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('signal-log SSE stream: real data only (commits 084/085/088/113)', () => {
  it('opens the stream, logs real upstream route calls, then live signal analysis', async () => {
    const entries = await collectEntries(10);

    expect(entries[0].msg).toBe('GET /api/signal-log 200 stream open');
    expect(entries[1].msg).toMatch(/^GET \/api\/market\/tickers 200 in \d+ms$/);
    expect(entries[2].msg).toMatch(/^GET \/api\/orders 200 in \d+ms$/);

    const recalc = entries.find((entry) => entry.type === 'RECALC');
    expect(recalc?.msg).toContain('Confluence V3 update — 3 pairs analyzed');

    const sources = entries.find((entry) => entry.msg.startsWith('Sources:'));
    expect(sources?.msg).toContain('news on');
    expect(sources?.msg).toContain('ETF on');

    const board = entries.find((entry) => entry.msg.startsWith('Actionable board'));
    expect(board?.msg).toBe('Actionable board — 3 pair setups ready');

    const signalLines = entries.filter((entry) => entry.type === 'SIGNAL' && !entry.msg.startsWith('Actionable'));
    expect(signalLines).toHaveLength(3);
    // Commit 113: sorted by confidence descending for the live decision hero.
    expect(signalLines[0].msg).toContain('ETH/USDC LONG 88%');
    expect(signalLines[0].msg).toContain('confluence 80');
    expect(signalLines[0].msg).toContain('TRENDING UP');
    // HOLD is rendered as NO TRADE (never a raw N/A placeholder).
    expect(signalLines[1].msg).toContain('BTC/USDC NO TRADE 70%');
    expect(signalLines[2].msg).toContain('SOL/USDC SHORT 60%');
  });

  it('never emits the old simulated analysis lines (commit 085)', async () => {
    const entries = await collectEntries(10);
    const joined = entries.map((entry) => entry.msg).join('\n');
    expect(joined).not.toContain('EMA20 > EMA50');
    expect(joined).not.toContain('delta +$4.2M');
    expect(joined).not.toContain('Confluence score: 68/100');
    expect(joined).not.toContain('Trade setup: trend_continuation');
    expect(joined).not.toContain('Quality: raw 72%');
    // Every timestamp is a real clock value, not a placeholder.
    for (const entry of entries) expect(entry.ts).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it('reports upstream failures as ERROR entries instead of inventing data', async () => {
    vi.stubGlobal(
      'fetch',
      upstreamFetch({
        tickers: async () => new Response('gateway down', { status: 503 }),
        orders: async () => Promise.reject(new Error('network down')),
        signals: async () => Promise.reject(new Error('signals down')),
      }),
    );
    const entries = await collectEntries(3);
    const tickerLine = entries.find((entry) => entry.msg.includes('/api/market/tickers'));
    expect(tickerLine?.type).toBe('ERROR');
    expect(tickerLine?.msg).toContain('503');
    const ordersLine = entries.find((entry) => entry.msg.includes('/api/orders'));
    expect(ordersLine?.type).toBe('ERROR');
    // Network-level failure has no HTTP status => ERR marker.
    expect(ordersLine?.msg).toContain('ERR');
    // No fabricated market/signal lines after the failures.
    expect(entries.filter((entry) => entry.type === 'SIGNAL')).toHaveLength(0);
  });

  it('declares the edge runtime and streaming headers', async () => {
    const res = await signalLogGET(new Request('http://localhost/api/signal-log'));
    expect(res.headers.get('Cache-Control')).toContain('no-cache');
    await res.body?.cancel();
  });
});
