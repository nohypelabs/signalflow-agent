// Deterministic benchmark fixtures for the SignalFlow signal engine.
// Everything here is seeded: same seed + regime + bars => byte-identical OHLCV.
// No wall-clock timestamps are generated (fixed epochs only), so engine inputs
// stay stable across runs and machines.
import type { SoDEXKline, OrderBook } from "@/lib/sodex-types";
import type { SoDEXPerpsTicker } from "@/lib/sodex-perps";
import type { SoDEXTrade } from "@/lib/types/trade";
import type { NewsItem, MarketSnapshot } from "@/lib/sosovalue";

export type Regime = "trending_up" | "trending_down" | "ranging" | "volatile" | "mixed";

export interface FixtureOptions {
  bars: number;
  regime: Regime;
  seed: number;
  /** Starting price. Defaults are tuned for BTC-like USDC pairs. */
  startPrice?: number;
  /** Seconds between bars (default 3600 = 1h). */
  stepSeconds?: number;
  /** Start timestamp (default 2025-01-01T00:00:00Z, seconds). */
  startTime?: number;
}

/**
 * mulberry32 — tiny deterministic PRNG (same algorithm used by many JS test
 * fixtures). Returns floats in [0, 1).
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a string hash — stable per-pair seeds regardless of pair order. */
export function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

interface RegimeParams {
  drift: number;
  vol: number;
  meanRevert: number;
}

function regimeParams(regime: Regime): RegimeParams {
  switch (regime) {
    case "trending_up":
      return { drift: 0.0009, vol: 0.0055, meanRevert: 0 };
    case "trending_down":
      return { drift: -0.0009, vol: 0.0055, meanRevert: 0 };
    case "ranging":
      return { drift: 0, vol: 0.004, meanRevert: 0.02 };
    case "volatile":
      return { drift: 0.0001, vol: 0.018, meanRevert: 0 };
    case "mixed":
    default:
      return { drift: 0.0002, vol: 0.009, meanRevert: 0.004 };
  }
}

/**
 * Generate deterministic OHLCV bars as SoDEXKline (all numeric fields strings,
 * exactly the shape the real SoDEX route returns).
 */
export function makeKlines(options: FixtureOptions): SoDEXKline[] {
  const {
    bars,
    regime,
    seed,
    startPrice = 60_000,
    stepSeconds = 3600,
    startTime = 1_735_689_600,
  } = options;
  const rand = mulberry32(seed);
  const params = regimeParams(regime);
  const anchor = startPrice;
  const out: SoDEXKline[] = [];

  let price = startPrice;
  for (let i = 0; i < bars; i++) {
    // Two independent uniform draws per bar: one for the return, one for the
    // wick/volume shape (keeps bars deterministic and internally consistent).
    const u1 = rand();
    const u2 = rand();
    const noise = u1 * 2 - 1;
    const reversion = params.meanRevert * ((anchor - price) / anchor);
    const regimeSwing = regime === "mixed" ? Math.sin(i / 17) * 0.0006 : 0;
    const ret = params.drift + regimeSwing + reversion + params.vol * noise;

    const open = price;
    const close = Math.max(0.01, open * (1 + ret));
    const hi = Math.max(open, close);
    const lo = Math.min(open, close);
    const wickUp = hi * u2 * params.vol * 0.6;
    const wickDown = lo * (1 - u2) * params.vol * 0.6;
    const high = hi + wickUp;
    const low = Math.max(0.01, lo - wickDown);
    // Volume: baseline plus a term correlated with |return| so the volume
    // factor gets non-trivial input (deterministic in u2/|ret|).
    const volume = 50 + u2 * 250 + Math.abs(ret) * 30_000;

    out.push({
      t: startTime + i * stepSeconds,
      o: open.toFixed(2),
      h: high.toFixed(2),
      l: low.toFixed(2),
      c: close.toFixed(2),
      v: volume.toFixed(4),
      q: (volume * close).toFixed(2),
    });

    price = close;
  }
  return out;
}

/** Mirrors the route: pairs are base names (route appends /USDC). */
export const BENCH_PAIRS = ["BTC", "ETH", "SOL", "AVAX", "LINK", "DOGE", "ADA", "XRP"] as const;

