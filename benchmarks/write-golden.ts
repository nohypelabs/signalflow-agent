#!/usr/bin/env tsx
/**
 * Capture golden-master reference outputs for the CPU parity harness.
 *
 * Run this ONLY when an intentional, reviewed behaviour change is made:
 *   pnpm exec tsx benchmarks/write-golden.ts
 *
 * It writes `tests/perf/golden/<group>.json` using the shared case definitions
 * in `benchmarks/golden-cases.ts`. `tests/perf/engine-parity.test.ts` then
 * requires byte-identical canonical output (tolerance 0). Any accidental
 * numeric drift fails the fast gate.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalize, goldenGroups } from "./golden-cases";

const GOLDEN_DIR = resolve(process.cwd(), "tests/perf/golden");
mkdirSync(GOLDEN_DIR, { recursive: true });

const groups = goldenGroups();

for (const [group, cases] of Object.entries(groups)) {
  const filePath = resolve(GOLDEN_DIR, `${group}.json`);
  // Minified per-case JSON: keeps committed golden data compact while the
  // parity test still compares the same canonical strings.
  const header =
    `{"$note":${JSON.stringify(
      "Golden-master reference for tests/perf/engine-parity.test.ts. Regenerate only for intentional behaviour changes: pnpm exec tsx benchmarks/write-golden.ts",
    )},"$tolerance":0,"cases":{`;
  const body = Object.keys(cases)
    .sort()
    .map((name) => `${JSON.stringify(name)}:${JSON.stringify(canonicalize(cases[name]))}`)
    .join(",");
  const payloadText = `${header}${body}}}`;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${payloadText}\n`);

  const caseNames = Object.keys(cases);
  const bytes = Buffer.byteLength(payloadText);
  const zeroToleranceNaN = payloadText.includes("$NaN") ? " (includes NaN sentinels)" : "";
  console.log(
    `wrote ${filePath.replace(`${process.cwd()}/`, "")}: ${caseNames.length} cases, ${(bytes / 1024).toFixed(1)} KiB${zeroToleranceNaN}`,
  );
}

console.log("\nGolden snapshots written. Verify with: pnpm exec vitest run tests/perf");
