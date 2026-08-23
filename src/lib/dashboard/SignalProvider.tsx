"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Signal } from "../types/signal";
import type { AIConfig } from "../types/datasource";
import { getProvider } from "../ai-providers";
import { useSignals } from "../hooks/useSignals";
import { useTradingType } from "../hooks/useTradingType";
import { useSignalGeneration } from "../hooks/useSignalGeneration";
import { useSignalHistory } from "../hooks/useSignalHistory";
import { loadStrategyConfig, serializeStrategyConfig } from "../strategy/config";

function pairToCoin(pair: string): string {
  return pair.split("/")[0];
}

function normalizePair(pair: string): string {
  return pair.replace(/^v/, "").replace(/_vUSDC$/, "/USDC").toUpperCase();
}

export function useSignalProviderState(
  aiConfig: AIConfig,
  tickers: { symbol: string; lastPx: string }[] | null,
  selectedPair: string,
) {
  const { tradingType } = useTradingType();
  const { data: signalsData, loading: signalsLoading, error: signalsError } = useSignals(tradingType);

  const {
    phase: signalPhase,
    baseSignal,
    aiThesis,
    aiError,
    analyzing,
    generate: generateRaw,
    clear: clearAISignal,
  } = useSignalGeneration(aiConfig, tradingType);

  const [selectedSignal, setSelectedSignal] = useState<Signal | null>(null);
  const [aiCoin, setAiCoin] = useState("BTC");
  const [includeAI, setIncludeAI] = useState(true);

  const aiSignal = baseSignal;
  const selectedPairKey = normalizePair(selectedPair);
  const pairScopedAiSignal = aiSignal && normalizePair(aiSignal.pair) === selectedPairKey ? aiSignal : null;
  const pairScopedSelectedSignal =
    selectedSignal && normalizePair(selectedSignal.pair) === selectedPairKey ? selectedSignal : null;
  const liveSignals: Signal[] = useMemo(() => signalsData?.signals ?? [], [signalsData?.signals]);
  const matchedLiveSignal = useMemo(() => {
    return liveSignals.find((s) => {
      const sPair = s.pair.toUpperCase();
      const selPair = selectedPair.toUpperCase();
      const selCoin = selPair.split("/")[0].replace(/^V/, "");
      return sPair === selPair || sPair.startsWith(selCoin) || sPair.includes(selCoin);
    }) ?? liveSignals[0] ?? null;
  }, [liveSignals, selectedPair]);

  const displaySignal = pairScopedAiSignal ?? pairScopedSelectedSignal ?? matchedLiveSignal;
  const liveDims = useMemo(() => {
    if (!signalsData?.dimensions || !displaySignal) return null;
    const coin = pairToCoin(displaySignal.pair).toUpperCase();
    return signalsData.dimensions[coin] ?? signalsData.dimensions[coin.toLowerCase()] ?? null;
  }, [signalsData, displaySignal]);

  const aiProviderLabel = getProvider(aiConfig.providerId)?.name || "Deepseek";

  const {
    history,
    hydrated: historyHydrated,
    recordSignal,
    resolveSignals,
    reResolveAll,
    stats: signalStats,
    byCoin: historyByCoin,
    calibration,
    equityCurve,
    drawdown,
    streaks,
    perCoin,
    frequency,
    dailyBreakdown,
    resolutionWindow,
    setResolutionWindow,
    exportCSV,
  } = useSignalHistory();

  const generate = useCallback(async (coin: string, includeAIOverride?: boolean, strategySerialized?: string) => {
    // Always pass the current strategy so generate respects e.g. liquidityFlow (orderbook/EMA screening etc.)
    const strategyToUse = strategySerialized ?? serializeStrategyConfig(loadStrategyConfig());
    const sig = await generateRaw(coin, includeAIOverride ?? includeAI, strategyToUse);
    if (sig) {
      // Record every generated signal so that the Signal Reliability / accuracy tracking
      // in the statcard actually sees live "Generate Signal" actions and can resolve them later.
      recordSignal(sig);
    }
    return sig;
  }, [generateRaw, includeAI, recordSignal]);

  const resolvePending = useCallback(() => {
    if (!tickers || !historyHydrated) return;
    for (const ticker of tickers) {
      const pair = ticker.symbol;
      const coin = pair.startsWith("v") ? pair.split("_")[0].replace("v", "") : pair.split("_")[0];
      const price = parseFloat(ticker.lastPx);
      if (coin && !Number.isNaN(price)) {
        resolveSignals(coin, price);
      }
    }
  }, [tickers, historyHydrated, resolveSignals]);

  useEffect(() => {
    resolvePending();
  }, [resolvePending]);

  useEffect(() => {
    const nextCoin = pairToCoin(selectedPair);
    if (nextCoin && nextCoin !== aiCoin) {
      setAiCoin(nextCoin);
    }
  }, [aiCoin, selectedPair]);

  return useMemo(() => ({
    signalsData,
    liveSignals,
    signalsLoading,
    signalsError,
    aiProviderLabel,
    aiSignal,
    baseSignal,
    aiThesis,
    aiError,
    signalPhase,
    analyzing,
    includeAI,
    setIncludeAI,
    generate,
    clearAISignal,
    aiCoin,
    setAiCoin,
    history,
    historyHydrated,
    recordSignal,
    resolveSignals,
    reResolveAll,
    signalStats,
    historyByCoin,
    calibration,
    equityCurve,
    drawdown,
    streaks,
    perCoin,
    frequency,
    dailyBreakdown,
    resolutionWindow,
    setResolutionWindow,
    exportCSV,
    selectedSignal,
    setSelectedSignal,
    displaySignal,
    liveDims,
  }), [
    signalsData,
    liveSignals,
    signalsLoading,
    signalsError,
    aiProviderLabel,
    aiSignal,
    baseSignal,
    aiThesis,
    aiError,
    signalPhase,
    analyzing,
    includeAI,
    generate,
    clearAISignal,
    aiCoin,
    history,
    historyHydrated,
    recordSignal,
    resolveSignals,
    reResolveAll,
    signalStats,
    historyByCoin,
    calibration,
    equityCurve,
    drawdown,
    streaks,
    perCoin,
    frequency,
    dailyBreakdown,
    resolutionWindow,
    exportCSV,
    selectedSignal,
    displaySignal,
    liveDims,
  ]);
}
