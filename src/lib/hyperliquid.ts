// Hyperliquid public info API client.
//
// Wave 4 data migration: Hyperliquid replaces SoDEX (market data) and SoSoValue
// (fundamentals are decommissioned — Hyperliquid has no ETF/news/macro data).
// This module is server-only and needs no API key: it uses the public
// POST https://api.hyperliquid.xyz/info endpoint.
//
// The public shapes returned here are mapped onto the app's existing SoDEX
// types (SoDEXTicker / SoDEXKline / OrderBook / SoDEXTrade) so every call site
// and client component keeps working unchanged.

import type {
  OrderBook,
  SoDEXKline,
  SoDEXSymbol,
  SoDEXTicker,
  SoDEXTrade,
} from "./types/trade";
import { SUPPORTED_BASE_COINS, pairToSodexSymbol, sodexSymbolToBase } from "./pair-map";

const INFO_URL = "https://api.hyperliquid.xyz/info";
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_CONCURRENT = 8;

// Base assets whose Hyperliquid perp has a different ticker name.
const BASE_TO_HL_COIN: Record<string, string> = {
  XAUT: "PAXG", // tokenised gold proxy (XAUT itself is not listed on Hyperliquid)
};
const HL_COIN_TO_BASE: Record<string, string> = Object.fromEntries(
  Object.entries(BASE_TO_HL_COIN).map(([base, coin]) => [coin, base]),
);

// ── in-process cache ─────────────────────────────────────
interface CacheEntry {
  data: unknown;
  expiresAt: number;
}
const cache = new Map<string, CacheEntry>();

function cacheGet<T>(key: string): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit.data as T;
}

function cacheSet<T>(key: string, data: T, ttlMs: number): void {
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

/** Test/benchmark helper: drop all cached upstream responses. */
export function clearHyperliquidCache(): void {
  cache.clear();
}

// ── concurrency limiter ──────────────────────────────────
let active = 0;
const queue: (() => void)[] = [];

function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => queue.push(resolve));
}

function release(): void {
  active -= 1;
  const next = queue.shift();
  if (next) {
    active += 1;
    next();
  }
}

// ── raw API types ────────────────────────────────────────
export interface HyperliquidUniverseEntry {
  name: string;
  szDecimals?: number;
  maxLeverage?: number;
  isDelisted?: boolean;
}

export interface HyperliquidAssetCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  dayBaseVlm: string;
  markPx: string;
  midPx?: string | null;
  oraclePx: string;
  premium?: string | null;
}

export interface HyperliquidCandle {
  t: number;
  T: number;
  s: string;
  i: string;
  o: string;
  c: string;
  h: string;
  l: string;
  v: string;
  n: number;
}

export interface HyperliquidL2Level {
  px: string;
  sz: string;
  n: number;
}

export interface HyperliquidL2Book {
  coin: string;
  time: number;
  levels: [HyperliquidL2Level[], HyperliquidL2Level[]];
}

export interface HyperliquidTrade {
  coin: string;
  side: "A" | "B";
  px: string;
  sz: string;
  time: number;
  tid: number;
  hash?: string;
}

export interface HyperliquidAssetPosition {
  type?: string;
  position: {
    coin: string;
    szi: string;
    entryPx?: string | null;
    positionValue?: string;
    unrealizedPnl?: string;
    returnOnEquity?: string;
    liquidationPx?: string | null;
    leverage?: { type?: string; value?: number };
    marginUsed?: string;
  };
}

export interface HyperliquidClearinghouseState {
  marginSummary?: {
    accountValue?: string;
    totalNtlPos?: string;
    totalRawUsd?: string;
    totalMarginUsed?: string;
  };
  withdrawable?: string;
  assetPositions?: HyperliquidAssetPosition[];
  time?: number;
}

