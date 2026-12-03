// SoDEX perps compatibility shim (wave-4 data migration).
//
// Read-only market/account data is served by Hyperliquid:
//   - perp tickers + funding + open interest ← metaAndAssetCtxs
//   - orderbook ← l2Book
//   - positions ← clearinghouseState (public read for any EVM address)
//
// Authenticated execution (place/cancel) remains SoDEX-specific and is disabled;
// the trading UI is not reachable in this build (pages redirect to /signals).

import {
  getHyperliquidClearinghouseState,
  getHyperliquidMarketContext,
  getHyperliquidOrderbook,
  getHyperliquidPerpContexts,
  hlCoinFromSymbol,
} from "./hyperliquid";

export interface SoDEXPerpsTicker {
  symbol: string;
  lastPx: string;
  openPx: string;
  highPx: string;
  lowPx: string;
  volume: string;
  quoteVolume: string;
  change: string;
  changePct: number;
  askPx: string;
  askSz: string;
  bidPx: string;
  bidSz: string;
  openTime: number;
  closeTime: number;
  fundingRate: string;
  nextFundingTime: number;
  indexPrice: string;
  markPrice: string;
  openInterest: string;
}

export interface SoDEXPerpsOrderBook {
  blockTime: number;
  blockHeight: number;
  updateID: number;
  bids: [string, string][];
  asks: [string, string][];
}

export interface SoDEXPerpsPosition {
  symbol?: string;
  side?: string;
  positionSide?: string;
  quantity?: string;
  size?: string;
  positionAmt?: string;
  entryPrice?: string;
  markPrice?: string;
  liquidationPrice?: string;
  unrealizedPnl?: string;
  unrealizedPnL?: string;
  leverage?: string | number;
  marginMode?: string;
  [key: string]: unknown;
}

export interface SoDEXPerpsPositions {
  blockTime: number;
  blockHeight: number;
  positions: SoDEXPerpsPosition[];
}

export interface PerpsOrderParams {
  accountID: number;
  symbolID: number;
  clOrdID?: string;
  side: 1 | 2;
  type: 1 | 2 | 3 | 4;
  quantity: string;
  price?: string;
  stopPrice?: string;
  reduceOnly?: boolean;
  positionSide: 1 | 2 | 3;
  timeInForce?: 1 | 2 | 3 | 4;
}

export interface PerpsOrderResponse {
  orderID?: string;
  status?: string;
  [key: string]: unknown;
}

const LIVE_EXECUTION_DISABLED =
  "Perps order execution is unavailable: SoDEX was replaced by read-only Hyperliquid data (wave 4).";

function toFinite(value: string | number | null | undefined, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** "vBTC_vUSDC" | "BTC/USDC" | "BTC-USD" → "BTC-USD" */
export function toPerpsSymbol(symbol: string): string {
  const trimmed = symbol.trim();
  if (!trimmed) throw new Error("Perps symbol is required");
  if (trimmed.includes("-")) return `${trimmed.split("-")[0].toUpperCase()}-USD`;
  const coin = hlCoinFromSymbol(trimmed) ?? trimmed.replace(/^v/i, "").toUpperCase();
  return `${coin}-USD`;
}

export function perpsBaseSymbol(symbol: string): string {
  return toPerpsSymbol(symbol).split("-")[0];
}

function toPerpsTicker(coin: string, ctx: {
  markPx: string;
  prevDayPx: string;
  oraclePx: string;
  dayBaseVlm: string;
  dayNtlVlm: string;
  funding: string;
  openInterest: string;
}): SoDEXPerpsTicker {
  const now = Date.now();
  const mark = toFinite(ctx.markPx);
  const prevDay = toFinite(ctx.prevDayPx, mark);
  const oracle = toFinite(ctx.oraclePx, mark);
  const change = mark - prevDay;
  return {
    symbol: `${coin}-USD`,
    lastPx: String(mark),
    openPx: String(prevDay),
    highPx: String(Math.max(mark, prevDay, oracle)),
    lowPx: String(Math.min(mark, prevDay, oracle)),
    volume: String(ctx.dayBaseVlm ?? "0"),
    quoteVolume: String(ctx.dayNtlVlm ?? "0"),
    change: String(Number(change.toFixed(8))),
    changePct: prevDay > 0 ? Number(((change / prevDay) * 100).toFixed(4)) : 0,
    askPx: String(toFinite(ctx.markPx)),
    askSz: "0",
    bidPx: String(toFinite(ctx.markPx)),
    bidSz: "0",
    openTime: now - 86_400_000,
    closeTime: now,
    fundingRate: String(ctx.funding ?? "0"),
    // Hyperliquid charges funding every hour.
    nextFundingTime: Math.ceil(now / 3_600_000) * 3_600_000,
    indexPrice: String(oracle),
    markPrice: String(mark),
    openInterest: String(ctx.openInterest ?? "0"),
  };
}

export async function getPerpsTickers(symbol?: string): Promise<SoDEXPerpsTicker[]> {
  const rows = await getHyperliquidPerpContexts(symbol);
  return rows.map(({ coin, ctx }) => toPerpsTicker(coin, ctx));
}

export async function getPerpsOrderbook(symbol: string, limit?: number): Promise<SoDEXPerpsOrderBook> {
  const book = await getHyperliquidOrderbook(symbol, limit ?? 20);
  return {
    blockTime: book.lastUpdateId,
    blockHeight: 0,
    updateID: book.lastUpdateId,
    bids: book.bids,
    asks: book.asks,
  };
}

export async function getPerpsPositions(
  userAddress: string,
  _accountID?: number,
): Promise<SoDEXPerpsPositions> {
  const [state, market] = await Promise.all([
    getHyperliquidClearinghouseState(userAddress),
    getHyperliquidMarketContext(),
  ]);

  const positions: SoDEXPerpsPosition[] = (state.assetPositions ?? []).map(({ position }) => {
    const size = toFinite(position.szi);
    const mark = toFinite(market.byCoin.get(position.coin)?.markPx, 0);
    return {
      symbol: `${position.coin}-USD`,
      side: size >= 0 ? "LONG" : "SHORT",
      positionSide: size >= 0 ? "LONG" : "SHORT",
      quantity: String(Math.abs(size)),
      size: String(Math.abs(size)),
      positionAmt: String(size),
      entryPrice: position.entryPx ?? undefined,
      markPrice: mark > 0 ? String(mark) : undefined,
      liquidationPrice: position.liquidationPx ?? undefined,
      unrealizedPnl: position.unrealizedPnl ?? undefined,
      unrealizedPnL: position.unrealizedPnl ?? undefined,
      leverage: position.leverage?.value,
      marginMode: position.leverage?.type ?? "cross",
      marginUsed: position.marginUsed,
      positionValue: position.positionValue,
      returnOnEquity: position.returnOnEquity,
    };
  });

  return {
    blockTime: state.time ?? Date.now(),
    blockHeight: 0,
    positions,
  };
}

// ── execution (disabled in wave 4) ───────────────────────

export async function placePerpOrder(
  _params: PerpsOrderParams,
  _auth: { apiKeyName: string; apiKeyPrivate: string },
): Promise<PerpsOrderResponse> {
  throw new Error(LIVE_EXECUTION_DISABLED);
}

export async function cancelPerpOrder(
  _params: { accountID: number; symbolID: number; orderID: string },
  _auth: { apiKeyName: string; apiKeyPrivate: string },
): Promise<unknown> {
  throw new Error(LIVE_EXECUTION_DISABLED);
}
