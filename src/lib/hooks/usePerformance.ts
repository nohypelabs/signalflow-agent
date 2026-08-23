"use client";

import { useQuery } from "@tanstack/react-query";
import type { CoinPerf } from "../types/datasource";
import { fetchPerformance } from "../api/datasources";

export type { CoinPerf };

const PERF_LOCAL_STORAGE_KEY = "signalflow_performance_coins_cache";

function getLocalPerfCache(): { coins: CoinPerf[] } | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(PERF_LOCAL_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore storage errors */
  }
  return null;
}

function setLocalPerfCache(data: { coins: CoinPerf[] }): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(PERF_LOCAL_STORAGE_KEY, JSON.stringify(data));
  } catch {
    /* ignore storage errors */
  }
}

export function usePerformance() {
  const query = useQuery<{ coins: CoinPerf[] }, Error>({
    queryKey: ["performance-coins"],
    queryFn: async () => {
      const res = await fetchPerformance();
      if (res && res.coins) {
        setLocalPerfCache(res);
      }
      return res;
    },
    initialData: () => getLocalPerfCache() ?? undefined,
    staleTime: 60_000,
    refetchInterval: 300_000,
  });

  return {
    coins: query.data?.coins ?? [],
    loading: query.isPending && !query.data,
    error: query.error ? query.error.message : null,
  };
}