export interface HyperliquidMarketContext {
  universe: HyperliquidUniverseEntry[];
  contexts: HyperliquidAssetCtx[];
  byCoin: Map<string, HyperliquidAssetCtx>;
  byCoinUniverse: Map<string, HyperliquidUniverseEntry>;
}

// ── interval mapping ─────────────────────────────────────
export const HL_INTERVAL_MS: Record<string, number> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 2_592_000_000,
};

/** App interval string → Hyperliquid interval, or null when unsupported. */
export function toHyperliquidInterval(interval: string): string | null {
  const normalized = interval.trim().toLowerCase();
  const direct = Object.keys(HL_INTERVAL_MS).find((key) => key.toLowerCase() === normalized);
  return direct ?? null;
}

// ── symbol mapping (app SoDEX-style symbols ↔ Hyperliquid coins) ──
/** "vBTC_vUSDC" | "BTC/USDC" | "BTC-USD" | "BTC" → "BTC" */
export function baseFromSymbol(symbol: string): string | null {
  const trimmed = symbol.trim();
  if (!trimmed) return null;
  if (/^v[A-Za-z0-9]+_vUSDC$/i.test(trimmed)) return sodexSymbolToBase(trimmed);
  if (trimmed.includes("/")) return trimmed.split("/")[0].replace(/^v/, "").toUpperCase();
  if (trimmed.includes("-")) return trimmed.split("-")[0].replace(/^v/, "").toUpperCase();
  return trimmed.replace(/^v/i, "").toUpperCase();
}

/** Base asset (app naming) → Hyperliquid perp coin. */
export function hlCoinFromBase(base: string): string {
  const normalized = base.trim().replace(/^v/i, "").toUpperCase();
  return BASE_TO_HL_COIN[normalized] ?? normalized;
}

/** Hyperliquid perp coin → app base asset (e.g. PAXG → XAUT). */
export function appBaseFromHlCoin(coin: string): string {
  const normalized = coin.trim().toUpperCase();
  return HL_COIN_TO_BASE[normalized] ?? normalized;
}

/** "vBTC_vUSDC" | "BTC/USDC" → Hyperliquid coin ("BTC"). */
export function hlCoinFromSymbol(symbol: string): string | null {
  const base = baseFromSymbol(symbol);
  return base ? hlCoinFromBase(base) : null;
}

/** Hyperliquid coin → app ticker symbol ("BTC" → "vBTC_vUSDC", "PAXG" → "vXAUT_vUSDC"). */
export function sodexSymbolFromHlCoin(coin: string): string {
  return pairToSodexSymbol(`${appBaseFromHlCoin(coin)}/USDC`);
}

// ── core request ─────────────────────────────────────────
export async function hyperliquidInfo<T>(
  body: Record<string, unknown>,
  options: { ttlMs?: number; timeoutMs?: number; cacheKey?: string } = {},
): Promise<T> {
  const key = options.cacheKey ?? JSON.stringify(body);
  const cached = cacheGet<T>(key);
  if (cached !== null) return cached;

  await acquire();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const res = await fetch(INFO_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Hyperliquid ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = (await res.json()) as T;
    cacheSet(key, data, options.ttlMs ?? 4_000);
    return data;
  } finally {
    clearTimeout(timeout);
    release();
  }
}

