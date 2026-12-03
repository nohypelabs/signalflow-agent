/**
 * Shared deterministic generators + reference implementations for the
 * invariants suite. Nothing here re-implements production logic under test:
 * reference functions are only used as independent oracles for oracle-style
 * properties (Wilder RSI, naive max drawdown, arithmetic identities).
 */
import type { SoDEXKline } from "@/lib/sodex-types";
import type { ConfluenceFactor } from "@/lib/strategy/signal-engine-v2/types";

/** Deterministic 32-bit PRNG (mulberry32) so counterexamples are reproducible. */
export function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomCloses(n: number, seed: number, min = 0.01, max = 1e6): number[] {
  const rnd = mulberry32(seed);
  return Array.from({ length: n }, () => min + rnd() * (max - min));
}

export interface SynthOpts {
  start?: number;
  drift?: number;
  vol?: number;
  volume?: number;
}

export function synthKlines(n: number, seed: number, opts: SynthOpts = {}): SoDEXKline[] {
  const rnd = mulberry32(seed);
  const start = opts.start ?? 100 + rnd() * 20;
  const drift = opts.drift ?? (rnd() - 0.5) * 2;
  const vol = opts.vol ?? 0.2 + rnd() * 3;
  const volume = opts.volume ?? 1000;
  let c = start;
  const out: SoDEXKline[] = [];
  for (let i = 0; i < n; i++) {
    const open = c;
    c = Math.max(0.05, c + drift + (rnd() - 0.5) * 2 * vol);
    const high = Math.max(open, c) + rnd() * vol;
    const low = Math.max(0.001, Math.min(open, c) - rnd() * vol);
    out.push({
      t: 1_700_000_000 + i * 3600,
      o: String(open),
      h: String(high),
      l: String(low),
      c: String(c),
      v: String(volume + rnd() * 5000),
      q: "0",
    });
  }
  return out;
}

/** Constant-price series: ATR=0, RSI sentinel, zero-range stoch windows. */
export function constantKlines(n: number, price = 100): SoDEXKline[] {
  return Array.from({ length: n }, (_, i) => ({
    t: 1_700_000_000 + i * 3600,
    o: String(price),
    h: String(price),
    l: String(price),
    c: String(price),
    v: "1000",
    q: "0",
  }));
}

/** Independent Wilder-smoothed RSI oracle (contract the "Smoothed" comment claims). */
export function wilderRsi(closes: number[], period = 14): number[] {
  const out: number[] = [NaN];
  let prevGain = 0;
  let prevLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (i < period) {
      out.push(NaN);
      continue;
    }
    if (i === period) {
      let g = 0;
      let l = 0;
      for (let j = 1; j <= period; j++) {
        const d = closes[j] - closes[j - 1];
        g += d > 0 ? d : 0;
        l += d < 0 ? -d : 0;
      }
      prevGain = g / period;
      prevLoss = l / period;
    } else {
      prevGain = (prevGain * (period - 1) + gain) / period;
      prevLoss = (prevLoss * (period - 1) + loss) / period;
    }
    const rs = prevLoss === 0 ? 100 : prevGain / prevLoss;
    out.push(100 - 100 / (1 + rs));
  }
  return out;
}

/** Naive O(n^2) max-drawdown oracle, in percent. */
export function naiveMaxDrawdown(prices: number[]): number {
  let best = 0;
  for (let i = 0; i < prices.length; i++) {
    for (let j = i; j < prices.length; j++) {
      if (prices[i] > 0) best = Math.max(best, ((prices[i] - prices[j]) / prices[i]) * 100);
    }
  }
  return best;
}

export function factor(
  name: ConfluenceFactor["name"],
  score: number,
  weight: number,
): ConfluenceFactor {
  return { name, score, weight, detail: "", bullish: score > 50 };
}

export const BASE_WEIGHTS: Record<string, number> = {
  TREND: 0.3,
  MOMENTUM: 0.25,
  VOLATILITY: 0.15,
  VOLUME: 0.15,
  STRUCTURE: 0.15,
};

/** Realistic 5-factor engine factor list with engine base weights. */
export function engineFactors(
  scores: [number, number, number, number, number],
): ConfluenceFactor[] {
  const names = ["TREND", "MOMENTUM", "VOLATILITY", "VOLUME", "STRUCTURE"] as const;
  return names.map((name, i) => factor(name, scores[i], BASE_WEIGHTS[name]));
}

/**
 * Deterministic 73-bar kline series (seed 854) whose single walk-forward signal
 * is a WEAK_LONG with STOP_LOSS exit above the entry price: the shrunk
 * counterexample for backtest WIN/LOSS-vs-PnL consistency.
 */
export function backtestGapSeries(seed = 854, n = 73): SoDEXKline[] {
  const rnd = mulberry32(seed);
  let c = 100 + rnd() * 50;
  const drift = (rnd() - 0.5) * 1.2;
  const vol = 0.3 + rnd() * 4;
  const out: SoDEXKline[] = [];
  for (let i = 0; i < n; i++) {
    const open = c;
    c = Math.max(0.05, c + drift + (rnd() - 0.5) * 2 * vol);
    const high = Math.max(open, c) + rnd() * vol * 0.8;
    const low = Math.max(0.001, Math.min(open, c) - rnd() * vol * 0.8);
    out.push({
      t: 1_700_000_000 + i * 3600,
      o: String(open),
      h: String(high),
      l: String(low),
      c: String(c),
      v: String(100 + rnd() * 1000),
      q: "0",
    });
  }
  return out;
}

/**
 * Deterministic synthetic market (seed 155) that yields a real `generateSignalV2`
 * output with confluence 117 > 100 and summed factor weights 1.75.
 */
export function highConfluenceMarket(seed = 155) {
  const rnd = mulberry32(seed);
  const n = 120 + Math.floor(rnd() * 80);
  let c = 100 + rnd() * 20;
  const klines: SoDEXKline[] = [];
  const drift = (rnd() - 0.5) * 3;
  const vol = 0.2 + rnd() * 3;
  for (let i = 0; i < n; i++) {
    const open = c;
    c = Math.max(0.5, c + drift + (rnd() - 0.5) * 2 * vol);
    const high = Math.max(open, c) + rnd() * vol;
    const low = Math.max(0.01, Math.min(open, c) - rnd() * vol);
    klines.push({
      t: 1_700_000_000 + i * 3600,
      o: String(open),
      h: String(high),
      l: String(low),
      c: String(c),
      v: String(100 + rnd() * 5000),
      q: "0",
    });
  }
  const bestBid = Number(klines[klines.length - 1].c);
  const orderbook = {
    bids: Array.from({ length: 12 }, (_, i) => [
      String(bestBid * (1 - 0.001 * (i + 1))),
      String(5 + rnd() * 100),
    ]),
    asks: Array.from({ length: 12 }, (_, i) => [
      String(bestBid * (1 + 0.001 * (i + 1))),
      String(5 + rnd() * (rnd() < 0.5 ? 200 : 20)),
    ]),
  };
  const recentTrades = Array.from({ length: 40 }, (_, i) => ({
    T: 1_700_000_000 + i * 60,
    p: String(bestBid),
    q: String(1 + rnd() * 10),
    S: rnd() < 0.7 ? "BUY" : "SELL",
  }));
  const perpsTicker = {
    fundingRate: String((rnd() - 0.5) * 0.002),
    openInterest: "5000000",
    markPrice: String(bestBid * 1.001),
    indexPrice: String(bestBid),
  };
  return { klines, orderbook, recentTrades, perpsTicker };
}
