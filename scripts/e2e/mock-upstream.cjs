/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Preload module for the end-to-end route benchmark.
 *
 * Patches globalThis.fetch so the Next.js server sees deterministic synthetic
 * Hyperliquid public-info data (wave-4 data source) with no real network calls.
 * Optional fixed latency simulates real-world upstream RTT.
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

const COINS = ['BTC', 'ETH', 'SOL', 'AVAX', 'LINK', 'DOGE', 'ADA', 'XRP', 'BNB', 'PAXG'];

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

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function basePrice(coin) {
  return 20 + (hash(coin) % 5000) / 100;
}

const INTERVAL_MS = {
  '1m': 60e3, '3m': 180e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3,
  '1h': 3600e3, '2h': 7200e3, '4h': 14400e3, '8h': 28800e3, '12h': 43200e3,
  '1d': 86400e3, '3d': 259200e3, '1w': 604800e3, '1M': 2592000e3,
};

function makeCandles(coin, interval, startTime, endTime) {
  const rnd = mulberry32(hash(`${coin}:${interval}`));
  const step = INTERVAL_MS[interval] ?? 3600e3;
  const from = Number(startTime) || Date.now() - 100 * step;
  const to = Number(endTime) || Date.now();
  const start = Math.floor(from / step) * step;
  const count = Math.min(1000, Math.max(1, Math.ceil((to - start) / step) + 1));
  let price = basePrice(coin);
  const out = [];
  for (let i = 0; i < count; i++) {
    const drift = Math.sin(i / 17) * 0.0004 + Math.cos(i / 41) * 0.0002;
    price = Math.max(0.01, price * (1 + drift + (rnd() - 0.5) * 0.004));
    const open = price * (1 + (rnd() - 0.5) * 0.001);
    const high = Math.max(open, price) * (1 + rnd() * 0.003);
    const low = Math.min(open, price) * (1 - rnd() * 0.003);
    const t = start + i * step;
    out.push({
      t,
      T: t + step - 1,
      s: coin,
      i: interval,
      o: open.toFixed(6),
      c: price.toFixed(6),
      h: high.toFixed(6),
      l: low.toFixed(6),
      v: (100 + rnd() * 900).toFixed(5),
      n: 10 + Math.floor(rnd() * 500),
    });
  }
  return out;
}

function makeMetaAndCtxs() {
  const universe = COINS.map((name) => ({ name, szDecimals: 2, maxLeverage: 20 }));
  const contexts = COINS.map((coin) => {
    const mark = basePrice(coin);
    const prev = mark * (1 + (hash(`prev:${coin}`) % 400 - 200) / 10000);
    return {
      funding: (((hash(`fund:${coin}`) % 200) - 100) / 1e6).toString(),
      openInterest: (hash(`oi:${coin}`) % 5000 + 100).toString(),
      prevDayPx: prev.toFixed(6),
      dayNtlVlm: (hash(`ntl:${coin}`) % 900000 + 100000).toString(),
      dayBaseVlm: (hash(`vol:${coin}`) % 9000 + 1000).toString(),
      markPx: mark.toFixed(6),
      midPx: (mark * 1.0001).toFixed(6),
      oraclePx: mark.toFixed(6),
      premium: '0.0001',
    };
  });
  return [universe, contexts];
}

function toMetaAndAssetCtxsPayload() {
  const [universe, contexts] = makeMetaAndCtxs();
  // Real Hyperliquid shape: [{ universe: [...] }, [ctx, ...]]
  return [{ universe }, contexts];
}

function makeL2Book(coin) {
  const rnd = mulberry32(hash(`ob:${coin}`));
  const mid = basePrice(coin);
  const bids = [];
  const asks = [];
  for (let i = 0; i < 20; i++) {
    bids.push({ px: (mid * (1 - 0.0005 * (i + 1))).toFixed(6), sz: (rnd() * 5 + 0.1).toFixed(5), n: 1 + Math.floor(rnd() * 5) });
    asks.push({ px: (mid * (1 + 0.0005 * (i + 1))).toFixed(6), sz: (rnd() * 5 + 0.1).toFixed(5), n: 1 + Math.floor(rnd() * 5) });
  }
  return { coin, time: Date.now(), levels: [bids, asks] };
}

function makeRecentTrades(coin) {
  const rnd = mulberry32(hash(`trades:${coin}`));
  const base = basePrice(coin);
  return Array.from({ length: 100 }, (_, i) => ({
    coin,
    side: rnd() > 0.5 ? 'B' : 'A',
    px: (base * (1 + (rnd() - 0.5) * 0.002)).toFixed(6),
    sz: (rnd() * 10 + 0.01).toFixed(5),
    time: Date.now() - i * 1000,
    tid: 900000 + i,
    hash: `0x${i.toString(16).padStart(64, '0')}`,
  }));
}

function pickJson(url, init) {
  const u = new URL(url);
  if (u.hostname !== 'api.hyperliquid.xyz') return null;

  let req = {};
  try {
    req = JSON.parse((init && init.body) || '{}');
  } catch {
    req = {};
  }

  switch (req.type) {
    case 'metaAndAssetCtxs':
      return toMetaAndAssetCtxsPayload();
    case 'meta':
      return { universe: makeMetaAndCtxs()[0] };
    case 'allMids':
      return Object.fromEntries(COINS.map((coin) => [coin, basePrice(coin).toFixed(6)]));
    case 'candleSnapshot': {
      const r = req.req || {};
      return makeCandles(String(r.coin || 'BTC'), String(r.interval || '1h'), r.startTime, r.endTime);
    }
    case 'l2Book':
      return makeL2Book(String(req.coin || 'BTC'));
    case 'recentTrades':
      return makeRecentTrades(String(req.coin || 'BTC'));
    case 'clearinghouseState':
      return {
        marginSummary: { accountValue: '10000.0', totalNtlPos: '0.0', totalRawUsd: '10000.0', totalMarginUsed: '0.0' },
        withdrawable: '10000.0',
        assetPositions: [],
        time: Date.now(),
      };
    default:
      return {};
  }
}

globalThis.fetch = async function mockFetch(input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  let body;
  try {
    body = pickJson(url, init);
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
