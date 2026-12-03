import { getFileCache, setFileCache } from "@/lib/api/file-cache";
import type { MarketSnapshot } from "@/lib/sosovalue";
import { getKlines as getSodexKlines, getOrderbook, getRecentTrades } from "@/lib/sodex";
import type { OrderBook, SoDEXKline } from "@/lib/sodex-types";
import type { SoDEXTrade } from "@/lib/types/trade";
import { getPerpsTickers } from "@/lib/sodex-perps";
import type { SoDEXPerpsTicker } from "@/lib/sodex-perps";
import { pairToSodexSymbol, SUPPORTED_SIGNAL_PAIRS } from "@/lib/pair-map";
import { generateSignalsV2 } from "@/lib/strategy/signal-engine-v2";
import {
  DEFAULT_STRATEGY_CONFIG,
  deserializeStrategyConfig,
  strategyConfigKey,
  toActiveStrategySummary,
} from "@/lib/strategy/config";
import {
  applyConfluenceStrategyPolicy,
  generateLiquidityFlowSignals,
  liquidityDimensionsFromSignals,
} from "@/lib/strategy/policy-engine";
import {
  scoreETF,
  scoreSentiment,
  scoreMacro,
  scoreMomentum,
  scoreTreasury,
  dynamicWeightScore,
} from "@/lib/strategy/signal-engine";
import type { Signal } from "@/lib/types/signal";
import { jsonNoCache } from "@/lib/api/no-cache";
import type { TradingType } from "@/lib/types/trading-type";
import { checkRateLimit } from "@/lib/security/rate-limit";

export const dynamic = "force-dynamic";

// ── Pairs to generate signals for ────────────────────────

const SIGNAL_PAIRS = SUPPORTED_SIGNAL_PAIRS;

// ── Trading Type → Primary Timeframe ─────────────────────

const PRIMARY_TF: Record<TradingType, { interval: string; limit: number; label: string }> = {
  scalping: { interval: "15m", limit: 250, label: "15M" },
  intraday: { interval: "1h", limit: 250, label: "1H" },
  swing: { interval: "4h", limit: 250, label: "4H" },
  position: { interval: "1d", limit: 250, label: "1D" },
};

const CONFLUENCE_TF: Record<TradingType, Array<{ interval: string; limit: number; label: string }>> = {
  scalping: [
    { interval: "1h", limit: 120, label: "1H" },
    { interval: "4h", limit: 60, label: "4H" },
  ],
  intraday: [
    { interval: "4h", limit: 120, label: "4H" },
    { interval: "1d", limit: 60, label: "1D" },
  ],
  swing: [
    { interval: "1h", limit: 120, label: "1H" },
    { interval: "1d", limit: 120, label: "1D" },
  ],
  position: [
    { interval: "4h", limit: 120, label: "4H" },
    { interval: "1h", limit: 120, label: "1H" },
  ],
};

// ── In-memory cache ──────────────────────────────────────

const cache = new Map<string, { data: unknown; ts: number }>();
const CACHE_MS = 5 * 60_000;
const LIQUIDITY_CACHE_MS = 5_000;
const MAX_CACHE_ENTRIES = 50;

function setCachedResult(key: string, data: unknown) {
  const now = Date.now();
  for (const [cachedKey, entry] of cache) {
    if (now - entry.ts >= CACHE_MS) cache.delete(cachedKey);
  }
  if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = [...cache.entries()]
      .sort(([, a], [, b]) => a.ts - b.ts)[0]?.[0];
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(key, { data, ts: now });
  setFileCache(`signals_${key}`, data);
}

// ── Fetch with timeout + abort ───────────────────────────

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), ms);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  const timeoutP = new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms));

  return Promise.race([
    promise.finally(() => {
      clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
    }),
    timeoutP.finally(() => {
      clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
    }),
  ]);
}

// ── Route handler ─────────────────────────────────────────