export function makeKlinesMap(
  pairs: readonly string[],
  bars: number,
  regime: Regime,
): Map<string, SoDEXKline[]> {
  const map = new Map<string, SoDEXKline[]>();
  for (const pair of pairs) {
    map.set(pair, makeKlines({ bars, regime, seed: hashString(`${pair}:${regime}`) }));
  }
  return map;
}

/** Deterministic recent trades (100 by default, matching the route fetch). */
export function makeTrades(seed: number, count = 100, midPrice = 60_000): SoDEXTrade[] {
  const rand = mulberry32(seed);
  // Fixed epoch (2025-01-01, seconds). analyzeTradeFlow compares T*1000 with
  // Date.now(); a past fixture epoch deterministically falls back to the
  // "last 100 trades" pool, so the derived metrics do not drift with runtime.
  const nowSeconds = 1_735_689_600;
  const trades: SoDEXTrade[] = [];
  for (let i = 0; i < count; i++) {
    const price = midPrice * (1 + (rand() * 2 - 1) * 0.0008);
    const qty = 0.0005 + rand() * 0.05;
    trades.push({
      t: 1000 + i,
      T: nowSeconds + i,
      s: "vBTC_vUSDC",
      S: rand() > 0.48 ? "BUY" : "SELL",
      p: price.toFixed(2),
      q: qty.toFixed(6),
    });
  }
  return trades;
}

/** Deterministic synthetic L2 book with `levels` bids/asks around midPrice. */
export function makeOrderbook(seed: number, levels = 20, midPrice = 60_000): OrderBook {
  const rand = mulberry32(seed);
  const bids: [string, string][] = [];
  const asks: [string, string][] = [];
  for (let i = 0; i < levels; i++) {
    bids.push([(midPrice * (1 - 0.0002 * (i + 1))).toFixed(2), (0.1 + rand() * 2).toFixed(4)]);
    asks.push([(midPrice * (1 + 0.0002 * (i + 1))).toFixed(2), (0.1 + rand() * 2).toFixed(4)]);
  }
  return { lastUpdateId: 42, bids, asks };
}

/** Deterministic perps ticker for funding/OI factor. */
export function makePerpsTicker(symbol = "vBTC_vUSDC", lastPx = 60_000): SoDEXPerpsTicker {
  return {
    symbol,
    lastPx: lastPx.toFixed(2),
    openPx: (lastPx * 0.99).toFixed(2),
    highPx: (lastPx * 1.01).toFixed(2),
    lowPx: (lastPx * 0.98).toFixed(2),
    volume: "12345.6",
    quoteVolume: "741234567.8",
    change: (lastPx * 0.01).toFixed(2),
    changePct: 1,
    askPx: (lastPx * 1.0001).toFixed(2),
    askSz: "1.5",
    bidPx: (lastPx * 0.9999).toFixed(2),
    bidSz: "1.7",
    openTime: 1_735_689_600_000,
    closeTime: 1_735_693_200_000,
    fundingRate: "0.0001",
    nextFundingTime: 1_735_707_600_000,
    indexPrice: (lastPx * 1.0001).toFixed(2),
    markPrice: (lastPx * 1.0002).toFixed(2),
    openInterest: "987654321",
  };
}

/** Deterministic news items (fixed text: no wall-clock dependency). */
export function makeNews(count = 10): NewsItem[] {
  const items: NewsItem[] = [];
  for (let i = 0; i < count; i++) {
    items.push({
      id: i + 1,
      source_link: `https://fixture.local/news/${i}`,
      release_time: 1_735_689_600 + i * 60,
      title: i % 2 === 0
        ? "Bitcoin rally accelerates as ETF inflow hits record"
        : "Exchange outflow sparks sell-off concerns",
      content: i % 2 === 0
        ? "Analysts see continued accumulation and a bullish breakout."
        : "Traders eye support levels after a sharp decline.",
      matched_currencies: null,
      tags: null,
    });
  }
  return items;
}

/** Deterministic flat market snapshot (matches the SoSoValue shape). */
export function makeSnapshot(price = 60_000, changePct24h = 2.5): MarketSnapshot {
  return {
    price,
    change_pct_24h: changePct24h,
    turnover_24h: 1_234_567_890,
    marketcap: 1_200_000_000_000,
    high_24h: price * 1.01,
    low_24h: price * 0.98,
    ath: price * 1.5,
    down_from_ath: "-12.5%",
    marketcap_rank: 1,
  };
}
