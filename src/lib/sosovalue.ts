// SoSoValue client — DECOMMISSIONED in wave 4.
//
// The app's live data layer moved to the public Hyperliquid info API (see
// src/lib/hyperliquid.ts). SoSoValue required a monthly-quota API key and its
// fundamentals (ETF flows, macro events, BTC treasuries, news, indices) have no
// Hyperliquid equivalent, so this module now returns typed empty/degraded data
// without any network call. Every consuming route/panel already handles the
// degraded state (it was designed for quota exhaustion).
//
// The type definitions are kept because the signal engine imports them for the
// fundamental dimension shapes; replacing them would be a larger contract change
// than this migration required.

export const SOSOVALUE_DECOMMISSIONED = true;

// ── Types (unchanged contracts) ──────────────────────────

export interface CurrencyInfo {
  currency_id: string;
  symbol: string;
  name: string;
}

export interface MarketSnapshot {
  price: number;
  change_pct_24h: number;
  turnover_24h: number;
  marketcap: number;
  high_24h: number;
  low_24h: number;
  ath: number;
  down_from_ath: string;
  marketcap_rank: number;
}

export interface ETFSummaryItem {
  date: string;
  total_net_inflow: number;
  total_value_traded: number;
  total_net_assets: number;
  cum_net_inflow: number;
}

export interface ETFInfo {
  ticker: string;
  name: string;
  exchange: string;
}

export interface MacroEvent {
  date: string;
  events: string[];
}

export interface MacroEventHistory {
  date: string;
  actual: string;
  forecast: string;
  previous: string;
}

export interface BTCTreasuryCompany {
  ticker: string;
  name: string;
  list_location: string;
}

export interface BTCPurchaseHistory {
  date: string;
  ticker: string;
  btc_holding: number;
  btc_acq: number;
  acq_cost: number;
  avg_btc_cost: number;
}

export interface NewsItem {
  id: number;
  source_link: string;
  release_time: number;
  title: string;
  content: string;
  matched_currencies: Array<{ currency_id: string; symbol: string }> | null;
  tags: Array<{ name: string }> | null;
}

export interface KlineItem {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

const NEUTRAL_SNAPSHOT: MarketSnapshot = {
  price: 0,
  change_pct_24h: 0,
  turnover_24h: 0,
  marketcap: 0,
  high_24h: 0,
  low_24h: 0,
  ath: 0,
  down_from_ath: "—",
  marketcap_rank: 0,
};

const NEUTRAL_INDEX = {
  price: 0,
  change_pct_24h: 0,
  roi_7d: 0,
  roi_1m: 0,
  roi_3m: 0,
  roi_1y: 0,
  ytd: 0,
};

// ── Degraded stubs (no network) ──────────────────────────

export async function getCurrencies(_signal?: AbortSignal): Promise<CurrencyInfo[]> {
  return [];
}

export async function getMarketSnapshot(
  _currencyId: string,
  _signal?: AbortSignal,
): Promise<MarketSnapshot> {
  return { ...NEUTRAL_SNAPSHOT };
}

export async function getKlines(
  _currencyId: string,
  _interval = "1d",
  _limit = 100,
  _signal?: AbortSignal,
): Promise<KlineItem[]> {
  return [];
}

export async function getETFSummary(
  _symbol = "BTC",
  _countryCode = "US",
  _limit = 30,
  _signal?: AbortSignal,
): Promise<ETFSummaryItem[]> {
  return [];
}

export async function getETFList(_symbol: string, _countryCode = "US"): Promise<ETFInfo[]> {
  return [];
}

export async function getMacroEvents(_signal?: AbortSignal): Promise<MacroEvent[]> {
  return [];
}

export async function getMacroEventHistory(
  _eventName: string,
  _limit = 30,
): Promise<MacroEventHistory[]> {
  return [];
}

export async function getBTCTreasuries(_signal?: AbortSignal): Promise<BTCTreasuryCompany[]> {
  return [];
}

export async function getBTCPurchaseHistory(
  _ticker: string,
  _limit = 50,
  _signal?: AbortSignal,
): Promise<BTCPurchaseHistory[]> {
  return [];
}

export async function getNewsHot(
  page = 1,
  pageSize = 20,
  _signal?: AbortSignal,
): Promise<{ list: NewsItem[]; page: number; page_size: number; total: number }> {
  return { list: [], page, page_size: pageSize, total: 0 };
}

export async function getIndexSnapshot(
  _indexTicker: string,
  _signal?: AbortSignal,
): Promise<typeof NEUTRAL_INDEX> {
  return { ...NEUTRAL_INDEX };
}