export async function GET(request: Request) {
  const limited = checkRateLimit(request, "signals");
  if (limited) return limited;

  const url = new URL(request.url);
  const typeParam = url.searchParams.get("type");
  const tradingType: TradingType | null =
    typeParam && ["scalping", "intraday", "swing", "position"].includes(typeParam)
      ? typeParam as TradingType
      : null;
  const strategyConfig = deserializeStrategyConfig(url.searchParams.get("strategy"));
  const cacheKey = `${tradingType ?? "all"}:${strategyConfigKey(strategyConfig)}`;
  const cacheTtl = strategyConfig.engine === "liquidityFlow" ? LIQUIDITY_CACHE_MS : CACHE_MS;

  // Check memory cache first, fallback to persistent file cache
  let cachedVal = cache.get(cacheKey);
  let isExpired = false;

  if (!cachedVal) {
    const fileCacheObj = getFileCache<unknown>(`signals_${cacheKey}`, cacheTtl);
    if (fileCacheObj) {
      cachedVal = { data: fileCacheObj.data, ts: Date.now() - (fileCacheObj.isExpired ? cacheTtl + 1000 : 0) };
      cache.set(cacheKey, cachedVal);
      isExpired = fileCacheObj.isExpired;
    }
  } else {
    isExpired = Date.now() - cachedVal.ts >= cacheTtl;
  }

  const reqSignal = (request as unknown as { signal?: AbortSignal }).signal;

  if (cachedVal) {
    if (isExpired) {
      // Stale-while-revalidate: return stale data immediately, regenerate in background.
      void generateAndCache(cacheKey, tradingType, strategyConfig, reqSignal).catch(() => {});
    }
    return jsonNoCache(cachedVal.data);
  }

  try {
    const result = await generateAndCache(cacheKey, tradingType, strategyConfig, reqSignal);
    return jsonNoCache(result);
  } catch (err) {
    return jsonNoCache(
      { error: err instanceof Error ? err.message : "Failed" },
      { status: 502 },
    );
  }
}

