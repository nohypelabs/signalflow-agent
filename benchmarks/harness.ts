// Micro-benchmark harness for the CPU hot path.
// Design goals: deterministic reporting, per-op nanosecond sampling with
// p50/p95 percentiles, no external benchmark dependency.
import { execSync } from "node:child_process";
import { cpus, platform, arch, totalmem } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface BenchOptions {
  /** Measured iterations per benchmark. */
  iterations?: number;
  /** Untimed warm-up iterations (default: 10% of iterations, min 10). */
  warmup?: number;
}

export interface BenchRow {
  group: string;
  name: string;
  iterations: number;
  warmup: number;
  samples: number;
  /** Milliseconds per operation (mean, wall clock). */
  msPerOp: number;
  /** Milliseconds per operation (process CPU time: user+system). Robust to
   *  ambient scheduling noise from other processes on the machine. */
  cpuMsPerOp: number;
  opsPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  totalMs: number;
}

export interface BenchResults {
  generatedAt: string;
  environment: EnvironmentInfo;
  rows: BenchRow[];
  groups: Record<string, { rows: number; totalMs: number }>;
  meta: Record<string, unknown>;
}

export interface EnvironmentInfo {
  node: string;
  pnpm: string;
  platform: string;
  arch: string;
  cpu: string;
  cpuCount: number;
  totalMemGb: number;
  gitCommit: string;
  gitBranch: string;
}

const NS_PER_MS = 1_000_000;

function nowNs(): bigint {
  return process.hrtime.bigint();
}

function quantile(sortedMs: number[], q: number): number {
  if (sortedMs.length === 0) return 0;
  const idx = Math.min(sortedMs.length - 1, Math.max(0, Math.ceil(q * sortedMs.length) - 1));
  return sortedMs[idx];
}

/**
 * Time `fn` with `iterations` per-op samples.
 * `fn` receives the iteration index so callers can rotate inputs if needed
 * (rotating inputs avoids accidental memoization skewing the measurement).
 */
export function bench(
  group: string,
  name: string,
  fn: (iteration: number) => void,
  options: BenchOptions = {},
): BenchRow {
  const iterations = Math.max(1, options.iterations ?? 200);
  const warmup = Math.max(0, options.warmup ?? Math.min(50, Math.max(10, Math.floor(iterations / 10))));

  for (let i = 0; i < warmup; i++) fn(i);

  const samples = new Array<number>(iterations);
  const startTotal = nowNs();
  const cpuStart = process.cpuUsage();
  for (let i = 0; i < iterations; i++) {
    const start = nowNs();
    fn(i);
    const end = nowNs();
    samples[i] = Number(end - start) / NS_PER_MS;
  }
  const totalNs = Number(nowNs() - startTotal);
  const cpuElapsed = process.cpuUsage(cpuStart);
  const cpuMs = (cpuElapsed.user + cpuElapsed.system) / 1000;

  samples.sort((a, b) => a - b);
  const sum = samples.reduce((s, v) => s + v, 0);
  const mean = sum / samples.length;
  const row: BenchRow = {
    group,
    name,
    iterations,
    warmup,
    samples: samples.length,
    msPerOp: round(mean, 6),
    cpuMsPerOp: round(cpuMs / iterations, 6),
    opsPerSec: round(1_000 / mean, 1),
    p50Ms: round(quantile(samples, 0.5), 6),
    p95Ms: round(quantile(samples, 0.95), 6),
    p99Ms: round(quantile(samples, 0.99), 6),
    minMs: round(samples[0], 6),
    maxMs: round(samples[samples.length - 1], 6),
    totalMs: round(totalNs / NS_PER_MS, 2),
  };
  return row;
}

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function environment(): EnvironmentInfo {
  let gitCommit = "unknown";
  let gitBranch = "unknown";
  try {
    gitCommit = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    gitBranch = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf8" }).trim();
  } catch {
    /* git not available (not a failure: environment metadata only) */
  }
  let pnpm = "unknown";
  try {
    pnpm = execSync("pnpm --version", { encoding: "utf8" }).trim();
  } catch {
    /* pnpm not on PATH */
  }
  return {
    node: process.version,
    pnpm,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
    totalMemGb: round(totalmem() / 1024 ** 3, 2),
    gitCommit,
    gitBranch,
  };
}

export function buildResults(rows: BenchRow[], meta: Record<string, unknown> = {}): BenchResults {
  const groups: BenchResults["groups"] = {};
  for (const row of rows) {
    const entry = groups[row.group] ?? { rows: 0, totalMs: 0 };
    entry.rows += 1;
    entry.totalMs = round(entry.totalMs + row.totalMs, 2);
    groups[row.group] = entry;
  }
  return {
    generatedAt: new Date().toISOString(),
    environment: environment(),
    rows,
    groups,
    meta,
  };
}

export function writeResults(path: string, results: BenchResults): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(results, null, 2)}\n`);
}

/** Human-readable table used on stdout and pasted into reports. */
export function formatTable(results: BenchResults): string {
  const header = ["group", "benchmark", "cpu_ms/op", "ms/op", "ops/s", "p50", "p95", "iters"];
  const lines = [header.join("\t")];
  for (const row of results.rows) {
    lines.push(
      [
        row.group,
        row.name,
        String(row.cpuMsPerOp),
        String(row.msPerOp),
        String(row.opsPerSec),
        String(row.p50Ms),
        String(row.p95Ms),
        String(row.iterations),
      ].join("\t"),
    );
  }
  return lines.join("\n");
}

/**
 * Pick iteration counts from a few timed calls (JIT-cold first calls are
 * over-estimates, so the minimum of several is used). Always returns at least
 * `minIterations` so percentiles are not absurdly sparse for fast ops.
 */
export function calibrate(
  fn: () => void,
  targetMs: number,
  maxIterations = 5000,
  minIterations = 30,
): number {
  let bestMs = Infinity;
  for (let i = 0; i < 3; i++) {
    const start = process.hrtime.bigint();
    fn();
    const elapsedMs = Number(process.hrtime.bigint() - start) / NS_PER_MS;
    if (elapsedMs < bestMs) bestMs = elapsedMs;
  }
  const estimate = Math.ceil(targetMs / Math.max(bestMs, 0.000_001));
  return Math.max(minIterations, Math.min(maxIterations, estimate));
}
