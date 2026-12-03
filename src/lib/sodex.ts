// SoDEX client compatibility shim (wave-4 data migration).
//
// Market data is now served by the public Hyperliquid info API (no API key, no
// SoDEX account). The exported function signatures are unchanged so all routes,
// hooks and tests that import from "@/lib/sodex" keep working.
//
// Trading endpoints (place/cancel/balances) are intentionally disabled: live
// execution is SoDEX-specific and was not part of the Hyperliquid migration.
// The trading UI is not reachable in this build (its pages redirect to /signals).

import type {
  SoDEXBalance,
  SoDEXKline,
  SoDEXNewOrderRequest,
  SoDEXOrder,
  SoDEXSymbol,
  SoDEXTicker,
  SoDEXTrade,
  OrderBook,
} from "./types/trade";
import {
  getHyperliquidKlines,
  getHyperliquidOrderbook,
  getHyperliquidRecentTrades,
  getHyperliquidSymbols,
  getHyperliquidTickers,
} from "./hyperliquid";

export type {
  SoDEXTicker,
  SoDEXKline,
  SoDEXSymbol,
  SoDEXNewOrderRequest,
  SoDEXOrder,
  SoDEXBalance,
  SoDEXTrade,
  OrderBook,
};

const LIVE_EXECUTION_DISABLED =
  "Live order placement is unavailable: SoDEX execution was replaced by read-only Hyperliquid market data (wave 4).";

// ── market data (Hyperliquid-backed) ─────────────────────

export function getTickers(symbol?: string): Promise<SoDEXTicker[]> {
  return getHyperliquidTickers(symbol);
}

export function getKlines(
  symbol: string,
  interval: string,
  limit?: number,
  _startTime?: number,
  _endTime?: number,
): Promise<SoDEXKline[]> {
  return getHyperliquidKlines(symbol, interval, limit ?? 100);
}

export function getSymbols(symbol?: string): Promise<SoDEXSymbol[]> {
  return getHyperliquidSymbols(symbol);
}

export function getOrderbook(symbol: string, limit?: number): Promise<OrderBook> {
  return getHyperliquidOrderbook(symbol, limit ?? 20);
}

export function getRecentTrades(symbol: string, limit?: number): Promise<SoDEXTrade[]> {
  return getHyperliquidRecentTrades(symbol, limit ?? 100);
}

// ── execution (disabled in wave 4) ───────────────────────

export async function placeOrder(_order: SoDEXNewOrderRequest): Promise<SoDEXOrder> {
  throw new Error(LIVE_EXECUTION_DISABLED);
}

export async function getOpenOrders(): Promise<SoDEXOrder[]> {
  // Read-only deployment: there are no exchange-side open orders to list.
  return [];
}

export async function cancelOrder(_orderId: number): Promise<void> {
  throw new Error(LIVE_EXECUTION_DISABLED);
}

export async function getAccountBalances(_userAddress: string): Promise<SoDEXBalance[]> {
  // Exchange balances are no longer available; perp account state is exposed
  // read-only via /api/perps/positions + /api/balance (Hyperliquid clearinghouse).
  return [];
}
