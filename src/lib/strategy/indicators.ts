// Pure technical analysis indicator functions.
// All inputs are arrays of close prices (number[]).

export function sma(closes: number[], period: number): number[] {
  const result: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) { result.push(NaN); continue; }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    result.push(sum / period);
  }
  return result;
}

export function ema(closes: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = NaN;
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) { result.push(NaN); continue; }
    if (i === period - 1) {
      let sum = 0;
      for (let j = 0; j < period; j++) sum += closes[j];
      prev = sum / period;
    } else {
      prev = closes[i] * k + prev * (1 - k);
    }
    result.push(prev);
  }
  return result;
}

/**
 * Last `count` EMA values (ascending, ending at `closes.length - 1`).
 *
 * Performs the exact same arithmetic sequence as `ema()` (same seed SMA, same
 * recurrence, same operation order) but keeps only a small ring buffer instead
 * of the full array. Consumers that only need the tail (signal engine) get
 * bit-identical numbers at lower allocation cost. Positions before the first
 * valid EMA are returned as NaN, matching `ema()`.
 */
export function emaTail(closes: number[], period: number, count: number): number[] {
  const out = new Array<number>(count).fill(NaN);
  if (count <= 0) return out;
  const n = closes.length;
  // ema() has no finite value when the window cannot be seeded.
  if (period <= 0 || n < period) return out;

  const k = 2 / (period + 1);
  const ring = new Array<number>(count).fill(NaN);

  let sum = 0;
  for (let j = 0; j < period; j++) sum += closes[j];
  let prev = sum / period;
  ring[(period - 1) % count] = prev;

  for (let i = period; i < n; i++) {
    prev = closes[i] * k + prev * (1 - k);
    ring[i % count] = prev;
  }

  for (let j = 0; j < count; j++) {
    const index = n - count + j;
    if (index < period - 1) continue; // stays NaN (includes negative indices)
    out[j] = ring[((index % count) + count) % count];
  }
  return out;
}

export function rsi(closes: number[], period = 14): number[] {
  const result: number[] = [];
  const gains: number[] = [];
  const losses: number[] = [];

  for (let i = 0; i < closes.length; i++) {
    if (i === 0) { result.push(NaN); continue; }
    const diff = closes[i] - closes[i - 1];
    gains.push(diff > 0 ? diff : 0);
    losses.push(diff < 0 ? -diff : 0);

    if (i < period) { result.push(NaN); continue; }

    if (i === period) {
      let avgGain = 0, avgLoss = 0;
      for (let j = 0; j < period; j++) { avgGain += gains[j]; avgLoss += losses[j]; }
      avgGain /= period; avgLoss /= period;
      const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
      result.push(100 - 100 / (1 + rs));
    } else {
      // Smoothed
      // Recalc from smoothed averages
      let avgGain = 0, avgLoss = 0;
      const startIdx = gains.length - period;
      for (let j = startIdx; j < gains.length; j++) { avgGain += gains[j]; avgLoss += losses[j]; }
      avgGain /= period; avgLoss /= period;
      const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
      result.push(100 - 100 / (1 + rs));
    }
  }
  return result;
}

export interface MACDResult {
  macd: number[];
  signal: number[];
  histogram: number[];
}

export function macd(
  closes: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9,
): MACDResult {
  const fastEma = ema(closes, fastPeriod);
  const slowEma = ema(closes, slowPeriod);

  const macdLine: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (isNaN(fastEma[i]) || isNaN(slowEma[i])) {
      macdLine.push(NaN);
    } else {
      macdLine.push(fastEma[i] - slowEma[i]);
    }
  }

  // Signal line = EMA of MACD line (only valid values)
  const validMacd = macdLine.filter((v) => !isNaN(v));
  const signalEma = ema(validMacd, signalPeriod);

  const signal: number[] = [];
  let vi = 0;
  for (let i = 0; i < closes.length; i++) {
    if (isNaN(macdLine[i])) { signal.push(NaN); continue; }
    signal.push(signalEma[vi] ?? NaN);
    vi++;
  }

  const histogram: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (isNaN(macdLine[i]) || isNaN(signal[i])) { histogram.push(NaN); continue; }
    histogram.push(macdLine[i] - signal[i]);
  }

  return { macd: macdLine, signal, histogram };
}

