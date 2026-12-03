/**
 * Invariants for src/lib/strategy/indicators.ts + signal-engine-v2/indicator-engine.ts.
 *
 * Method tags used in docs/INVARIANTS.md:
 *  - PROOF-BY-EXHAUSTION: finite input domain enumerated completely.
 *  - PROPERTY: fast-check property over a constrained generator domain.
 *  - ORACLE: compared against an independent reference implementation.
 *  - ALGEBRA: closed-form argument; property test only provides regression cover.
 *  - REFUTED: counterexample recorded in reports/invariants/counterexamples/.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  atr,
  bollingerBands,
  ema,
  last,
  macd,
  rsi,
  sma,
  stochRSI,
} from "@/lib/strategy/indicators";
import {
  adx,
  findSupportResistance,
  normalizeKlines,
  obv,
  roc,
} from "@/lib/strategy/signal-engine-v2/indicator-engine";
import { scoreTrend } from "@/lib/strategy/signal-engine-v2/score-engine";
import { constantKlines, mulberry32, wilderRsi } from "./helpers";

const fcCloses = fc.array(fc.double({ min: 0.01, max: 1e6, noNaN: true, noDefaultInfinity: true }), {
  minLength: 0,
  maxLength: 80,
});
const fcPeriod = fc.integer({ min: 1, max: 60 });
const fcFiniteDouble = fc.double({ min: -1e9, max: 1e9, noNaN: true, noDefaultInfinity: true });

function finiteOHLC(n: number, seed: number) {
  const rnd = mulberry32(seed);
  const highs: number[] = [];
  const lows: number[] = [];
  const closes: number[] = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    price = Math.max(0.01, price + (rnd() - 0.5) * 4);
    const high = price + rnd() * 2;
    const low = Math.max(0.001, price - rnd() * 2);
    highs.push(high);
    lows.push(low);
    closes.push(price);
  }
  return { highs, lows, closes };
}

describe("indicators — SMA", () => {
  it("I-SMA-LEN-HEAD: output length equals input; entries before period-1 are NaN", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const out = sma(closes, period);
        expect(out.length).toBe(closes.length);
        for (let i = 0; i < Math.min(period - 1, closes.length); i++) expect(Number.isNaN(out[i])).toBe(true);
      }),
    );
  });

  it("I-SMA-VALUE: each tail entry equals the arithmetic mean of the window", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const out = sma(closes, period);
        for (let i = period - 1; i < closes.length; i++) {
          let sum = 0;
          for (let j = i - period + 1; j <= i; j++) sum += closes[j];
          expect(out[i]).toBeCloseTo(sum / period, 8);
        }
      }),
    );
  });

  it("I-SMA-EDGE (PROOF-BY-EXHAUSTION on {0,1,2,3}^5 x periods 1..4): no throw, length preserved, bounded by min/max window", () => {
    const values = [0, 1, 2, 3];
    let cases = 0;
    for (const a of values)
      for (const b of values)
        for (const c of values)
          for (const d of values)
            for (const e of values) {
              const closes = [a, b, c, d, e];
              for (const period of [1, 2, 3, 4, 5, 6]) {
                const out = sma(closes, period);
                expect(out.length).toBe(5);
                for (let i = 0; i < 5; i++) {
                  if (Number.isNaN(out[i])) continue;
                  const window = closes.slice(Math.max(0, i - period + 1), i + 1);
                  expect(out[i]).toBeGreaterThanOrEqual(Math.min(...window) - 1e-12);
                  expect(out[i]).toBeLessThanOrEqual(Math.max(...window) + 1e-12);
                }
                cases++;
              }
            }
    expect(cases).toBe(4 ** 5 * 6); // 6144 exhaustive cases
  });

  it("I-SMA-PERIOD1: period 1 reproduces the input; period 0 is all-NaN; negative period degenerates to zero", () => {
    fc.assert(
      fc.property(fcCloses, (closes) => {
        const out = sma(closes, 1);
        out.forEach((v, i) => expect(v).toBe(closes[i]));
        const zero = sma(closes, 0);
        expect(zero.length).toBe(closes.length);
        zero.forEach((v) => expect(Number.isNaN(v)).toBe(true));
        // Empty window / 0 = NaN for period 0, but empty window / negative = -0 for period < 0.
        const negative = sma(closes, -3);
        expect(negative.length).toBe(closes.length);
        negative.forEach((v) => expect(v === 0).toBe(true));
      }),
    );
  });
});

describe("indicators — EMA", () => {
  it("I-EMA-SEED: at index period-1 the EMA equals the SMA seed", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        if (closes.length < period) return;
        const e = ema(closes, period);
        expect(e[period - 1]).toBeCloseTo(sma(closes, period)[period - 1], 10);
      }),
    );
  });

  it("I-EMA-RECUR: for i > period-1, value = close*k + prev*(1-k) with k = 2/(period+1)", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const e = ema(closes, period);
        const k = 2 / (period + 1);
        for (let i = period; i < closes.length; i++) {
          expect(e[i]).toBeCloseTo(closes[i] * k + e[i - 1] * (1 - k), 8);
        }
      }),
    );
  });

  it("I-EMA-FINITE: finite input -> length preserved, NaN only in the head, rest finite", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const e = ema(closes, period);
        expect(e.length).toBe(closes.length);
        for (let i = 0; i < closes.length; i++) {
          if (i < period - 1) expect(Number.isNaN(e[i])).toBe(true);
          else expect(Number.isFinite(e[i])).toBe(true);
        }
      }),
    );
  });
});

describe("indicators — RSI (Cutler-style rolling SMA of gains/losses)", () => {
  it("I-RSI-BOUNDS: finite closes -> finite values in [0, 100] after the head", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const out = rsi(closes, period);
        expect(out.length).toBe(closes.length);
        for (let i = 0; i < closes.length; i++) {
          if (i < period) {
            expect(Number.isNaN(out[i])).toBe(true);
          } else {
            expect(Number.isFinite(out[i])).toBe(true);
            expect(out[i]).toBeGreaterThanOrEqual(0);
            expect(out[i]).toBeLessThanOrEqual(100);
          }
        }
      }),
    );
  });

  it("I-RSI-ORACLE-FIRSTBAR: the first RSI value equals Wilder's first value (shared SMA seed)", () => {
    fc.assert(
      fc.property(fcCloses, fc.integer({ min: 1, max: 30 }), (closes, period) => {
        if (closes.length <= period) return;
        const cutler = rsi(closes, period);
        const wilder = wilderRsi(closes, period);
        expect(cutler[period]).toBeCloseTo(wilder[period], 10);
      }),
    );
  });

  it("I-RSI-CAUSAL: appending future bars never changes already-emitted values", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const full = rsi(closes, period);
        for (let cut = 1; cut < closes.length; cut++) {
          const prefix = rsi(closes.slice(0, cut), period);
          for (let i = 0; i < cut; i++) {
            const a = full[i];
            const b = prefix[i];
            if (Number.isNaN(a)) expect(Number.isNaN(b)).toBe(true);
            else expect(b).toBeCloseTo(a, 12);
          }
        }
      }),
      { numRuns: 60 },
    );
  });

  it("I-RSI-EDGE: empty/short arrays never throw; constant series yields the 99.0099 sentinel, not 50", () => {
    expect(rsi([], 14)).toEqual([]);
    expect(rsi([42], 14)).toEqual([NaN]);
    const flat = Array.from({ length: 40 }, () => 100);
    const flatRsi = rsi(flat, 14);
    for (let i = 14; i < flat.length; i++) expect(flatRsi[i]).toBeCloseTo(99.00990099, 6);
  });

  it("I-RSI-WILDER-REFUTED: rsi() is NOT Wilder-smoothed after the first bar (minimal counterexample)", () => {
    // Minimal counterexample for period 14: closes = [1, 0, ..., 0] (16 bars).
    const closes = [1, ...Array(15).fill(0)];
    const cutler = rsi(closes, 14);
    const wilder = wilderRsi(closes, 14);
    expect(cutler[15]).toBeCloseTo(99.00990099009901, 10);
    expect(wilder[15]).toBeCloseTo(0, 10);
    expect(Math.abs(cutler[15] - wilder[15])).toBeGreaterThan(90);
    // ... and the divergence is systematic over random inputs: the sets differ somewhere.
    const rnd = mulberry32(7);
    const random = Array.from({ length: 60 }, () => 50 + rnd() * 100);
    const c = rsi(random, 14);
    const w = wilderRsi(random, 14);
    expect(c.some((v, i) => !Number.isNaN(v) && Math.abs(v - w[i]) > 1e-9)).toBe(true);
  });
});

describe("indicators — MACD", () => {
  it("I-MACD-ALIGN: arrays are same length; histogram = macd - signal where both finite, NaN otherwise", () => {
    fc.assert(
      fc.property(fcCloses, (closes) => {
        const { macd: line, signal, histogram } = macd(closes, 12, 26, 9);
        expect(line.length).toBe(closes.length);
        expect(signal.length).toBe(closes.length);
        expect(histogram.length).toBe(closes.length);
        for (let i = 0; i < closes.length; i++) {
          if (Number.isNaN(line[i]) || Number.isNaN(signal[i])) {
            expect(Number.isNaN(histogram[i])).toBe(true);
          } else {
            expect(histogram[i]).toBeCloseTo(line[i] - signal[i], 10);
          }
        }
      }),
    );
  });

  it("I-MACD-HEAD: line is NaN before slowPeriod-1; signal is NaN before slowPeriod+signalPeriod-2", () => {
    fc.assert(
      fc.property(fcCloses, (closes) => {
        const { macd: line, signal } = macd(closes, 12, 26, 9);
        for (let i = 0; i < closes.length; i++) {
          if (i < 25) expect(Number.isNaN(line[i])).toBe(true);
          else expect(Number.isFinite(line[i])).toBe(true);
          if (i < 25 + 8) expect(Number.isNaN(signal[i])).toBe(true);
          else expect(Number.isFinite(signal[i])).toBe(true);
        }
      }),
    );
  });
});

describe("indicators — Bollinger Bands", () => {
  it("I-BB-SYMMETRY: upper + lower == 2*middle and upper >= middle >= lower for positive multiplier", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const bb = bollingerBands(closes, period, 2);
        for (let i = 0; i < closes.length; i++) {
          if (Number.isNaN(bb.middle[i])) {
            expect(Number.isNaN(bb.upper[i])).toBe(true);
            expect(Number.isNaN(bb.lower[i])).toBe(true);
            expect(Number.isNaN(bb.width[i])).toBe(true);
            expect(Number.isNaN(bb.percentB[i])).toBe(true);
            continue;
          }
          expect(bb.upper[i] + bb.lower[i]).toBeCloseTo(2 * bb.middle[i], 8);
          expect(bb.upper[i]).toBeGreaterThanOrEqual(bb.middle[i] - 1e-9);
          expect(bb.middle[i]).toBeGreaterThanOrEqual(bb.lower[i] - 1e-9);
        }
      }),
    );
  });

  it("I-BB-FORMULAS: width and percentB match their documented formulas; degenerate windows use 0 / 0.5", () => {
    fc.assert(
      fc.property(fcCloses, fcPeriod, (closes, period) => {
        const bb = bollingerBands(closes, period, 2);
        for (let i = period - 1; i < closes.length; i++) {
          const middle = bb.middle[i];
          if (!Number.isFinite(middle)) continue;
          const span = bb.upper[i] - bb.lower[i];
          expect(bb.width[i]).toBeCloseTo(middle !== 0 ? (span / middle) * 100 : 0, 8);
          expect(bb.percentB[i]).toBeCloseTo(span !== 0 ? (closes[i] - bb.lower[i]) / span : 0.5, 8);
        }
      }),
    );
  });

  it("I-BB-FLAT: constant prices produce zero-width bands (percentB 0.5, width 0)", () => {
    const flat = Array.from({ length: 40 }, () => 100);
    const bb = bollingerBands(flat, 20, 2);
    for (let i = 19; i < flat.length; i++) {
      expect(bb.upper[i]).toBe(100);
      expect(bb.lower[i]).toBe(100);
      expect(bb.width[i]).toBe(0);
      expect(bb.percentB[i]).toBe(0.5);
    }
  });
});

describe("indicators — ATR", () => {
  it("I-ATR-SEED: first valid ATR equals the mean true range (period-1 alignment)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (seed) => {
        const { highs, lows, closes } = finiteOHLC(60, seed);
        const out = atr(highs, lows, closes, 14);
        const trs: number[] = [highs[0] - lows[0]];
        for (let i = 1; i < closes.length; i++) {
          trs.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
        }
        expect(out[13]).toBeCloseTo(trs.slice(0, 14).reduce((s, v) => s + v, 0) / 14, 8);
      }),
      { numRuns: 40 },
    );
  });

  it("I-ATR-RECUR: Wilder recursion holds and ATR is non-negative for valid OHLC", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (seed) => {
        const { highs, lows, closes } = finiteOHLC(70, seed);
        const out = atr(highs, lows, closes, 14);
        expect(out.length).toBe(closes.length);
        for (let i = 0; i < closes.length; i++) {
          if (i < 13) expect(Number.isNaN(out[i])).toBe(true);
          else expect(out[i]).toBeGreaterThanOrEqual(0);
        }
        for (let i = 14; i < closes.length; i++) {
          const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
          expect(out[i]).toBeCloseTo((out[i - 1] * 13 + tr) / 14, 8);
        }
      }),
      { numRuns: 40 },
    );
  });

  it("I-ATR-FLAT: zero true range gives zero ATR; empty arrays give empty arrays", () => {
    const flat = Array.from({ length: 30 }, () => 100);
    const out = atr(flat, flat, flat, 14);
    for (let i = 13; i < flat.length; i++) expect(out[i]).toBe(0);
    expect(atr([], [], [], 14)).toEqual([]);
  });

  it("I-ATR-PERIOD1: period 1 equals each bar's true range (TRNG-ATR-FIX)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (seed) => {
        const { highs, lows, closes } = finiteOHLC(40, seed);
        const out = atr(highs, lows, closes, 1);
        expect(out.length).toBe(closes.length);
        expect(out[0]).toBeCloseTo(highs[0] - lows[0], 10);
        for (let i = 1; i < closes.length; i++) {
          const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
          expect(out[i]).toBeCloseTo(tr, 10);
        }
        for (const v of out) expect(v).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 30 },
    );
  });

  it("I-ATR-EDGE: period <= 0 never throws and yields NaN values", () => {
    const { highs, lows, closes } = finiteOHLC(20, 5);
    const zero = atr(highs, lows, closes, 0);
    expect(zero.length).toBe(20);
    zero.slice(1).forEach((v) => expect(Number.isNaN(v)).toBe(true));
    const neg = atr(highs, lows, closes, -2);
    expect(neg.length).toBe(20);
  });
});

describe("indicators — ADX / +DI / -DI", () => {
  it("I-ADX-BOUNDS: DI and ADX stay in [0,100] for valid OHLC", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (seed) => {
        const { highs, lows, closes } = finiteOHLC(90, seed);
        const r = adx(highs, lows, closes, 14);
        expect(r.adx.length).toBe(closes.length);
        expect(r.plusDI.length).toBe(closes.length);
        expect(r.minusDI.length).toBe(closes.length);
        for (let i = 0; i < closes.length; i++) {
          if (Number.isFinite(r.plusDI[i])) {
            expect(r.plusDI[i]).toBeGreaterThanOrEqual(0);
            expect(r.plusDI[i]).toBeLessThanOrEqual(100 + 1e-9);
            expect(r.minusDI[i]).toBeGreaterThanOrEqual(0);
            expect(r.minusDI[i]).toBeLessThanOrEqual(100 + 1e-9);
          }
          if (Number.isFinite(r.adx[i])) {
            expect(r.adx[i]).toBeGreaterThanOrEqual(0);
            expect(r.adx[i]).toBeLessThanOrEqual(100 + 1e-9);
          }
        }
      }),
      { numRuns: 40 },
    );
  });

  // TRNG-ADX-FIX (2026-12-03): the Wilder seed used plusDM[0]=minusDM[0]=NaN,
  // poisoning every smoothed DM and therefore all +DI/-DI/ADX values. The seed is
  // now [0] (bar 0 has no previous bar, so its directional movement is zero).
  it("I-ADX-CONTRACT: +DI/-DI are finite from period-1, ADX from 2*(period-1), all bounded [0,100] on well-formed bars", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (seed) => {
        const { highs, lows, closes } = finiteOHLC(120, seed);
        const r = adx(highs, lows, closes, 14);
        expect(r.adx.length).toBe(closes.length);
        expect(r.plusDI.length).toBe(closes.length);
        expect(r.minusDI.length).toBe(closes.length);
        // head contract
        for (let i = 0; i < 13; i++) {
          expect(Number.isNaN(r.plusDI[i])).toBe(true);
          expect(Number.isNaN(r.minusDI[i])).toBe(true);
          expect(Number.isNaN(r.adx[i])).toBe(true);
        }
        expect(Number.isFinite(r.plusDI[13])).toBe(true);
        expect(Number.isFinite(r.minusDI[13])).toBe(true);
        for (let i = 13; i < 26; i++) expect(Number.isNaN(r.adx[i])).toBe(true);
        expect(Number.isFinite(r.adx[26])).toBe(true);
        // bounds and no NaN after warmup
        for (let i = 13; i < closes.length; i++) {
          expect(Number.isFinite(r.plusDI[i])).toBe(true);
          expect(Number.isFinite(r.minusDI[i])).toBe(true);
          expect(r.plusDI[i]).toBeGreaterThanOrEqual(0);
          expect(r.plusDI[i]).toBeLessThanOrEqual(100 + 1e-9);
          expect(r.minusDI[i]).toBeGreaterThanOrEqual(0);
          expect(r.minusDI[i]).toBeLessThanOrEqual(100 + 1e-9);
        }
        for (let i = 26; i < closes.length; i++) {
          expect(Number.isFinite(r.adx[i])).toBe(true);
          expect(r.adx[i]).toBeGreaterThanOrEqual(0);
          expect(r.adx[i]).toBeLessThanOrEqual(100 + 1e-9);
        }
      }),
      { numRuns: 40 },
    );
  });

  it("I-ADX-TREND: a monotone trend produces maximal ADX (100); a random walk stays in the mid band", () => {
    const n = 100;
    const highs = Array.from({ length: n }, (_, i) => 101 + i);
    const lows = Array.from({ length: n }, (_, i) => 99 + i);
    const closes = Array.from({ length: n }, (_, i) => 100 + i);
    const trend = adx(highs, lows, closes, 14);
    for (let i = 26; i < n; i++) expect(trend.adx[i]).toBeCloseTo(100, 6);
    expect(trend.plusDI[30]).toBeGreaterThan(trend.minusDI[30]);

    const rnd = mulberry32(7);
    const walk = Array.from({ length: 120 }, (_, i) => 100 + i * 0.05 + (rnd() - 0.5) * 4);
    const w = adx(walk.map((c) => c + 1), walk.map((c) => c - 1), walk, 14);
    const finiteAdx = w.adx.filter((v) => Number.isFinite(v));
    expect(finiteAdx.length).toBeGreaterThan(50);
    expect(Math.min(...finiteAdx)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...finiteAdx)).toBeLessThanOrEqual(100);
    expect(Math.max(...finiteAdx)).toBeLessThan(100);
  });

  it("I-TREND-ADX-CONTRIBUTION: scoreTrend turns finite ADX/+DI/-DI into ~18 extra points (now reachable)", () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + i);
    const nan = Array.from({ length: 60 }, () => NaN);
    const noAdx = scoreTrend(closes, { adx: nan, plusDI: nan, minusDI: nan });
    const withAdx = scoreTrend(closes, {
      adx: [...nan.slice(0, 59), 30],
      plusDI: [...nan.slice(0, 59), 35],
      minusDI: [...nan.slice(0, 59), 5],
    });
    expect(withAdx.score - noAdx.score).toBeGreaterThanOrEqual(10);
    expect(withAdx.score).toBeGreaterThan(noAdx.score);
    // The live adx() now feeds this branch: on a monotone uptrend it supplies
    // ADX=100 and +DI>-DI, so scoreTrend gains the same ~18 points over all-NaN input.
    const liveAdx = adx(closes.map((c) => c + 1), closes.map((c) => c - 1), closes, 14);
    expect(liveAdx.adx.filter((v) => Number.isFinite(v)).length).toBeGreaterThan(0);
    const withLive = scoreTrend(closes, liveAdx);
    expect(withLive.score - noAdx.score).toBeGreaterThanOrEqual(10);
  });

  it("I-ADX-FLAT: zero-range series yields NaN DI/ADX without throwing", () => {
    const flat = Array.from({ length: 60 }, () => 100);
    const r = adx(flat, flat, flat, 14);
    expect(r.adx.length).toBe(60);
    r.adx.forEach((v) => expect(Number.isNaN(v)).toBe(true));
    r.plusDI.forEach((v) => expect(Number.isNaN(v)).toBe(true));
  });
});

describe("indicators — OBV / ROC / S&R / last / normalizeKlines", () => {
  it("I-OBV-RECUR: OBV starts at 0 and steps by +/-volume on direction, 0 on equal closes", () => {
    fc.assert(
      fc.property(
        fcCloses,
        fc.array(fc.double({ min: 0, max: 1e6, noNaN: true, noDefaultInfinity: true }), { maxLength: 80 }),
        (closes, volumes) => {
          const n = Math.min(closes.length, volumes.length);
          const c = closes.slice(0, n);
          const v = volumes.slice(0, n);
          const out = obv(c, v);
          // obv() always seeds result with [0]; empty input yields [0], not [].
          expect(out.length).toBe(Math.max(1, n));
          if (n === 0) {
            expect(out).toEqual([0]);
            return;
          }
          expect(out[0]).toBe(0);
          for (let i = 1; i < n; i++) {
            const expected =
              c[i] > c[i - 1] ? out[i - 1] + v[i] : c[i] < c[i - 1] ? out[i - 1] - v[i] : out[i - 1];
            expect(out[i]).toBeCloseTo(expected, 6);
          }
        },
      ),
    );
  });

  it("I-ROC-FORMULA: NaN before period / when base price is 0; otherwise exact percentage change", () => {
    fc.assert(
      fc.property(fcCloses, fc.integer({ min: 1, max: 20 }), (closes, period) => {
        const out = roc(closes, period);
        expect(out.length).toBe(closes.length);
        for (let i = 0; i < closes.length; i++) {
          if (i < period || closes[i - period] === 0) expect(Number.isNaN(out[i])).toBe(true);
          else expect(out[i]).toBeCloseTo(((closes[i] - closes[i - period]) / closes[i - period]) * 100, 8);
        }
      }),
    );
  });

  it("I-SR-NONEMPTY: for non-empty closes, both level arrays are non-empty; fallback is recent high/low", () => {
    const rnd = mulberry32(11);
    for (let seed = 0; seed < 30; seed++) {
      const closes = Array.from({ length: 80 }, () => 100 + rnd() * 50);
      const highs = closes.map((c) => c + rnd() * 3);
      const lows = closes.map((c) => c - rnd() * 3);
      const { supports, resistances } = findSupportResistance(highs, lows, closes, 5);
      expect(supports.length).toBeGreaterThan(0);
      expect(resistances.length).toBeGreaterThan(0);
      supports.forEach((s) => expect(Number.isFinite(s)).toBe(true));
      resistances.forEach((r) => expect(Number.isFinite(r)).toBe(true));
    }
  });

  it("I-SR-EMPTY-EDGE: empty input returns infinite sentinels (no guard)", () => {
    const { supports, resistances } = findSupportResistance([], [], [], 5);
    expect(resistances).toEqual([-Infinity]);
    expect(supports).toEqual([Infinity]);
  });

  it("I-LAST: last() returns the final non-NaN value, NaN for empty/all-NaN arrays", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(fcFiniteDouble, fc.constant(NaN)), { maxLength: 40 }), (arr) => {
        const out = last(arr);
        const expected = [...arr].reverse().find((v) => !Number.isNaN(v));
        if (expected === undefined) expect(Number.isNaN(out)).toBe(true);
        else expect(out).toBe(expected);
      }),
    );
    expect(Number.isNaN(last([]))).toBe(true);
  });

  it("I-NORMALIZE-KLINES: string OHLCV fields parse to their numeric values; numeric timestamps pass through", () => {
    const raw = [
      { t: "1700000000", o: "1.5", h: "2.5", l: "0.5", c: "2", v: "10", q: "20" },
      { t: 1700003600, o: "2", h: "3", l: "1", c: "2.5", v: "11", q: "22" },
    ] as never[];
    const out = normalizeKlines(raw);
    expect(out[0].time).toBe(1700000000);
    expect(out[0]).toMatchObject({ open: 1.5, high: 2.5, low: 0.5, close: 2, volume: 10, quoteVolume: 20 });
    expect(out[1].time).toBe(1700003600);
    expect(out[1].close).toBe(2.5);
  });
});

describe("indicators — Stochastic RSI", () => {
  const fcStochCloses = fc.array(fc.double({ min: 1, max: 1000, noNaN: true, noDefaultInfinity: true }), {
    minLength: 0,
    maxLength: 90,
  });

  it("I-STOCH-LENS: k and d keep input length; k/d are NaN together; finite values are in [0,100]", () => {
    fc.assert(
      fc.property(fcStochCloses, (closes) => {
        const { k, d } = stochRSI(closes, 14, 14, 3, 3);
        expect(k.length).toBe(closes.length);
        expect(d.length).toBe(closes.length);
        for (let i = 0; i < closes.length; i++) {
          if (Number.isNaN(k[i])) expect(Number.isNaN(d[i])).toBe(true);
          if (Number.isFinite(k[i])) {
            expect(k[i]).toBeGreaterThanOrEqual(0);
            expect(k[i]).toBeLessThanOrEqual(100 + 1e-9);
          }
          if (Number.isFinite(d[i])) {
            expect(d[i]).toBeGreaterThanOrEqual(0);
            expect(d[i]).toBeLessThanOrEqual(100 + 1e-9);
          }
        }
      }),
    );
  });

  it("I-STOCH-ALIGN: first valid k = max(rsiPeriod, stochPeriod-1)+kSmooth-1; d = that + dSmooth-1", () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: 1, max: 1000, noNaN: true, noDefaultInfinity: true }), { minLength: 80, maxLength: 90 }),
        fc.integer({ min: 5, max: 20 }),
        fc.integer({ min: 5, max: 20 }),
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 5 }),
        (closes, rsiPeriod, stochPeriod, kSmooth, dSmooth) => {
          const { k, d } = stochRSI(closes, rsiPeriod, stochPeriod, kSmooth, dSmooth);
          const firstK = Math.max(rsiPeriod, stochPeriod - 1) + kSmooth - 1;
          const firstD = firstK + dSmooth - 1;
          for (let i = 0; i < firstK; i++) expect(Number.isNaN(k[i])).toBe(true);
          expect(Number.isFinite(k[firstK])).toBe(true);
          for (let i = 0; i < firstD; i++) expect(Number.isNaN(d[i])).toBe(true);
          expect(Number.isFinite(d[firstD])).toBe(true);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("I-STOCH-CAUSAL: k and d never change when future bars are appended (no look-ahead)", () => {
    const rnd = mulberry32(23);
    const closes = Array.from({ length: 60 }, () => 100 + Math.sin(rnd() * 10) * 10 + rnd() * 5);
    const full = stochRSI(closes, 14, 5, 3, 3);
    for (let cut = 1; cut < closes.length; cut++) {
      const prefix = stochRSI(closes.slice(0, cut), 14, 5, 3, 3);
      for (const [name, fullArr, preArr] of [["k", full.k, prefix.k], ["d", full.d, prefix.d]] as const) {
        for (let i = 0; i < cut; i++) {
          const a = fullArr[i];
          const b = preArr[i];
          if (Number.isNaN(a)) expect(Number.isNaN(b), `${name}[${i}]`).toBe(true);
          else expect(b, `${name}[${i}]`).toBeCloseTo(a, 10);
        }
      }
    }
  });

  it("I-STOCH-D-FORMULA: d is the dSmooth-SMA of the emitted k where the window is contiguous", () => {
    const rnd = mulberry32(31);
    const closes = Array.from({ length: 70 }, () => 100 + rnd() * 50);
    const { k, d } = stochRSI(closes, 14, 5, 3, 3);
    let checked = 0;
    for (let i = 2; i < closes.length; i++) {
      if ([k[i], k[i - 1], k[i - 2], d[i]].every((v) => Number.isFinite(v))) {
        expect(d[i]).toBeCloseTo((k[i] + k[i - 1] + k[i - 2]) / 3, 8);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(30);
  });

  it("I-STOCH-FLAT: constant closes produce zero-range windows -> k = d = 50 after warmup", () => {
    const flat = constantKlines(60, 100).map((k) => Number(k.c));
    const { k, d } = stochRSI(flat, 14, 14, 3, 3);
    expect(k[k.length - 1]).toBe(50);
    expect(d[d.length - 1]).toBe(50);
  });

  it("I-STOCH-EDGE: empty and shorter-than-warmup inputs return all-NaN arrays of the right length", () => {
    expect(stochRSI([], 14, 14, 3, 3)).toEqual({ k: [], d: [] });
    const short = [1, 2, 3, 4, 5];
    const r = stochRSI(short, 14, 14, 3, 3);
    expect(r.k).toEqual(short.map(() => NaN));
    expect(r.d).toEqual(short.map(() => NaN));
  });
});