// ── Shared generation (used by both cold path and background revalidation) ──
async function generateAndCache(
  cacheKey: string,
  tradingType: TradingType | null,
  strategyConfig: ReturnType<typeof deserializeStrategyConfig>,
  signal?: AbortSignal,
): Promise<unknown> {
  const ac = new AbortController();
  if (signal) {
    signal.addEventListener("abort", () => ac.abort(), { once: true });
  }

  try {
    // ── LIQUIDITY FLOW PATH (legacy separate generator) ───────────────────────────────
    if (strategyConfig.engine === "liquidityFlow") {
      const klinesMap = new Map<string, SoDEXKline[]>();
      const orderbooks = new Map<string, OrderBook>();
      const tradesMap = new Map<string, SoDEXTrade[]>();

      await Promise.all(
        SIGNAL_PAIRS.map(async (pair) => {
          const base = pair.split("/")[0];
          const symbol = pairToSodexSymbol(pair);
          if (!symbol) return;

          const [klines, orderbook, trades] = await Promise.all([
            withTimeout(
              getSodexKlines(symbol, "1h", 120).catch(() => []),
              8_000,
              [] as SoDEXKline[],
              ac.signal,
            ),
            withTimeout(
              getOrderbook(symbol, 20).catch(() => null),
              5_000,
              null,
              ac.signal,
            ),
            withTimeout(
              getRecentTrades(symbol, 200).catch(() => []),
              5_000,
              [] as SoDEXTrade[],
              ac.signal,
            ),
          ]);

          if (klines.length > 0) {
            klines.sort((a, b) => a.t - b.t);
            klinesMap.set(base, klines);
          }
          if (orderbook) orderbooks.set(base, orderbook);
          if (trades.length > 0) tradesMap.set(base, trades);
        }),
      );

      // Fetch perps tickers for funding rate + OI
      const perpsTickersMap = new Map<string, SoDEXPerpsTicker>();
      const hlFundingRates = new Map<string, number>();
      try {
        const perpsTickers = await withTimeout(
          getPerpsTickers().catch(() => []),
          5_000,
          [] as SoDEXPerpsTicker[],
          ac.signal,
        );
        for (const ticker of perpsTickers) {
          const base = ticker.symbol.split("-")[0]?.toUpperCase();
          if (base) perpsTickersMap.set(base, ticker);
        }
      } catch { /* Perps optional */ }

      const signals = generateLiquidityFlowSignals({
        pairs: SIGNAL_PAIRS,
        klinesMap,
        orderbooks,
        config: strategyConfig,
        perpsTickers: perpsTickersMap,
        recentTrades: tradesMap,
        hlFundingRates,
      });
      const dimensions = liquidityDimensionsFromSignals(signals);
      const overall = Object.fromEntries(signals.map((s) => [
        s.pair.split("/")[0],
        s.confidence,
      ]));
      const weights = Object.fromEntries(signals.map((s) => [
        s.pair.split("/")[0],
        { etfFlow: 0, sentiment: 0, macro: 0, momentum: 100, treasury: 0 },
      ]));
      const result = {
        updated: Date.now(),
        engine: "liquidity-flow",
        strategy: toActiveStrategySummary(strategyConfig),
        signals,
        sources: {
          etf: false,
          macro: false,
          treasuries: false,
          treasuryActivity: false,
          news: false,
          snapshots: 0,
          sodexKlines: klinesMap.size,
          orderbooks: orderbooks.size,
          trades: tradesMap.size,
          perps: perpsTickersMap.size,
          hyperliquid: hlFundingRates.size,
        },
        indices: {},
        dimensions,
        overall,
        weights,
        capped: {},
      };

      setCachedResult(cacheKey, result);
      return result;
    }

    // ── Confluence V3 PATH (Optimized Parallel Execution) ─────────────────────────────

    const effectiveType = tradingType ?? "intraday";
    const primaryTF = PRIMARY_TF[effectiveType];
    const confluenceTFs = CONFLUENCE_TF[effectiveType];

    // Prepare async maps & structures
    const klinesMap = new Map<string, SoDEXKline[]>();
    const confluenceKlinesMaps = confluenceTFs.map(() => new Map<string, SoDEXKline[]>());
    const orderbooks = new Map<string, OrderBook>();
    const recentTrades = new Map<string, SoDEXTrade[]>();
    const perpsTickersMap = new Map<string, SoDEXPerpsTicker>();

    // 1. Perp market context (Hyperliquid): funding rate, open interest, mark price.
    //    SoSoValue fundamentals (ETF/news/macro/treasuries) were decommissioned in
    //    the wave-4 data migration; the engine's fundamental dimensions degrade to
    //    neutral via their existing "no data" branches.
    const perpsTickersPromise = withTimeout(
      getPerpsTickers().catch(() => [] as SoDEXPerpsTicker[]),
      5_000,
      [] as SoDEXPerpsTicker[],
      ac.signal,
    );

    // 2. Parallel pair market data fetching (klines = 3 timeframes, micro = top 3)
    const pairMarketDataPromise = Promise.all(
      SIGNAL_PAIRS.flatMap((pair) => {
        const base = pair.split("/")[0];
        const symbol = pairToSodexSymbol(pair);
        if (!symbol) return [];

        const tasks: Promise<void>[] = [];

        // Primary TF Klines (Fast)
        tasks.push(
          withTimeout(
            getSodexKlines(symbol, primaryTF.interval, primaryTF.limit).catch(() => []),
            2_500,
            [] as SoDEXKline[],
            ac.signal,
          ).then((klines) => {
            if (klines.length > 0) {
              klines.sort((a, b) => a.t - b.t);
              klinesMap.set(base, klines);
            }
          }),
        );

        // Confluence TFs Klines (Fast)
        confluenceTFs.forEach((tf, idx) => {
          tasks.push(
            withTimeout(
              getSodexKlines(symbol, tf.interval, tf.limit).catch(() => []),
              2_500,
              [] as SoDEXKline[],
              ac.signal,
            ).then((klines) => {
              if (klines.length > 0) {
                klines.sort((a, b) => a.t - b.t);
                confluenceKlinesMaps[idx].set(base, klines);
              }
            }),
          );
        });

        // Microstructure (Orderbook & Trades for top 3 pairs to maximize speed)
        if (["BTC", "ETH", "SOL"].includes(base)) {
          tasks.push(
            withTimeout(
              getOrderbook(symbol, 20).catch(() => null),
              2_000,
              null as OrderBook | null,
              ac.signal,
            ).then((ob) => {
              if (ob) orderbooks.set(base, ob);
            }),
          );

          tasks.push(
            withTimeout(
              getRecentTrades(symbol, 100).catch(() => []),
              2_000,
              [] as SoDEXTrade[],
              ac.signal,
            ).then((trades) => {
              if (trades.length) recentTrades.set(base, trades);
            }),
          );
        }

        return tasks;
      }),
    );

    const [perpsTickersRes] = await Promise.all([perpsTickersPromise, pairMarketDataPromise]);
    for (const t of perpsTickersRes) {
      const base = t.symbol.split("-")[0]?.toUpperCase();
      if (base) perpsTickersMap.set(base, t);
    }


    // ── Generate signals on PRIMARY TF (now with micro fused) ───────────────────
    const v2Signals = generateSignalsV2({
      pairs: SIGNAL_PAIRS,
      klinesMap,
      tradingType: tradingType ?? undefined,
      typeProfiles: strategyConfig.typeProfiles,
      // Pass micro maps — builder will pick per-pair inside the loop
      orderbooks,
      recentTrades,
      perpsTickers: perpsTickersMap,
    });

    // ── Generate confluence signals on each TF ───────────
    const confluenceSignals = confluenceTFs.map((_tf, idx) =>
      generateSignalsV2({
        pairs: SIGNAL_PAIRS,
        klinesMap: confluenceKlinesMaps[idx],
        tradingType: tradingType ?? undefined,
        typeProfiles: strategyConfig.typeProfiles,
        // same micro maps (micro not TF-dependent)
        orderbooks,
        recentTrades,
        perpsTickers: perpsTickersMap,
      }),
    );

    const confluenceMaps = confluenceSignals.map((sgnls) =>
      new Map(sgnls.map((s) => [s.pair.split("/")[0], s])),
    );

    // ── Compute Multi-TF Confluence ──────────────────────
    function getDirection(action: string): "bullish" | "bearish" | "neutral" {
      if (action === "STRONG_LONG" || action === "LONG" || action === "WEAK_LONG") return "bullish";
      if (action === "STRONG_SHORT" || action === "SHORT" || action === "WEAK_SHORT") return "bearish";
      return "neutral";
    }

    function computeMultiTFConfluence(
      base: string,
      primary: typeof v2Signals[0],
    ): { score: number; details: { tf: string; action: string; direction: string; confidence: number }[] } {
      const conDirs = confluenceTFs.map((_tf, idx) => {
        const s = confluenceMaps[idx].get(base);
        return s ? getDirection(s.action) : "neutral";
      });

      const primaryDir = getDirection(primary.action);

      const details = [
        { tf: primaryTF.label, action: primary.action, direction: primaryDir, confidence: primary.confidence },
        ...confluenceTFs.map((tf, idx) => {
          const s = confluenceMaps[idx].get(base);
          return {
            tf: tf.label,
            action: s?.action ?? "HOLD",
            direction: conDirs[idx],
            confidence: s?.confidence ?? 50,
          };
        }),
      ];

      const directions = [primaryDir, ...conDirs].filter((d) => d !== "neutral");
      if (directions.length === 0) return { score: 30, details };

      const bullish = directions.filter((d) => d === "bullish").length;
      const bearish = directions.filter((d) => d === "bearish").length;
      const total = directions.length;

      let score: number;
      if (total === 3) {
        if (bullish === 3 || bearish === 3) score = 95;
        else if (bullish === 2 || bearish === 2) score = 70;
        else score = 30;
      } else if (total === 2) {
        if (bullish === 2 || bearish === 2) score = 80;
        else score = 40;
      } else {
        score = 50;
      }

      if (primary.confidence >= 80 && score >= 70) score = Math.min(100, score + 5);

      return { score, details };
    }

    const multiTFResults = new Map<string, { score: number; details: { tf: string; action: string; direction: string; confidence: number }[] }>();
    for (const signal of v2Signals) {
      const base = signal.pair.split("/")[0];
      multiTFResults.set(base, computeMultiTFConfluence(base, signal));
    }

    // Convert V2 signals to Signal type (backward compat)
    const baseSignals: Signal[] = v2Signals.map((s) => ({
      ...s,
      action: s.action === "STRONG_LONG" || s.action === "LONG" || s.action === "WEAK_LONG"
        ? "LONG" as const
        : s.action === "STRONG_SHORT" || s.action === "SHORT" || s.action === "WEAK_SHORT"
          ? "SHORT" as const
          : "HOLD" as const,
      actionV2: s.action,
      regime: s.regime,
      factors: s.factors,
      confluence: s.confluence,
      tradingType: s.tradingType,
      setup: s.setup,
      quality: s.quality,
      multiTF: multiTFResults.get(s.pair.split("/")[0]),
    }));
    const signals = applyConfluenceStrategyPolicy(baseSignals, strategyConfig);

    // ── Build dimension data (backward compat; fundamentals neutral post-migration) ──
    function buildDimensions(base: string) {
      const perps = perpsTickersMap.get(base);
      const snap: MarketSnapshot | undefined = perps
        ? {
            price: Number(perps.lastPx) || 0,
            change_pct_24h: perps.changePct || 0,
            turnover_24h: Number(perps.quoteVolume) || 0,
            marketcap: 0,
            high_24h: Number(perps.highPx) || 0,
            low_24h: Number(perps.lowPx) || 0,
            ath: 0,
            down_from_ath: "—",
            marketcap_rank: 0,
          }
        : undefined;
      return {
        etfFlow: scoreETF([]),
        sentiment: scoreSentiment([]),
        macro: scoreMacro([]),
        momentum: snap ? scoreMomentum(snap) : { score: 50, detail: "No price data" },
        treasury: scoreTreasury([], []),
      };
    }

    // Build dynamic dimensions for all pairs
    const dimensionsMap: Record<string, ReturnType<typeof buildDimensions>> = {};
    const overallMap: Record<string, number> = {};
    const weightsMap: Record<string, Record<string, number>> = {};
    const cappedMap: Record<string, string[]> = {};

    for (const signal of signals) {
      const coin = signal.pair.split("/")[0];
      const dims = buildDimensions(coin);
      const weighted = dynamicWeightScore(dims);

      dimensionsMap[coin] = dims;
      overallMap[coin] = weighted.overall;
      weightsMap[coin] = weighted.weights;
      cappedMap[coin] = weighted.capped;
    }

    const result = {
      updated: Date.now(),
      engine: "v3",
      strategy: toActiveStrategySummary(strategyConfig),
      signals,
      sources: {
        marketData: "hyperliquid",
        etf: false,
        macro: false,
        treasuries: false,
        treasuryActivity: false,
        news: false,
        snapshots: 0,
        sodexKlines: klinesMap.size,
        orderbooks: orderbooks.size,
        trades: recentTrades.size,
        perps: perpsTickersMap.size,
        primaryTF: primaryTF.label,
        confluenceTFs: confluenceTFs.map((tf) => tf.label),
        indices: { btc: false, eth: false },
      },
      indices: {
        BTC: null,
        ETH: null,
      },
      dimensions: dimensionsMap,
      overall: overallMap,
      weights: weightsMap,
      capped: cappedMap,
      btcTreasuries: [],
      purchaseHistory: [],
    };

    setCachedResult(cacheKey, result);
    return result;
  } catch (err) {
    return jsonNoCache(
      { error: err instanceof Error ? err.message : "Failed" },
      { status: 502 },
    );
  }
}

// ── Warm-up cache on module load ─────────────────────────
// Pre-generates the default (intraday) signal set once at server boot so the
// first visitor gets a cached response instead of waiting on the cold
// Hyperliquid fetch waves (klines for 10 pairs × 3 timeframes + micro).
if (process.env.NODE_ENV !== "test" && process.env.SIGNALFLOW_DISABLE_WARMUP !== "1") {
  const warmKey = `all:${strategyConfigKey(DEFAULT_STRATEGY_CONFIG)}`;
  if (!cache.has(warmKey)) {
    generateAndCache(warmKey, null, DEFAULT_STRATEGY_CONFIG).catch(() => {});
  }
}