export interface BBResult {
  upper: number[];
  middle: number[];
  lower: number[];
  width: number[];  // (upper - lower) / middle * 100
  percentB: number[]; // (price - lower) / (upper - lower)
}

export function bollingerBands(closes: number[], period = 20, stdDevMultiplier = 2): BBResult {
  const middle = sma(closes, period);
  const upper: number[] = [];
  const lower: number[] = [];
  const width: number[] = [];
  const percentB: number[] = [];

  for (let i = 0; i < closes.length; i++) {
    if (isNaN(middle[i])) { upper.push(NaN); lower.push(NaN); width.push(NaN); percentB.push(NaN); continue; }

    let sumSqDiff = 0;
    for (let j = i - period + 1; j <= i; j++) {
      sumSqDiff += (closes[j] - middle[i]) ** 2;
    }
    const sd = Math.sqrt(sumSqDiff / period);
    const u = middle[i] + stdDevMultiplier * sd;
    const l = middle[i] - stdDevMultiplier * sd;

    upper.push(u);
    lower.push(l);
    width.push(middle[i] !== 0 ? ((u - l) / middle[i]) * 100 : 0);
    percentB.push(u !== l ? (closes[i] - l) / (u - l) : 0.5);
  }

  return { upper, middle, lower, width, percentB };
}

export function atr(highs: number[], lows: number[], closes: number[], period = 14): number[] {
  const result: number[] = [];
  const trValues: number[] = [];

  // ATR(1) is the true range itself. The generic seed branch below is
  // unreachable for period=1, which used to return all-NaN.
  if (period === 1) {
    return closes.map((_, i) => (i === 0
      ? highs[0] - lows[0]
      : Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1]),
      )));
  }

  for (let i = 0; i < closes.length; i++) {
    if (i === 0) { trValues.push(highs[i] - lows[i]); result.push(NaN); continue; }
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1]),
    );
    trValues.push(tr);

    if (i < period - 1) { result.push(NaN); continue; }
    if (i === period - 1) {
      let sum = 0;
      for (let j = 0; j < period; j++) sum += trValues[j];
      result.push(sum / period);
    } else {
      result.push((result[i - 1] * (period - 1) + tr) / period);
    }
  }
  return result;
}

// Helper: get last valid value from an indicator array
export function last(arr: number[]): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (!isNaN(arr[i])) return arr[i];
  }
  return NaN;
}

/**
 * Last `count` SMA values (ascending, ending at `closes.length - 1`).
 * Same arithmetic as `sma()` (window summed left-to-right, then divided by
 * `period`); only the requested tail is materialised.
 */
export function smaTail(closes: number[], period: number, count: number): number[] {
  const n = closes.length;
  const out = new Array<number>(count).fill(NaN);
  if (count <= 0 || period <= 0) return out;
  // out[j] corresponds to source index n - count + j (right-aligned, like
  // emaTail); indices before the start of the data stay NaN.
  for (let j = 0; j < count; j++) {
    const i = n - count + j;
    if (i < 0 || i < period - 1) continue;
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += closes[k];
    out[j] = sum / period;
  }
  return out;
}

export interface BBTailResult {
  /** Last valid band width ((upper-lower)/middle*100) — same as last(bb.width). */
  width: number;
  /** Last valid %B — same as last(bb.percentB). */
  percentB: number;
  /**
   * Mean of the last `avgWindow` valid widths — same value scoreVolatility
   * derives from `bollingerBands(...).width` (last 50 valid values, ascending).
   */
  widthAvg: number;
}

/**
 * Tail-only Bollinger Bands: returns exactly the values consumers read from
 * `bollingerBands()` (last width, last %B, mean of last 50 widths) without
 * materialising the five full-band arrays. Same per-bar arithmetic order.
 */
