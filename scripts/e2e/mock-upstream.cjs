/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Preload module for the end-to-end route benchmark.
 *
 * Patches globalThis.fetch so the Next.js server sees deterministic synthetic
 * upstream data (SoDEX spot/perps, SoSoValue, Hyperliquid) with no real network
 * calls. Optional fixed latency simulates real-world upstream RTT.
 *
 * Usage: NODE_OPTIONS="--require /abs/path/mock-upstream.cjs" next start -p PORT
 * Env:
 *   MOCK_LATENCY_MS   fixed delay per upstream request (default 0)
 *   MOCK_LOG_FILE     append one JSON line per upstream request (optional)
 */
'use strict';

const fs = require('node:fs');

const realFetch = globalThis.fetch.bind(globalThis);
const latency = Number(process.env.MOCK_LATENCY_MS || '0');
const logFile = process.env.MOCK_LOG_FILE || '';

function delay(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSymbol(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function fmt(n) {
  return n.toFixed(6);
}

function makeKlines(symbol, interval, limit) {
  const rnd = mulberry32(hashSymbol(`${symbol}:${interval}`));
  const base = 20 + (hashSymbol(symbol) % 5000) / 100;
  let price = base;
  const out = [];
  const intervalMs = interval.includes('m') ? 60_000 : interval.includes('h') ? 3_600_000 : 86_400_000;
  const start = 1_700_000_000_000 - limit * intervalMs;
  for (let i = 0; i < limit; i++) {
    const drift = Math.sin(i / 17) * 0.0004 + Math.cos(i / 41) * 0.0002;
    price = Math.max(0.01, price * (1 + drift + (rnd() - 0.5) * 0.004));
    const open = price * (1 + (rnd() - 0.5) * 0.001);
    const high = Math.max(open, price) * (1 + rnd() * 0.003);
    const low = Math.min(open, price) * (1 - rnd() * 0.003);
    const vol = 100 + rnd() * 900;
    out.push({
      t: start + i * intervalMs,
      o: fmt(open),
      h: fmt(high),
      l: fmt(low),
      c: fmt(price),
      v: vol.toFixed(4),
      q: (vol * price).toFixed(4),
    });
  }
  return out;
}

function makeOrderbook(symbol) {
  const rnd = mulberry32(hashSymbol(`ob:${symbol}`));
  const mid = 20 + (hashSymbol(symbol) % 5000) / 100;
  const bids = [];
  const asks = [];
  for (let i = 0; i < 20; i++) {
    bids.push([fmt(mid * (1 - 0.0005 * (i + 1))), (rnd() * 5 + 0.1).toFixed(4)]);
    asks.push([fmt(mid * (1 + 0.0005 * (i + 1))), (rnd() * 5 + 0.1).toFixed(4)]);
  }
  return { lastUpdateId: 123456, bids, asks };
}

function makeTrades(symbol, limit) {
  const rnd = mulberry32(hashSymbol(`trades:${symbol}`));
  const base = 20 + (hashSymbol(symbol) % 5000) / 100;
  const out = [];
  for (let i = 0; i < limit; i++) {
    out.push({
      t: 900000 + i,
      T: 1_700_000_000_000 + i * 1000,
      s: symbol,
      S: rnd() > 0.5 ? 'BUY' : 'SELL',
      p: fmt(base * (1 + (rnd() - 0.5) * 0.002)),
      q: (rnd() * 10 + 0.01).toFixed(4),
    });
  }
  return out;
}

function makePerpsTickers() {
  const out = [];
  for (const base of ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'AVAX', 'LINK', 'ADA']) {
    const mid = 20 + (hashSymbol(base) % 5000) / 100;
    out.push({
      symbol: `${base}-USD`,
      lastPx: fmt(mid),
      openPx: fmt(mid * 0.99),
      highPx: fmt(mid * 1.02),
      lowPx: fmt(mid * 0.98),
      volume: '1000',
      quoteVolume: '100000',
      change: fmt(mid * 0.01),
      changePct: 1.23,
      askPx: fmt(mid * 1.0001),
      askSz: '1',
      bidPx: fmt(mid * 0.9999),
      bidSz: '1',
      openTime: 1_700_000_000_000,
      closeTime: 1_700_003_600_000,
      fundingRate: '0.0001',
      nextFundingTime: 1_700_003_600_000,
      indexPrice: fmt(mid),
      markPrice: fmt(mid),
      openInterest: '12345',
    });
  }
  return out;
}

function ok(data) {
  return { code: 0, data };
}

function pickJson(url) {
  const u = new URL(url);
  const host = u.hostname;
  const path = u.pathname;

  // ── SoDEX spot ──
  if (host === 'mainnet-gw.sodex.dev' && path.startsWith('/api/v1/spot/')) {
    const symbolMatch = path.match(/\/markets\/([^/]+)\/(klines|orderbook|trades)$/);
    if (symbolMatch) {
      const symbol = decodeURIComponent(symbolMatch[1]);
      const kind = symbolMatch[2];
      if (kind === 'klines') {
        const interval = u.searchParams.get('interval') || '1h';
        const limit = Number(u.searchParams.get('limit') || '250');
        return { data: makeKlines(symbol, interval, limit) };
      }
      if (kind === 'orderbook') return { data: makeOrderbook(symbol) };
      return { data: makeTrades(symbol, Number(u.searchParams.get('limit') || '100')) };
    }
    if (path.endsWith('/markets/tickers')) return { data: [] };
    if (path.endsWith('/markets/symbols')) return { data: [] };
    return { data: [] };
  }

  // ── SoDEX perps ──
  if (host === 'mainnet-gw.sodex.dev' && path.startsWith('/api/v1/perps/')) {
    if (path.endsWith('/markets/tickers')) return { code: 0, data: makePerpsTickers() };
    return { code: 0, data: [] };
  }

  // ── Hyperliquid ──
  if (host === 'api.hyperliquid.xyz') {
    const universe = makePerpsTickers().map((t) => ({ name: t.symbol.split('-')[0] }));
    const contexts = universe.map((_, i) => ({ funding: i % 2 === 0 ? '0.0001' : '-0.00012' }));
    return [ { universe }, contexts ];
  }

  // ── SoSoValue ──
  if (host === 'openapi.sosovalue.com') {
    if (path.endsWith('/etfs/summary-history')) {
      const today = Date.now();
      return ok(
        Array.from({ length: 5 }, (_, i) => ({
          date: new Date(today - i * 86_400_000).toISOString().slice(0, 10),
          total_net_inflow: 100_000_000 - i * 7_000_000,
          total_value_traded: 900_000_000 + i * 11_000_000,
          total_net_assets: 60_000_000_000 + i * 120_000_000,
          cum_net_inflow: 40_000_000_000 + i * 90_000_000,
        })),
      );
    }
    if (path.endsWith('/macro/events')) {
      return ok(
        Array.from({ length: 3 }, (_, i) => ({
          date: new Date(Date.now() + (i + 1) * 86_400_000).toISOString().slice(0, 10),
          events: ['CPI release', 'FOMC minutes', 'Nonfarm payrolls'][i],
        })),
      );
    }
    if (path.endsWith('/btc-treasuries')) {
      return ok(
        ['MSTR', 'TSLA', 'MARA', 'HUT', 'COIN'].map((ticker, i) => ({
          ticker,
          name: `Company ${i}`,
          list_location: 'US',
        })),
      );
    }
    if (path.includes('/btc-treasuries/') && path.endsWith('/purchase-history')) {
      return ok(
        Array.from({ length: 10 }, (_, i) => ({
          date: new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10),
          ticker: decodeURIComponent(path.split('/')[4] || 'MSTR'),
          btc_holding: 1000 + i * 10,
          btc_acq: 50,
          acq_cost: 2_000_000,
          avg_btc_cost: 40_000,
        })),
      );
    }
    if (path.endsWith('/news/hot')) {
      return ok({
        list: Array.from({ length: 20 }, (_, i) => ({
          id: 1000 + i,
          source_link: `https://example.com/${i}`,
          release_time: Date.now() - i * 3_600_000,
          title: i % 2 === 0 ? 'Bitcoin ETF inflows accelerate' : 'Macro risk-off sentiment returns',
          content: 'Synthetic benchmark news item for route benchmarks.',
          matched_currencies: [{ currency_id: '1673723677362319866', symbol: 'btc' }],
          tags: [{ name: i % 2 === 0 ? 'bullish' : 'bearish' }],
        })),
        page: 1,
        page_size: 20,
        total: 20,
      });
    }
    if (/\/indices\/[^/]+\/market-snapshot$/.test(path)) {
      return ok({ price: 100000, change_pct_24h: 1.5, roi_7d: 3, roi_1m: 8, roi_3m: 20, roi_1y: 120, ytd: 40 });
    }
    if (/\/currencies\/[^/]+\/market-snapshot$/.test(path)) {
      return ok({
        price: 100000,
        change_pct_24h: 1.5,
        turnover_24h: 30_000_000_000,
        marketcap: 2_000_000_000_000,
        high_24h: 101000,
        low_24h: 98000,
        ath: 110000,
        down_from_ath: '-9.1%',
        marketcap_rank: 1,
      });
    }
    if (path.endsWith('/currencies')) return ok([]);
    return ok(null);
  }

  // ── unrealised / anything else: passthrough (should not happen offline) ──
  return null;
}

globalThis.fetch = async function mockFetch(input) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  let body;
  try {
    body = pickJson(url);
  } catch {

    body = null;
  }
  if (body === null) return realFetch(input, init);

  await delay(latency);

  if (logFile) {
    try {
      fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), url }) + '\n');
    } catch {
      /* logging is best-effort */
    }
  }

  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
