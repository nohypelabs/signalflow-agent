/**
 * Shared helpers for the historical-bug regression suite (workstream 3).
 *
 * Design goals:
 *  - deterministic (seeded LCG, no Math.random / no wall-clock dependence in fixtures)
 *  - no network: every helper builds local fixtures; tests mock `global.fetch`
 *  - no database / no Prisma import
 */
import type { SoDEXKline, SoDEXTicker } from "@/lib/types/trade";

/** Deterministic linear congruential generator (Numerical Recipes constants). */
export function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function mkTicker(overrides: Partial<SoDEXTicker> = {}): SoDEXTicker {
  const symbol = overrides.symbol ?? "vBTC_vUSDC";
  const lastPx = overrides.lastPx ?? "100";
  return {
    symbol,
    lastPx,
    openPx: lastPx,
    highPx: lastPx,
    lowPx: lastPx,
    volume: "1000",
    quoteVolume: "1000000",
    change: "0",
    changePct: 0,
    askPx: lastPx,
    askSz: "1",
    bidPx: lastPx,
    bidSz: "1",
    openTime: 1_700_000_000_000,
    closeTime: 1_700_003_600_000,
    ...overrides,
  };
}

export function mkKline(overrides: Partial<SoDEXKline> = {}): SoDEXKline {
  const close = overrides.c ?? "100";
  return {
    t: 1_700_000_000_000,
    o: close,
    h: close,
    l: close,
    c: close,
    v: "1000",
    q: "100000",
    ...overrides,
  };
}

/**
 * Build a deterministic OHLCV series.
 * @param n      number of bars
 * @param opts.start starting close, drift per bar, volatility (fraction of price), seed
 */
export function mkSeries(
  n: number,
  opts: { start?: number; drift?: number; volatility?: number; seed?: number } = {},
): SoDEXKline[] {
  const start = opts.start ?? 100;
  const drift = opts.drift ?? 0.001;
  const vol = opts.volatility ?? 0.01;
  const rand = lcg(opts.seed ?? 42);
  const out: SoDEXKline[] = [];
  let close = start;
  let t = 1_600_000_000_000;
  for (let i = 0; i < n; i++) {
    const shock = (rand() - 0.5) * 2 * vol;
    const next = Math.max(0.01, close * (1 + drift + shock));
    const high = Math.max(close, next) * (1 + rand() * vol * 0.5);
    const low = Math.min(close, next) * (1 - rand() * vol * 0.5);
    const volume = 1000 + rand() * 500;
    out.push({
      t: (t += 60_000),
      o: close.toFixed(6),
      h: high.toFixed(6),
      l: low.toFixed(6),
      c: next.toFixed(6),
      v: volume.toFixed(2),
      q: (volume * next).toFixed(2),
    });
    close = next;
  }
  return out;
}

/** JSON `Response` with the given body/status. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** SoDEX-shaped envelope: `{ data }`. */
export function sodexResponse(data: unknown, status = 200): Response {
  return jsonResponse({ data }, status);
}

/** SoSoValue-shaped envelope: `{ code: 0, data }`. */
export function sosoResponse(data: unknown): Response {
  return jsonResponse({ code: 0, data });
}

/** Read the first `count` chunks from a streaming Response (bounded by timeout). */
export async function readSseChunks(
  res: Response,
  opts: { count?: number; timeoutMs?: number; settleMs?: number } = {},
): Promise<string> {
  const count = opts.count ?? 3;
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const settleMs = opts.settleMs ?? 0;
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (text.split("\n\n").length - 1 < count && Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), Math.max(1, deadline - Date.now())),
        ),
      ]);
      if (next.done) break;
      if (next.value) text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    // Let the route's producer finish attaching interval timers before the
    // consumer cancels, so its cleanup path can clear them (no open handles).
    if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
    await reader.cancel().catch(() => {});
  }
  return text;
}

/** Parse an SSE body into JSON entries. */
export function parseSse(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: "))
    .map((block) => JSON.parse(block.slice(6)) as Record<string, unknown>);
}
