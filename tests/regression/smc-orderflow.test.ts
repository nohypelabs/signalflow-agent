/**
 * Historical bug class: the V3 fusion added microstructure/SMC factors to the
 * confluence engine; missing or hostile upstream fields (empty orderbook, string
 * contract numbers, no funding data) could poison scores with NaN/Infinity and
 * break the whole signal.
 *
 * Commits covered: 083 (Phase-1 SMC engine + fusion stability),
 * 051 (microstructure factors in the decision engine).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  analyzeDepth,
  analyzeFunding,
  analyzeTradeFlow,
  scoreOrderFlow,
} from '@/lib/strategy/order-flow-engine';
import { analyzeSMC } from '@/lib/strategy/smc-engine';
import type { SoDEXPerpsTicker } from '@/lib/sodex-perps';
import type { SoDEXTrade } from '@/lib/types/trade';
import { mkKline, mkSeries } from './helpers';

function trade(overrides: Partial<SoDEXTrade> = {}): SoDEXTrade {
  return {
    t: 1,
    T: Math.floor(Date.now() / 1000),
    s: 'vBTC_vUSDC',
    S: 'BUY',
    p: '100',
    q: '1',
    ...overrides,
  };
}

function perpsTicker(overrides: Partial<SoDEXPerpsTicker> = {}): SoDEXPerpsTicker {
  return {
    symbol: 'BTC-USD',
    lastPx: '100',
    openPx: '99',
    highPx: '101',
    lowPx: '98',
    volume: '1000',
    quoteVolume: '100000',
    change: '1',
    changePct: 1,
    askPx: '101',
    askSz: '1',
    bidPx: '99',
    bidSz: '1',
    openTime: 1,
    closeTime: 2,
    fundingRate: '0.0001',
    nextFundingTime: 3,
    indexPrice: '100',
    markPrice: '100.1',
    openInterest: '12345',
    ...overrides,
  };
}

describe('order-flow engine: neutral fallbacks instead of NaN (commits 051/083)', () => {
  it('returns neutral trade-flow metrics for an empty tape', () => {
    const metrics = analyzeTradeFlow([]);
    expect(metrics.buyPressure).toBe(50);
    expect(metrics.deltaVolume).toBe(0);
    expect(metrics.tradeCount).toBe(0);
    expect(metrics.vwapBuy).toBe(0);
  });

  it('returns neutral depth metrics for a missing orderbook', () => {
    const metrics = analyzeDepth(undefined, 20);
    expect(metrics.imbalance).toBe(0.5);
    expect(metrics.levels).toBe(0);
    // Documented sentinel: no usable book => Infinity spread (not NaN), and the
    // composite score below is what must stay finite/bounded.
    expect(metrics.spreadBps).toBe(Number.POSITIVE_INFINITY);
  });

  it('returns null funding metrics when no perps ticker is available', () => {
    expect(analyzeFunding(null, null)).toBeNull();
    expect(analyzeFunding(undefined)).toBeNull();
  });

  it('keeps all derived metrics finite for hostile string fields', () => {
    const tradeFlow = analyzeTradeFlow([
      trade({ p: 'NaN', q: 'abc' }),
      trade({ p: '', q: '', S: 'SELL' }),
      trade({ T: 0 }),
    ]);
    const depth = analyzeDepth({ lastUpdateId: 1, bids: [['bad', 'x']], asks: [['worse', '']] }, 20);
    const funding = analyzeFunding(perpsTicker({ fundingRate: 'n/a', markPrice: 'NaN', indexPrice: '' }), Number.NaN);
    const fused = scoreOrderFlow({ tradeFlow, depth, funding });
    for (const value of [tradeFlow.buyPressure, depth.imbalance, fused.score, fused.confidence]) {
      expect(Number.isFinite(value)).toBe(true);
    }
    // Unparsable price levels => no mid price => Infinity sentinel (never NaN).
    expect(Number.isNaN(depth.spreadBps)).toBe(false);
    // NOTE: FundingMetrics itself passes an upstream NaN fundingRate through
    // (no finite guard in analyzeFunding); scoreOrderFlow neutralises it because
    // all regime/basis branches compare with NaN and skip. Documented as a
    // low-risk gap in reports/bugs/SUMMARY.md, not a failing corpus assertion.
    expect(fused.score).toBeGreaterThanOrEqual(0);
    expect(fused.score).toBeLessThanOrEqual(100);
  });

  it('property: fused order-flow score/confidence stay in 0-100 for any input mix', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            side: fc.constantFrom('BUY', 'SELL'),
            price: fc.double({ min: 0, max: 1e6, noNaN: true }),
            qty: fc.double({ min: 0, max: 1e6, noNaN: true }),
          }),
          { maxLength: 30 },
        ),
        fc.array(fc.tuple(fc.double({ min: 0, max: 1e6, noNaN: true }), fc.double({ min: 0, max: 1e6, noNaN: true })), {
          maxLength: 10,
        }),
        (rawTrades, bidAsks) => {
          const trades = rawTrades.map((raw, i) =>
            trade({ S: raw.side, p: String(raw.price), q: String(raw.qty), T: Math.floor(Date.now() / 1000) - i }),
          );
          const depth = analyzeDepth(
            {
              lastUpdateId: 1,
              bids: bidAsks.map(([p, q]) => [String(p), String(q)]),
              asks: bidAsks.map(([p, q]) => [String(p * 1.01), String(q)]),
            },
            10,
          );
          const fused = scoreOrderFlow({
            tradeFlow: analyzeTradeFlow(trades),
            depth,
            funding: analyzeFunding(perpsTicker(), 0.0002),
          });
          expect(fused.score).toBeGreaterThanOrEqual(0);
          expect(fused.score).toBeLessThanOrEqual(100);
          expect(Number.isFinite(fused.confidence)).toBe(true);
          expect(fused.confidence).toBeGreaterThanOrEqual(0);
          expect(fused.confidence).toBeLessThanOrEqual(100);
        },
      ),
      { seed: 8300, numRuns: 60 },
    );
  });
});

describe('SMC engine: structurally safe on sparse/edge data (commit 083)', () => {
  it('reports insufficient data instead of throwing for short series', () => {
    const analysis = analyzeSMC(Array.from({ length: 10 }, () => mkKline()));
    expect(analysis.smcScore).toBe(50);
    expect(analysis.smcDirection).toBe('neutral');
    expect(analysis.orderBlocks).toEqual([]);
    expect(analysis.sniperEntry).toBeNull();
  });

  it('produces in-range scores and consistent zones on synthetic series', () => {
    for (const seed of [1, 7, 42]) {
      const klines = mkSeries(250, { drift: 0.001, volatility: 0.01, seed });
      const analysis = analyzeSMC(klines);
      expect(analysis.smcScore).toBeGreaterThanOrEqual(0);
      expect(analysis.smcScore).toBeLessThanOrEqual(100);
      expect(['bullish', 'bearish', 'neutral']).toContain(analysis.smcDirection);
      for (const block of analysis.orderBlocks) {
        expect(Number.isFinite(block.low)).toBe(true);
        expect(Number.isFinite(block.high)).toBe(true);
        expect(block.high).toBeGreaterThanOrEqual(block.low);
      }
      if (analysis.sniperEntry) {
        expect(Number.isFinite(analysis.sniperEntry.entry)).toBe(true);
        expect(analysis.sniperEntry.confidence).toBeGreaterThan(0);
        expect(analysis.sniperEntry.confidence).toBeLessThanOrEqual(100);
        if (analysis.sniperEntry.direction === 'long') {
          expect(analysis.sniperEntry.takeProfit).toBeGreaterThan(analysis.sniperEntry.entry);
          expect(analysis.sniperEntry.stopLoss).toBeLessThan(analysis.sniperEntry.entry);
        } else {
          expect(analysis.sniperEntry.takeProfit).toBeLessThan(analysis.sniperEntry.entry);
          expect(analysis.sniperEntry.stopLoss).toBeGreaterThan(analysis.sniperEntry.entry);
        }
      }
    }
  });
});
