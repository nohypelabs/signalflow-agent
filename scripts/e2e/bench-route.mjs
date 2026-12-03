#!/usr/bin/env node
/**
 * End-to-end benchmark for `GET /api/signals` against a real `next start`
 * production server with all external upstreams mocked (no real network).
 *
 * Measures:
 *   cold  — unique strategy cache key, fresh server process, cleared file cache
 *           => full data-gather (Hyperliquid) + engine computation path
 *   warm  — same URL immediately after => in-memory/file 5-min result cache path
 * and repeats the pair at simulated upstream latencies (0 / 100 / 250 ms).
 * The mock serves Hyperliquid info shapes (wave-4 data source).
 *
 * Usage: node scripts/e2e/bench-route.mjs [--runs 5] [--out reports/perf/e2e.json]
 * Requires a production build in .next (run `pnpm build` first).
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = new URL('../..', import.meta.url).pathname;
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const RUNS = Number(arg('runs', '5'));
const OUT = arg('out', 'reports/perf/e2e-baseline.json');
const PORT = Number(arg('port', '3179'));
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK = join(ROOT, 'scripts/e2e/mock-upstream.cjs');
const LOGDIR = join(ROOT, '.ci/e2e');
const CACHE_DIR = join(ROOT, '.next/cache/signalflow');
const NEXT_BIN = join(ROOT, 'node_modules/next/dist/bin/next');

if (!existsSync(join(ROOT, '.next/BUILD_ID'))) {
  console.error('No production build found (.next/BUILD_ID). Run `pnpm build` first.');
  process.exit(1);
}
mkdirSync(LOGDIR, { recursive: true });

let server = null;
let serverSeq = 0;
let currentLog = '';

async function startServer(latencyMs) {
  serverSeq += 1;
  currentLog = join(LOGDIR, `mock-${serverSeq}.log`);
  writeFileSync(currentLog, '');
  const env = {
    ...process.env,
    NODE_OPTIONS: `--require ${MOCK}`,
    MOCK_LATENCY_MS: String(latencyMs),
    MOCK_LOG_FILE: currentLog,
    NEXT_TELEMETRY_DISABLED: '1',
    SOSOVALUE_API_KEY: 'benchmark-mock',
    SODEX_API_KEY_NAME: 'benchmark-mock',
    SODEX_NETWORK: 'mainnet',
    SIGNALFLOW_RATE_LIMIT_SIGNALS_MAX: '600',
  };
  server = spawn(process.execPath, [NEXT_BIN, 'start', '-p', String(PORT)], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const startup = performance.now();
  const timeoutAt = startup + 60_000;
  for (;;) {
    if (performance.now() > timeoutAt) throw new Error('next start did not become ready in 60s');
    try {
      const res = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) break;
    } catch {
      /* not ready */
    }
    await sleep(150);
  }
  return performance.now() - startup;
}

async function stopServer() {
  if (!server) return;
  const proc = server;
  server = null;
  proc.kill('SIGTERM');
  await Promise.race([
    new Promise((r) => proc.once('exit', r)),
    sleep(5000).then(() => proc.kill('SIGKILL')),
  ]);
}

function upstreamCountSince(startLine) {
  if (!existsSync(currentLog)) return 0;
  const lines = readFileSync(currentLog, 'utf8').trim().split('\n').filter(Boolean);
  return Math.max(0, lines.length - startLine);
}

function logLineCount() {
  if (!existsSync(currentLog)) return 0;
  return readFileSync(currentLog, 'utf8').trim().split('\n').filter(Boolean).length;
}

function uniqueStrategy(i) {
  const cfg = {
    engine: 'confluence',
    etfFlow: 30,
    sentiment: 25,
    macro: 20,
    momentum: 15,
    treasury: 10,
    minConfidence: 52,
    maxPositionSize: 5,
    autoExecute: true,
    // unique per run => unique result-cache key => real cold computation
    slippage: Number((0.5 + i * 0.01).toFixed(4)),
    maxDailyTrades: 10,
  };
  return encodeURIComponent(JSON.stringify(cfg));
}

async function hitSignals(strategyParam) {
  const started = performance.now();
  const res = await fetch(`${BASE}/api/signals?type=intraday&strategy=${strategyParam}`, {
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  const elapsed = performance.now() - started;
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* leave null */
  }
  return {
    ms: Number(elapsed.toFixed(2)),
    status: res.status,
    signalCount: Array.isArray(parsed?.signals) ? parsed.signals.length : null,
    bytes: Buffer.byteLength(text),
    error: res.ok ? undefined : text.slice(0, 300),
  };
}

function pct(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

async function scenario(label, latencyMs, coldRuns, warmRuns) {
  const cold = [];
  const warm = [];
  const coldUpstream = [];
  const serverStarts = [];

  for (let i = 0; i < coldRuns; i++) {
    rmSync(CACHE_DIR, { recursive: true, force: true });
    const startupMs = await startServer(latencyMs);
    serverStarts.push(Number(startupMs.toFixed(0)));
    await sleep(100); // let server settle before measuring
    const before = logLineCount();
    const strategy = uniqueStrategy(i);
    const result = await hitSignals(strategy);
    result.upstreamRequests = upstreamCountSince(before);
    cold.push(result);
    coldUpstream.push(result.upstreamRequests);
    if (result.status !== 200 || !result.signalCount) {
      console.error(`[${label}] cold run failed:`, result);
    }
    for (let j = 0; j < warmRuns; j++) {
      warm.push(await hitSignals(strategy));
    }
    await stopServer();
  }

  const coldMs = cold.map((r) => r.ms).sort((a, b) => a - b);
  const warmMs = warm.map((r) => r.ms).sort((a, b) => a - b);
  return {
    label,
    mockLatencyMs: latencyMs,
    serverStartupMs: serverStarts,
    cold: {
      runs: coldMs,
      median: pct(coldMs, 50),
      p95: pct(coldMs, 95),
      upstreamRequests: coldUpstream,
      signalCounts: cold.map((r) => r.signalCount),
      statuses: cold.map((r) => r.status),
    },
    warm: {
      count: warmMs.length,
      median: pct(warmMs, 50),
      p95: pct(warmMs, 95),
      min: warmMs[0] ?? null,
    },
    speedupColdToWarm: coldMs.length && warmMs.length
      ? Number((pct(coldMs, 50) / pct(warmMs, 50)).toFixed(1))
      : null,
  };
}

try {
  const results = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    note: 'External upstreams are mocked in-process via preload; no real network. Cold = fresh server process + unique strategy cache key + cleared file cache. Warm = same URL immediately after (result cache).',
    scenarios: [],
  };
  results.scenarios.push(await scenario('offline (0 ms upstream)', 0, RUNS, 15));
  results.scenarios.push(await scenario('simulated 100 ms upstream', 100, Math.max(3, Math.ceil(RUNS / 2)), 10));
  results.scenarios.push(await scenario('simulated 250 ms upstream', 250, Math.max(3, Math.ceil(RUNS / 2)), 10));

  const outPath = join(ROOT, OUT);
  mkdirSync(join(ROOT, 'reports/perf'), { recursive: true });
  writeFileSync(outPath, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  console.log(`\nwrote ${outPath}`);
} finally {
  await stopServer();
}
