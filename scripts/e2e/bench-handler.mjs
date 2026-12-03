#!/usr/bin/env node
/**
 * Orchestrates the in-process handler benchmark: each run is a FRESH Node
 * process (true cold module/upstream caches), all external HTTP mocked.
 *
 * Usage: node scripts/e2e/bench-handler.mjs [--runs 5] [--out reports/perf/e2e-handler.json]
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const CACHE_DIR = join(ROOT, '.next/cache/signalflow');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const RUNS = Number(arg('runs', '5'));
const OUT = arg('out', 'reports/perf/e2e-handler-baseline.json');

function runOnce(latencyMs, runId) {
  rmSync(CACHE_DIR, { recursive: true, force: true });
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'scripts/e2e/handler-bench.ts'],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          SKIP_WARMUP: '1',
          MOCK_LATENCY_MS: String(latencyMs),
          MOCK_LOG_FILE: '',
          BENCH_RUN_ID: String(runId),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`run ${runId} failed (exit ${code}): ${stderr.slice(-800)}`));
        return;
      }
      const line = stdout.trim().split('\n').filter(Boolean).at(-1);
      try {
        resolve({ ...JSON.parse(line), wallMs: Date.now() - started });
      } catch {
        reject(new Error(`run ${runId}: unparsable output: ${stdout.slice(-500)}`));
      }
    });
  });
}

function pct(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

try {
  const result = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    note: 'Fresh Node process per run; all upstream HTTP mocked in-process; cold = first GET /api/signals in that process (SKIP_WARMUP=1); warm = second identical request (in-memory result cache).',
    scenarios: [],
  };
  let runCounter = 0;
  for (const latencyMs of [0, 100, 250]) {
    const runs = [];
    const count = latencyMs === 0 ? RUNS : Math.max(3, Math.ceil(RUNS / 2));
    for (let i = 0; i < count; i++) {
      runs.push(await runOnce(latencyMs, ++runCounter));
    }
    const cold = runs.map((r) => r.cold.ms);
    const warm = runs.map((r) => r.warm.ms);
    result.scenarios.push({
      latencyMs,
      runs: runs.map((r) => ({
        coldMs: r.cold.ms,
        warmMs: r.warm.ms,
        signals: r.cold.signals,
        status: r.cold.status,
        coldBytes: r.cold.bytes,
        coldToWarm: r.coldToWarm,
        steadyMs: r.steadyMedian,
      })),
      coldMedianMs: pct(cold, 50),
      steadyMedianMs: pct(runs.map((r) => r.steadyMedian), 50),
      coldP95Ms: pct(cold, 95),
      warmMedianMs: pct(warm, 50),
      warmP95Ms: pct(warm, 95),
      speedupColdToWarm: Number((pct(cold, 50) / pct(warm, 50)).toFixed(1)),
    });
  }
  const outPath = join(ROOT, OUT);
  mkdirSync(join(ROOT, 'reports/perf'), { recursive: true });
  writeFileSync(outPath, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log(`\nwrote ${outPath}`);
} catch (err) {
  console.error(err);
  process.exit(1);
}