export function bollingerBandsTail(
  closes: number[],
  period = 20,
  stdDevMultiplier = 2,
  avgWindow = 50,
): BBTailResult {
  const n = closes.length;
  const validCount = n >= period && period > 0 ? n - period + 1 : 0;
  if (validCount === 0) {
    return { width: NaN, percentB: NaN, widthAvg: 0 };
  }

  const windowCount = Math.min(avgWindow, validCount);
  let avgSum = 0;
  let lastWidth = NaN;
  let lastPercentB = NaN;

  for (let i = n - windowCount; i < n; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const middle = sum / period;

    let sumSqDiff = 0;
    for (let j = i - period + 1; j <= i; j++) {
      sumSqDiff += (closes[j] - middle) ** 2;
    }
    const sd = Math.sqrt(sumSqDiff / period);
    const u = middle + stdDevMultiplier * sd;
    const l = middle - stdDevMultiplier * sd;
    const width = middle !== 0 ? ((u - l) / middle) * 100 : 0;
    const percentB = u !== l ? (closes[i] - l) / (u - l) : 0.5;

    avgSum += width;
    lastWidth = width;
    lastPercentB = percentB;
  }

  return { width: lastWidth, percentB: lastPercentB, widthAvg: avgSum / windowCount };
}

export interface StochRSIResult {
  k: number[];  // Fast %K (RSI smoothed)
  d: number[];  // Slow %D (SMA of %K)
}

export function stochRSI(
  closes: number[],
  rsiPeriod = 14,
  stochPeriod = 14,
  kSmooth = 3,
  dSmooth = 3,
  /** Optional precomputed `rsi(closes, rsiPeriod)` — must be identical to what
   *  this function would compute. Lets callers share one RSI pass. */
  precomputedRsi?: number[],
): StochRSIResult {
  const rsiVals = precomputedRsi ?? rsi(closes, rsiPeriod);
  const k: number[] = [];
  const d: number[] = [];

  // Calculate %K = (RSI - lowest RSI) / (highest RSI - lowest RSI) * 100
  for (let i = 0; i < rsiVals.length; i++) {
    if (isNaN(rsiVals[i]) || i < stochPeriod - 1) {
      k.push(NaN);
      continue;
    }

    let lowest = Infinity;
    let highest = -Infinity;
    for (let j = i - stochPeriod + 1; j <= i; j++) {
      if (!isNaN(rsiVals[j])) {
        lowest = Math.min(lowest, rsiVals[j]);
        highest = Math.max(highest, rsiVals[j]);
      }
    }

    const range = highest - lowest;
    k.push(range === 0 ? 50 : ((rsiVals[i] - lowest) / range) * 100);
  }

  // Smooth %K with SMA
  const kSmoothed = sma(k.filter(v => !isNaN(v)), kSmooth);
  const dSmoothed = sma(kSmoothed.filter(v => !isNaN(v)), dSmooth);

  // Map back to full array
  const kResult: number[] = [];
  const dResult: number[] = [];
  let ki = 0;
  let di = 0;

  for (let i = 0; i < rsiVals.length; i++) {
    if (isNaN(k[i])) {
      kResult.push(NaN);
      dResult.push(NaN);
    } else {
      kResult.push(kSmoothed[ki] ?? NaN);
      ki++;
      if (ki >= kSmooth) {
        dResult.push(dSmoothed[di] ?? NaN);
        di++;
      } else {
        dResult.push(NaN);
      }
    }
  }

  return { k: kResult, d: dResult };
}

export interface StochRSILastValues {
  /** last(stochRSI(...).k) */
  k: number;
  /** full k array at index length-2 (what the signal builder's cross check reads) */
  prevK: number;
  /** last(stochRSI(...).d) */
  d: number;
  /** full d array at index length-2 */
  prevD: number;
}

