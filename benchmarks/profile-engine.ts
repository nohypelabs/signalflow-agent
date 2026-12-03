#!/usr/bin/env tsx
/**
 * CPU profiling driver for generateSignalV2.
 *
 * Analyze the emitted .cpuprofile (Chrome DevTools format) with:
 *   node --cpu-prof --cpu-prof-dir=/tmp/sf-profile --import tsx benchmarks/profile-engine.ts
 *
 * Kept separate from benchmarks/run.ts so the benchmark output stays clean and
 * the profiler's own overhead never contaminates timing measurements.
 */
import { generateSignalV2 } from "@/lib/strategy/signal-engine-v2";
import { makeKlines, hashString, makeOrderbook, makePerpsTicker, makeTrades } from "./fixtures";

const klines = makeKlines({ bars: 250, regime: "mixed", seed: hashString("BTC:mixed:250") });
const withMicro = {
  pair: "BTC/USDC",
  klines,
  orderbook: makeOrderbook(hashString("BTC:book"), 20),
  recentTrades: makeTrades(hashString("BTC:trades"), 100),
  perpsTicker: makePerpsTicker(),
  hlFundingRate: 0.00012,
};
const bare = { pair: "BTC/USDC", klines };

// Warm-up (JIT tiers settle before the profiled loop starts).
for (let i = 0; i < 500; i++) {
  generateSignalV2(bare);
  if (i % 5 === 0) generateSignalV2(withMicro);
}

const iterations = Number(process.argv[2] ?? 4000);
const start = performance.now();
for (let i = 0; i < iterations; i++) {
  generateSignalV2(bare);
  if (i % 5 === 0) generateSignalV2(withMicro);
}
const elapsed = performance.now() - start;
const totalCalls = iterations + Math.ceil(iterations / 5);
console.log(
  `profiled loop: ${totalCalls} generateSignalV2 calls in ${elapsed.toFixed(1)} ms ` +
    `(${(elapsed / totalCalls).toFixed(3)} ms/call)`,
);