function toFinite(value: string | number | null | undefined, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// ── market metadata (mark price, funding, open interest, day volume) ──
export async function getHyperliquidMarketContext(ttlMs = 4_000): Promise<HyperliquidMarketContext> {
  const [meta, contexts] = await hyperliquidInfo<
    [{ universe: HyperliquidUniverseEntry[] }, HyperliquidAssetCtx[]]
  >(
    { type: "metaAndAssetCtxs" },
    { ttlMs },
  );
  const universe = meta?.universe ?? [];
  const ctxs = contexts ?? [];
  const byCoin = new Map<string, HyperliquidAssetCtx>();
  const byCoinUniverse = new Map<string, HyperliquidUniverseEntry>();
  for (let i = 0; i < universe.length; i += 1) {
    const entry = universe[i];
    const ctx = ctxs[i];
    if (!entry?.name) continue;
    byCoinUniverse.set(entry.name, entry);
    if (ctx) byCoin.set(entry.name, ctx);
  }
  return { universe, contexts: ctxs, byCoin, byCoinUniverse };
}

export async function getAllMids(ttlMs = 2_000): Promise<Record<string, string>> {
  return hyperliquidInfo<Record<string, string>>({ type: "allMids" }, { ttlMs });
}

// ── tickers / symbols ────────────────────────────────────
function tickerFromContext(coin: string, ctx: HyperliquidAssetCtx, now: number): SoDEXTicker {
  const mark = toFinite(ctx.markPx);
  const prevDay = toFinite(ctx.prevDayPx, mark);
  const oracle = toFinite(ctx.oraclePx, mark);
  const high = Math.max(mark, prevDay, oracle);
  const low = Math.min(mark, prevDay, oracle);
  const change = mark - prevDay;
  return {
    symbol: sodexSymbolFromHlCoin(coin),
    lastPx: String(mark),
    openPx: String(prevDay),
    highPx: String(high),
    lowPx: String(low),
    volume: String(ctx.dayBaseVlm ?? "0"),
    quoteVolume: String(ctx.dayNtlVlm ?? "0"),
    change: String(Number(change.toFixed(8))),
    changePct: prevDay > 0 ? Number(((change / prevDay) * 100).toFixed(4)) : 0,
    askPx: String(toFinite(ctx.midPx ?? ctx.markPx)),
    askSz: "0",
    bidPx: String(toFinite(ctx.midPx ?? ctx.markPx)),
    bidSz: "0",
    openTime: now - 86_400_000,
    closeTime: now,
  };
}

export async function getHyperliquidTickers(symbol?: string): Promise<SoDEXTicker[]> {
  const market = await getHyperliquidMarketContext();
  const now = Date.now();
  const requestedBase = symbol ? baseFromSymbol(symbol) : null;
  const bases = requestedBase ? [requestedBase] : SUPPORTED_BASE_COINS;

  const tickers: SoDEXTicker[] = [];
  for (const base of bases) {
    const coin = hlCoinFromBase(base);
    const ctx = market.byCoin.get(coin);
    if (!ctx) continue;
    tickers.push(tickerFromContext(coin, ctx, now));
  }
  return tickers;
}

export async function getHyperliquidSymbols(symbol?: string): Promise<SoDEXSymbol[]> {
  const market = await getHyperliquidMarketContext();
  const requestedBase = symbol ? baseFromSymbol(symbol) : null;
  const bases = requestedBase ? [requestedBase] : SUPPORTED_BASE_COINS;

  const symbols: SoDEXSymbol[] = [];
  bases.forEach((base, index) => {
    const coin = hlCoinFromBase(base);
    const universeEntry = market.byCoinUniverse.get(coin);
    if (!universeEntry) return;
    symbols.push({
      id: index,
      name: sodexSymbolFromHlCoin(coin),
      displayName: `${base}/USDC`,
      baseCoin: `v${base}`,
      quoteCoin: "vUSDC",
      status: universeEntry.isDelisted ? "Delisted" : "Trading",
    });
  });
  return symbols;
}

// ── klines ───────────────────────────────────────────────
export async function getHyperliquidKlines(
  symbol: string,
  interval: string,
  limit = 100,
): Promise<SoDEXKline[]> {
  const coin = hlCoinFromSymbol(symbol);
  const hlInterval = toHyperliquidInterval(interval);
  if (!coin || !hlInterval) return [];

  const intervalMs = HL_INTERVAL_MS[hlInterval];
  const safeLimit = Math.max(2, Math.min(Math.floor(limit || 100), 1_000));
  const now = Date.now();
  // Fetch a slightly wider window so the newest closed candle is always included.
  const startTime = now - Math.ceil(safeLimit * 1.2) * intervalMs;

  const raw = await hyperliquidInfo<HyperliquidCandle[]>(
    { type: "candleSnapshot", req: { coin, interval: hlInterval, startTime, endTime: now } },
    {
      ttlMs: 10_000,
      // Stable key across the TTL window so repeated route requests reuse the
      // in-process candle cache instead of refetching (endTime would otherwise
      // make every request unique).
      cacheKey: `candles:${coin}:${hlInterval}:${safeLimit}:${Math.floor(now / 10_000)}`,
    },
  );

  return (raw ?? [])
    .slice()
    .sort((a, b) => a.t - b.t)
    .slice(-safeLimit)
    .map((candle) => {
      const volume = toFinite(candle.v);
      const close = toFinite(candle.c);
      return {
        t: candle.t,
        o: String(candle.o),
        h: String(candle.h),
        l: String(candle.l),
        c: String(candle.c),
        v: String(candle.v),
        q: String(Number((volume * close).toFixed(4))),
      };
    });
}

// ── orderbook ────────────────────────────────────────────
export async function getHyperliquidOrderbook(symbol: string, limit = 20): Promise<OrderBook> {
  const coin = hlCoinFromSymbol(symbol);
  if (!coin) throw new Error(`Unsupported symbol for Hyperliquid: ${symbol}`);

  const book = await hyperliquidInfo<HyperliquidL2Book>(
    { type: "l2Book", coin },
    { ttlMs: 2_000 },
  );
  const safeLimit = Math.max(1, Math.min(Math.floor(limit || 20), 50));
  const levelPairs = (levels: HyperliquidL2Level[] | undefined) =>
    (levels ?? []).slice(0, safeLimit).map((level): [string, string] => [String(level.px), String(level.sz)]);

  return {
    lastUpdateId: book?.time ?? Date.now(),
    bids: levelPairs(book?.levels?.[0]),
    asks: levelPairs(book?.levels?.[1]),
  };
}

// ── recent trades ────────────────────────────────────────
export async function getHyperliquidRecentTrades(symbol: string, limit = 100): Promise<SoDEXTrade[]> {
  const coin = hlCoinFromSymbol(symbol);
  if (!coin) throw new Error(`Unsupported symbol for Hyperliquid: ${symbol}`);

  const raw = await hyperliquidInfo<HyperliquidTrade[]>(
    { type: "recentTrades", coin },
    { ttlMs: 2_000 },
  );
  const safeLimit = Math.max(1, Math.min(Math.floor(limit || 100), 200));
  return (raw ?? []).slice(0, safeLimit).map((trade) => ({
    t: trade.tid,
    T: trade.time,
    s: coin,
    S: trade.side === "B" ? "BUY" : "SELL",
    p: String(trade.px),
    q: String(trade.sz),
  }));
}

// ── account state (read-only; placing orders needs wallet signing) ──
export async function getHyperliquidClearinghouseState(user: string): Promise<HyperliquidClearinghouseState> {
  return hyperliquidInfo<HyperliquidClearinghouseState>(
    { type: "clearinghouseState", user },
    { ttlMs: 5_000 },
  );
}

/** Raw perp context rows used by sodex-perps compatibility mapping. */
export async function getHyperliquidPerpContexts(
  symbol?: string,
): Promise<Array<{ coin: string; ctx: HyperliquidAssetCtx }>> {
  const market = await getHyperliquidMarketContext();
  const requestedBase = symbol ? baseFromSymbol(symbol) : null;
  const bases = requestedBase ? [requestedBase] : SUPPORTED_BASE_COINS;
  const rows: Array<{ coin: string; ctx: HyperliquidAssetCtx }> = [];
  for (const base of bases) {
    const coin = hlCoinFromBase(base);
    const ctx = market.byCoin.get(coin);
    if (ctx) rows.push({ coin, ctx });
  }
  return rows;
}