/**
 * Tail-only StochRSI: computes exactly `last(k)`, `k[k.length-2]`, `last(d)` and
 * `d[d.length-2]` from the same algorithm as `stochRSI()` — one shared RSI pass,
 * no full k/d arrays, no filter/SMA allocations.
 *
 * The mapping subtleties of the original implementation are preserved:
 * - k is computed for a contiguous suffix of valid RSI slots;
 * - `kSmoothed`/`dSmoothed` are SMA-smoothed over the *filtered* valid values;
 * - slots whose smoothing window would extend past the data are NaN, which is
 *   why `last()` can land before the final bar.
 *
 * `precomputedRsi` must equal `rsi(closes, rsiPeriod)`.
 */
export function stochRSILastValues(
  closes: number[],
  rsiPeriod = 14,
  stochPeriod = 14,
  kSmooth = 3,
  dSmooth = 3,
  precomputedRsi?: number[],
): StochRSILastValues {
  const rsiVals = precomputedRsi ?? rsi(closes, rsiPeriod);
  const n = rsiVals.length;
  const nanResult: StochRSILastValues = { k: NaN, prevK: NaN, d: NaN, prevD: NaN };
  if (n < 2 || kSmooth <= 0 || dSmooth <= 0 || stochPeriod <= 0) return nanResult;

  let firstRsi = -1;
  for (let i = 0; i < n; i++) {
    if (!isNaN(rsiVals[i])) { firstRsi = i; break; }
  }
  if (firstRsi === -1) return nanResult;

  const startK = Math.max(firstRsi, stochPeriod - 1);
  const K = n - startK; // contiguous valid %K slots, t = 0..K-1, raw index startK + t
  if (K <= 0) return nanResult;

  // %K for the t-th valid slot (identical window/min/max logic and order).
  const kCache = new Map<number, number>();
  const kAt = (t: number): number => {
    if (t < 0 || t >= K) return NaN;
    const cached = kCache.get(t);
    if (cached !== undefined) return cached;
    const i = startK + t;
    let lowest = Infinity;
    let highest = -Infinity;
    for (let j = i - stochPeriod + 1; j <= i; j++) {
      const value = rsiVals[j];
      if (!isNaN(value)) {
        lowest = Math.min(lowest, value);
        highest = Math.max(highest, value);
      }
    }
    const range = highest - lowest;
    const result = range === 0 ? 50 : ((rsiVals[i] - lowest) / range) * 100;
    kCache.set(t, result);
    return result;
  };

  // sma(kValid, kSmooth): result at t = mean(k[t-kSmooth+1 .. t]) for t >= kSmooth-1.
  const kSmoothedAt = (t: number): number => {
    if (t < kSmooth - 1 || t > K - 1) return NaN;
    let sum = 0;
    for (let j = t - kSmooth + 1; j <= t; j++) sum += kAt(j);
    return sum / kSmooth;
  };

  // The filtered kSmoothed list is exactly kSmoothed[kSmooth-1 .. K-1].
  const smoothedValidCount = K - kSmooth + 1; // K >= kSmooth here
  const smoothedListAt = (listIndex: number): number => kSmoothedAt(kSmooth - 1 + listIndex);

  // dSmoothed = sma(filtered kSmoothed, dSmooth): result at di = mean(list[di-dSmooth+1 .. di]).
  const dSmoothedAt = (di: number): number => {
    if (di < dSmooth - 1 || di > smoothedValidCount - 1) return NaN;
    let sum = 0;
    for (let j = di - dSmooth + 1; j <= di; j++) sum += smoothedListAt(j);
    return sum / dSmooth;
  };

  // kResult at raw slot t equals kSmoothed[t] (all slots exist once t <= K-1).
  const k = kSmoothedAt(K - 1);
  const prevK = kSmoothedAt(K - 2);
  // dResult at raw slot t equals dSmoothed[t - kSmooth + 1] once t >= kSmooth-1.
  const d = K >= kSmooth ? dSmoothedAt(K - kSmooth) : NaN;
  const prevD = dSmoothedAt(K - kSmooth - 1);

  return { k, prevK, d, prevD };
}
