/**
 * Permanent golden-master parity test for the signal-generation CPU hot path.
 *
 * Method: `benchmarks/golden-cases.ts` defines deterministic fixtures and case
 * builders. `benchmarks/write-golden.ts` captured the reference outputs before
 * any performance work (2026-12-03, commit e0853f6) into `tests/perf/golden/`.
 * This test recomputes every case and requires BYTE-IDENTICAL canonical JSON
 * (deep equality, tolerance 0 — every numeric field exact, including NaN/-0/
 * Infinity sentinels and full float precision).
 *
 * Why tolerance 0 rather than toBeCloseTo: the perf work is explicitly
 * behaviour-preserving. A single last-bit change in an EMA/RSI/ATR value can
 * drift TP/SL numbers and reasoning strings, so "close enough" would let
 * semantic drift through. If an intentional behaviour change is made, regenerate
 * the golden files with `pnpm exec tsx benchmarks/write-golden.ts` in the same
 * commit and explain it in the PR/report.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson, canonicalize, goldenGroups, type Canonical } from "../../benchmarks/golden-cases";
import { mulberry32 } from "../../benchmarks/fixtures";
import {
  bollingerBands,
  bollingerBandsTail,
  ema,
  emaTail,
  last,
  rsi,
  sma,
  smaTail,
  stochRSI,
  stochRSILastValues,
} from "@/lib/strategy/indicators";

const GOLDEN_DIR = resolve(process.cwd(), "tests/perf/golden");

interface GoldenFile {
  $note?: string;
  $tolerance?: number;
  cases: Record<string, unknown>;
}

function loadGolden(group: string): GoldenFile {
  const path = resolve(GOLDEN_DIR, `${group}.json`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as GoldenFile;
  expect(parsed.$tolerance, `golden file ${group}.json must declare $tolerance: 0`).toBe(0);
  return parsed;
}

/** Return the first difference between two canonical values as a JSON path. */
function firstDifference(expected: Canonical, actual: Canonical, path = "$"): string | null {
  if (expected === actual) return null;
  if (typeof expected === "number" && typeof actual === "number") {
    return `${path}: expected ${expected} (${Object.is(expected, -0) ? "-0" : "number"}), got ${actual}`;
  }
  if (typeof expected !== typeof actual) {
    return `${path}: type ${typeof expected} vs ${typeof actual}`;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      return `${path}: array length ${expected.length} vs ${actual.length}`;
    }
    for (let i = 0; i < expected.length; i++) {
      const diff = firstDifference(expected[i], actual[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (expected !== null && actual !== null && typeof expected === "object" && typeof actual === "object") {
    const expectedKeys = Object.keys(expected as Record<string, Canonical>);
    const actualKeys = Object.keys(actual as Record<string, Canonical>);
    if (expectedKeys.join("\u0000") !== actualKeys.join("\u0000")) {
      const missing = expectedKeys.filter((key) => !actualKeys.includes(key));
      const extra = actualKeys.filter((key) => !expectedKeys.includes(key));
      return `${path}: object keys differ (missing: [${missing.join(", ")}], extra: [${extra.join(", ")}])`;
    }
    for (const key of expectedKeys) {
      const diff = firstDifference(
        (expected as Record<string, Canonical>)[key],
        (actual as Record<string, Canonical>)[key],
        `${path}.${key}`,
      );
      if (diff) return diff;
    }
    return null;
  }
  return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

/** Compare all cases in a group; collect every mismatch for one actionable failure. */
function assertGroupParity(group: string): void {
  const golden = loadGolden(group);
  const current = goldenGroups()[group];
  const failures: string[] = [];

  const goldenNames = Object.keys(golden.cases).sort();
  const currentNames = Object.keys(current).sort();
  for (const name of goldenNames) {
    if (!Object.hasOwn(current, name)) {
      failures.push(`${group}/${name}: case missing from current implementation`);
    }
  }
  for (const name of currentNames) {
    if (!Object.hasOwn(golden.cases, name)) {
      failures.push(`${group}/${name}: new case not present in golden snapshot (regenerate golden if intentional)`);
    }
  }

  for (const name of goldenNames) {
    if (!Object.hasOwn(current, name)) continue;
    const expected = canonicalize(golden.cases[name]);
    const actual = canonicalize(current[name]);
    const expectedJson = canonicalJson(expected);
    const actualJson = canonicalJson(actual);
    if (expectedJson !== actualJson) {
      const diff = firstDifference(expected, actual) ?? "canonical JSON differs";
      failures.push(`${group}/${name}: ${diff}`);
    }
  }

  expect(failures, `numerical drift detected in ${group} golden cases:\n${failures.join("\n")}`).toEqual([]);
}

describe("engine golden-master parity (tolerance 0)", () => {
  it("indicator outputs are bit-identical to the captured reference", () => {
    assertGroupParity("indicators");
  });

  it("generateSignalV2 outputs are bit-identical to the captured reference", () => {
    assertGroupParity("engine");
  });

  it("generateSignalsV2 batch outputs are bit-identical to the captured reference", () => {
    assertGroupParity("batch");
  });

  it("runBacktest summary/signals/equity curve are bit-identical to the captured reference", () => {
    assertGroupParity("backtest");
  });

  it("microstructure engines + score components are bit-identical to the captured reference", () => {
    assertGroupParity("micro");
  });
});

describe("parity harness self-checks", () => {
  it("canonicalization distinguishes special numeric values and keeps full precision", () => {
    expect(canonicalJson([NaN, Infinity, -Infinity, -0])).toBe(
      canonicalJson([NaN, Infinity, -Infinity, -0]),
    );
    expect(canonicalJson(NaN)).not.toBe(canonicalJson(null));
    expect(canonicalJson(Infinity)).not.toBe(canonicalJson(-Infinity));
    expect(canonicalJson(-0)).not.toBe(canonicalJson(0));
    expect(canonicalJson(0.1 + 0.2)).toBe(canonicalJson(0.30000000000000004));
    expect(canonicalJson(0.1 + 0.2)).not.toBe(canonicalJson(0.3));
  });

  it("object key order does not affect parity", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  it("signal ids are deterministic apart from the Date.now() suffix", () => {
    const { engine } = goldenGroups();
    const ids = Object.entries(engine)
      .map(([, value]) => (value as { id?: string } | null)?.id)
      .filter((id): id is string => typeof id === "string");
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      // shape: v2-<base>-<timestamp>-<seq>, with both runtime numbers normalized
      expect(id).toMatch(/^v2-[a-z0-9]+-<timestamp>-<seq>$/);
    }
  });
});

/**
 * The perf refactor added tail-only primitives (`emaTail`, `smaTail`,
 * `bollingerBandsTail`, `stochRSILastValues`) that avoid materialising full
 * indicator arrays. These checks require exact equality (Object.is, so -0 and
 * NaN identity matter too) between every tail value and the corresponding
 * element of the original full implementation, across lengths, regimes,
 * period combinations and degenerate series. They are deterministic and run in
 * well under a second.
 */
describe("tail-only indicator primitives match the full implementations exactly", () => {
  function seriesOf(length: number, seed: number): number[] {
    const rand = mulberry32(seed);
    const out: number[] = [];
    let price = 100;
    for (let i = 0; i < length; i++) {
      price = price * (1 + (rand() * 2 - 1) * 0.02);
      out.push(Number(price.toFixed(2)));
    }
    return out;
  }

  const series: Array<[string, number[]]> = [
    ["empty", []],
    ["one", [100]],
    ["two", [100, 101]],
    ["five", seriesOf(5, 1)],
    ["fourteen", seriesOf(14, 2)],
    ["fifteen", seriesOf(15, 3)],
    ["twentyone", seriesOf(21, 4)],
    ["forty", seriesOf(40, 5)],
    ["sixty", seriesOf(60, 6)],
    ["twofifty", seriesOf(250, 7)],
    ["monotone", Array.from({ length: 40 }, (_, i) => 100 + i)],
    ["constant", Array.from({ length: 40 }, () => 100)],
    ["flatline", Array.from({ length: 100 }, () => 42.5)],
  ];

  it("emaTail equals the tail slice of ema()", () => {
    const failures: string[] = [];
    for (const [name, closes] of series) {
      for (const period of [1, 2, 5, 9, 20, 21, 50]) {
        const full = ema(closes, period);
        for (const count of [1, 2, 3]) {
          const tail = emaTail(closes, period, count);
          for (let j = 0; j < count; j++) {
            const index = full.length - count + j;
            const expected = index >= 0 ? full[index] : NaN;
            if (!Object.is(tail[j], expected) && !(Number.isNaN(tail[j]) && Number.isNaN(expected))) {
              failures.push(`emaTail(${name}, p=${period}, count=${count})[${j}] = ${tail[j]} vs ${expected}`);
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("smaTail equals the tail slice of sma()", () => {
    const failures: string[] = [];
    for (const [name, closes] of series) {
      for (const period of [1, 2, 5, 20, 50]) {
        const full = sma(closes, period);
        for (const count of [1, 2, 3]) {
          const tail = smaTail(closes, period, count);
          for (let j = 0; j < count; j++) {
            const index = full.length - count + j;
            const expected = index >= 0 ? full[index] : NaN;
            if (!Object.is(tail[j], expected) && !(Number.isNaN(tail[j]) && Number.isNaN(expected))) {
              failures.push(`smaTail(${name}, p=${period}, count=${count})[${j}] = ${tail[j]} vs ${expected}`);
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("bollingerBandsTail equals what consumers read from bollingerBands()", () => {
    const failures: string[] = [];
    for (const [name, closes] of series) {
      for (const period of [2, 5, 20, 50]) {
        const full = bollingerBands(closes, period, 2);
        const tail = bollingerBandsTail(closes, period, 2, 50);
        const validWidths = full.width.filter((value) => !Number.isNaN(value));
        const expectedAvg = validWidths.length > 0
          ? validWidths.slice(-50).reduce((sum, value) => sum + value, 0) / Math.min(50, validWidths.length)
          : 0;
        const checks: Array<[string, number, number]> = [
          ["width", tail.width, last(full.width)],
          ["percentB", tail.percentB, last(full.percentB)],
          ["widthAvg", tail.widthAvg, expectedAvg],
        ];
        for (const [facet, actual, expected] of checks) {
          if (!Object.is(actual, expected) && !(Number.isNaN(actual) && Number.isNaN(expected))) {
            failures.push(`bollingerBandsTail(${name}, p=${period}).${facet} = ${actual} vs ${expected}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("stochRSILastValues equals last/previous k and d from stochRSI()", () => {
    const failures: string[] = [];
    const paramSets: Array<[number, number, number, number]> = [
      [14, 14, 3, 3],
      [14, 14, 1, 1],
      [14, 14, 2, 3],
      [14, 14, 3, 1],
      [5, 5, 3, 3],
      [14, 7, 3, 3],
      [2, 3, 2, 2],
      [14, 14, 3, 5],
    ];
    for (const [name, closes] of series) {
      for (const [rsiPeriod, stochPeriod, kSmooth, dSmooth] of paramSets) {
        const full = stochRSI(closes, rsiPeriod, stochPeriod, kSmooth, dSmooth);
        const tail = stochRSILastValues(closes, rsiPeriod, stochPeriod, kSmooth, dSmooth);
        const n = full.k.length;
        const checks: Array<[string, number, number]> = [
          ["k", tail.k, last(full.k)],
          ["prevK", tail.prevK, n >= 2 ? full.k[n - 2] : NaN],
          ["d", tail.d, last(full.d)],
          ["prevD", tail.prevD, n >= 2 ? full.d[n - 2] : NaN],
        ];
        for (const [facet, actual, expected] of checks) {
          if (!Object.is(actual, expected) && !(Number.isNaN(actual) && Number.isNaN(expected))) {
            failures.push(
              `stochRSILastValues(${name}, rsi=${rsiPeriod}, stoch=${stochPeriod}, k=${kSmooth}, d=${dSmooth}).${facet} = ${actual} vs ${expected}`,
            );
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("tail primitives do not mutate their inputs", () => {
    const closes = seriesOf(60, 11);
    const snapshot = [...closes];
    emaTail(closes, 9, 2);
    smaTail(closes, 20, 1);
    bollingerBandsTail(closes, 20, 2, 50);
    stochRSILastValues(closes, 14, 14, 3, 3);
    rsi(closes, 14);
    expect(closes).toEqual(snapshot);
  });
});
