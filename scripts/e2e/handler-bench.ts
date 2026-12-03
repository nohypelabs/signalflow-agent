/**
 * In-process handler benchmark for GET /api/signals.
 *
 * One fresh Node process = one cold measurement (no module-level caches shared
 * with a previous run). External upstreams (Hyperliquid info API) are mocked via
 * ./mock-upstream.cjs; SoDEX/SoSoValue were removed in the wave-4 migration.
 * A second request to the same URL measures the in-process result-cache path.
 *
 * Output: one JSON line on stdout.
 */
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);

async function main() {
  const latency = Number(process.env.MOCK_LATENCY_MS ?? '0');
  if (process.env.MOCK_LOG_FILE) process.env.MOCK_LOG_FILE = process.env.MOCK_LOG_FILE;
  process.env.MOCK_LATENCY_MS = String(latency);
  // Measure per-request cost; the module-load warm-up would race the benchmark.
  process.env.SIGNALFLOW_DISABLE_WARMUP = "1";
  require('./mock-upstream.cjs');

  const { GET } = await import('../../src/app/api/signals/route');

  const config = {
    engine: 'confluence',
    etfFlow: 30,
    sentiment: 25,
    macro: 20,
    momentum: 15,
    treasury: 10,
    minConfidence: 52,
    maxPositionSize: 5,
    autoExecute: true,
    // Unique per process so the route's 5-min result cache is always cold.
    slippage: Number((0.5 + Number(process.env.BENCH_RUN_ID ?? '0') * 0.001).toFixed(4)),
    maxDailyTrades: 10,
  };
  const strategy = encodeURIComponent(JSON.stringify(config));
  const url = `http://127.0.0.1/api/signals?type=intraday&strategy=${strategy}`;
  const urlSteady = (offset: number) => {
    const c = { ...config, slippage: Number((0.5 + Number(process.env.BENCH_RUN_ID ?? '0') * 0.001 + offset).toFixed(4)) };
    return `http://127.0.0.1/api/signals?type=intraday&strategy=${encodeURIComponent(JSON.stringify(c))}`;
  };

  async function callOnce(requestUrl: string = url) {
    const started = performance.now();
    const res = await GET(new Request(requestUrl));
    const text = await res.text();
    const elapsed = performance.now() - started;
    let signals = null;
    try {
      signals = JSON.parse(text)?.signals?.length ?? null;
    } catch {
      /* ignore */
    }
    return {
      ms: Number(elapsed.toFixed(2)),
      status: res.status,
      signals,
      bytes: Buffer.byteLength(text),
    };
  }

  // Optional warmup call (JIT/normalisation) — only used to assess steady-state.
  // A true "cold" data-gather measurement must set SKIP_WARMUP=1.
  const warmup = process.env.SKIP_WARMUP === '1' ? null : await callOnce();
  const cold = await callOnce();
  const warm = await callOnce();
  // Steady state: JIT warm, result-cache cold (unique keys), upstream TTL caches
  // may be warm at zero latency — use for before/after CPU comparisons only.
  const steadyA = await callOnce(urlSteady(0.05));
  const steadyB = await callOnce(urlSteady(0.06));
  const steadyMedian = Number(((steadyA.ms + steadyB.ms) / 2).toFixed(2));

  console.log(JSON.stringify({
    latencyMs: latency,
    warmup: warmup ? { ms: warmup.ms, status: warmup.status } : null,
    cold,
    warm,
    steady: [steadyA.ms, steadyB.ms],
    steadyMedian,
    coldToWarm: Number((cold.ms / warm.ms).toFixed(1)),
  }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
