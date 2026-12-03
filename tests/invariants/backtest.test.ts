/**
 * Invariants for the walk-forward backtest engine (src/lib/strategy/backtest.ts)
 * plus the lesson/setup/quality layer it reports on.
 */
import { describe, expect, it } from "vitest";
import { runBacktest, type BacktestResult } from "@/lib/strategy/backtest";
import {
  calibrateSignalQuality,
  classifyTradeSetup,
  getStrategyLesson,
} from "@/lib/strategy/signal-engine-v2/lesson-engine";
import { BASELINE_LESSONS, COVERAGE_GUARDRAIL } from "@/lib/strategy/signal-engine-v2/strategy-lessons";
import type { ConfluenceFactor, MarketRegime, SignalActionV2 } from "@/lib/strategy/signal-engine-v2/types";
import { backtestGapSeries, synthKlines } from "./helpers";

const ACTIONS: SignalActionV2[] = [
  "STRONG_LONG",
  "LONG",
  "WEAK_LONG",
  "HOLD",
  "WEAK_SHORT",
  "SHORT",
  "STRONG_SHORT",
];
const REGIMES: MarketRegime[] = ["TRENDING_UP", "TRENDING_DOWN", "RANGING", "VOLATILE", "BREAKOUT"];

const battery = [0, 1, 2, 3, 4, 5, 6].map((seed) =>
  runBacktest(synthKlines(150, seed), "BTC/USDC", { lookback: 60, step: 4, resolution: 12 }),
);

function checkConservation(bt: BacktestResult) {
  expect(bt.wins + bt.losses + bt.neutrals).toBe(bt.totalSignals);
  expect(bt.totalSignals).toBeLessThanOrEqual(bt.totalCandidates);
  expect(bt.totalCandidates).toBe(bt.signals.length);
  expect(bt.longSignals + bt.shortSignals).toBe(bt.totalSignals);
  expect(bt.signals.filter((s) => s.outcome !== null).length).toBe(bt.totalSignals);
  expect(bt.signals.filter((s) => s.outcome === "WIN").length).toBe(bt.wins);
  expect(bt.signals.filter((s) => s.outcome === "LOSS").length).toBe(bt.losses);
  expect(bt.signals.filter((s) => s.outcome === "NEUTRAL").length).toBe(bt.neutrals);
  expect(bt.watchSignals).toBe(bt.signals.filter((s) => s.qualityStatus === "watch").length);
  expect(bt.blockedSignals).toBe(
    bt.signals.filter((s) => s.action === "HOLD" || s.qualityStatus === "blocked").length,
  );
  expect(bt.winRate).toBeGreaterThanOrEqual(0);
  expect(bt.winRate).toBeLessThanOrEqual(100);
  expect(bt.longWinRate).toBeGreaterThanOrEqual(0);
  expect(bt.longWinRate).toBeLessThanOrEqual(100);
  expect(bt.shortWinRate).toBeGreaterThanOrEqual(0);
  expect(bt.shortWinRate).toBeLessThanOrEqual(100);
  expect(bt.avgLoss).toBeGreaterThanOrEqual(0);
  expect(bt.maxWinStreak).toBeLessThanOrEqual(bt.wins);
  expect(bt.maxLossStreak).toBeLessThanOrEqual(bt.losses);
}

describe("backtest — conservation and bounded metrics", () => {
  it("I-BT-CONSERVATION: counts partition the signal list on every battery run", () => {
    for (const bt of battery) checkConservation(bt);
  });

  it("I-BT-WINRATE: winRate equals wins/totalSignals rounded to 0.1", () => {
    for (const bt of battery) {
      const total = bt.wins + bt.losses + bt.neutrals;
      const expected = total > 0 ? parseFloat(((bt.wins / total) * 100).toFixed(1)) : 0;
      expect(bt.winRate).toBe(expected);
    }
  });

  it("I-BT-PROFITFACTOR: reported profit factor matches the truncated per-trade PnL list", () => {
    for (const bt of battery) {
      const actionable = bt.signals.filter((s) => s.outcome !== null);
      const grossProfit = actionable.filter((s) => s.outcome === "WIN").reduce((s, x) => s + (x.pnlPercent ?? 0), 0);
      const grossLoss = Math.abs(actionable.filter((s) => s.outcome === "LOSS").reduce((s, x) => s + (x.pnlPercent ?? 0), 0));
      const expected = grossLoss > 0 ? parseFloat((grossProfit / grossLoss).toFixed(2)) : grossProfit > 0 ? Infinity : 0;
      if (Number.isFinite(expected)) expect(bt.profitFactor).toBeCloseTo(expected, 5);
      else expect(bt.profitFactor).toBe(expected);
    }
  });

  it("I-BT-EQUITY: equity curve has one point per candidate plus the initial 10k, is finite/positive, and recomputes the reported drawdown", () => {
    for (const bt of battery) {
      expect(bt.equityCurve.length).toBe(bt.totalCandidates + 1);
      expect(bt.equityCurve[0]).toEqual({ index: 0, value: 10000 });
      for (const point of bt.equityCurve) {
        expect(Number.isFinite(point.value)).toBe(true);
        expect(point.value).toBeGreaterThan(0);
      }
      // recompute max drawdown from the emitted curve
      let peak = -Infinity;
      let dd = 0;
      for (const { value } of bt.equityCurve) {
        peak = Math.max(peak, value);
        if (peak > 0) dd = Math.max(dd, ((peak - value) / peak) * 100);
      }
      expect(bt.maxDrawdown).toBeGreaterThanOrEqual(0);
      expect(bt.maxDrawdown).toBeLessThan(100);
      expect(bt.maxDrawdown).toBeCloseTo(dd, 1);
      // final equity is consistent with totalPnl (percentage points of initial capital)
      const finalEquity = bt.equityCurve.at(-1)!.value;
      expect(finalEquity).toBeCloseTo(10000 + bt.totalPnl * 100, 0);
    }
  });

  it("I-BT-STREAKS: reported max streaks equal the recomputed win/loss streaks", () => {
    for (const bt of battery) {
      let win = 0;
      let loss = 0;
      let maxWin = 0;
      let maxLoss = 0;
      for (const s of bt.signals) {
        if (s.outcome === "WIN") {
          win++;
          loss = 0;
          maxWin = Math.max(maxWin, win);
        } else if (s.outcome === "LOSS") {
          loss++;
          win = 0;
          maxLoss = Math.max(maxLoss, loss);
        }
      }
      expect(bt.maxWinStreak).toBe(maxWin);
      expect(bt.maxLossStreak).toBe(maxLoss);
    }
  });

  it("I-BT-REGIME: regime breakdown partitions all actionable signals and stays bounded", () => {
    for (const bt of battery) {
      let total = 0;
      for (const [regime, stats] of Object.entries(bt.regimeAccuracy)) {
        expect(REGIMES).toContain(regime as MarketRegime);
        expect(stats.wins).toBeLessThanOrEqual(stats.total);
        expect(stats.accuracy).toBeGreaterThanOrEqual(0);
        expect(stats.accuracy).toBeLessThanOrEqual(100);
        total += stats.total;
      }
      expect(total).toBe(bt.totalSignals);
    }
  });

  it("I-BT-SETUP: per-setup breakdown is consistent (total/tradable/blocked/wins/losses/neutrals)", () => {
    for (const bt of battery) {
      let total = 0;
      let tradable = 0;
      for (const stats of Object.values(bt.setupAccuracy)) {
        expect(stats.tradable + (stats.blocked - (stats.total - stats.tradable))).toBeGreaterThanOrEqual(0);
        expect(stats.wins + stats.losses + stats.neutrals).toBe(stats.tradable);
        expect(stats.blocked).toBeGreaterThanOrEqual(stats.total - stats.tradable);
        total += stats.total;
        tradable += stats.tradable;
        if (stats.tradable > 0) {
          expect(stats.accuracy).toBeCloseTo((stats.wins / stats.tradable) * 100, 1);
        }
        expect(stats.profitFactor).toBeGreaterThanOrEqual(0);
      }
      expect(total).toBe(bt.totalCandidates);
      expect(tradable).toBe(bt.totalSignals);
    }
  });

  it("I-BT-LESSON-REPORT: coverage is a pure function of the signal list and its thresholds", () => {
    for (const bt of battery) {
      const watchable = bt.signals.filter((s) => s.outcome !== null || s.qualityStatus === "watch").length;
      expect(bt.lessonReport.coverage.watchable).toBe(watchable);
      expect(bt.lessonReport.coverage.candidates).toBe(bt.totalCandidates);
      const percent = bt.signals.length > 0 ? parseFloat(((watchable / bt.signals.length) * 100).toFixed(1)) : 0;
      expect(bt.lessonReport.coverage.percent).toBe(percent);
      expect(bt.lessonReport.coverage.targetPercent).toBe(COVERAGE_GUARDRAIL.minWatchableCoveragePct);
      const status = watchable === 0 ? "dead" : percent < COVERAGE_GUARDRAIL.minWatchableCoveragePct ? "thin" : "healthy";
      expect(bt.lessonReport.coverage.status).toBe(status);
      // recommendations are total over the per-setup stats
      expect(bt.lessonReport.setupLessons.length).toBe(Object.keys(bt.setupAccuracy).length);
      for (const row of bt.lessonReport.setupLessons) {
        expect(["collect_data", "promote", "demote", "watch"]).toContain(row.recommendation);
        if (row.tradable < 10) expect(row.recommendation).toBe("collect_data");
      }
    }
  });

  it("I-BT-SIGNAL-FIELDS: signals carry the engine's confluence/TP/SL and monotone bar indices", () => {
    for (const bt of battery) {
      let prev = -Infinity;
      for (const s of bt.signals) {
        expect(s.index).toBeGreaterThan(prev);
        prev = s.index;
        expect(ACTIONS).toContain(s.action as SignalActionV2);
        expect(REGIMES).toContain(s.regime as MarketRegime);
        if (s.action.includes("LONG")) {
          expect(s.takeProfit).toBeGreaterThan(s.price);
          expect(s.stopLoss).toBeLessThan(s.price);
        } else if (s.action.includes("SHORT")) {
          expect(s.takeProfit).toBeLessThan(s.price);
          expect(s.stopLoss).toBeGreaterThan(s.price);
        }
        if (s.outcomePrice !== null) expect(Number.isFinite(s.outcomePrice)).toBe(true);
      }
    }
  });

  it("I-BT-DIRECTIONCORRECT: directionCorrect is exactly (pnlPercent > 0) by construction", () => {
    for (const bt of battery) {
      for (const s of bt.signals) {
        if (s.outcome === null) continue;
        expect(s.directionCorrect).toBe((s.pnlPercent ?? 0) > 0);
      }
    }
  });

  it("I-BT-EMPTY: too few bars returns a zeroed result with an empty equity curve (shape differs from non-empty)", () => {
    const bt = runBacktest(synthKlines(71, 1), "BTC/USDC", { lookback: 60, resolution: 12 });
    expect(bt.totalBars).toBe(71);
    expect(bt.totalCandidates).toBe(0);
    expect(bt.signals).toEqual([]);
    expect(bt.equityCurve).toEqual([]); // note: non-empty runs start at {index:0,value:10000}
    expect(bt.lessonReport.coverage.status).toBe("dead");
    expect(bt.profitFactor).toBe(0);
  });
});

describe("backtest — refuted accounting invariants", () => {
  it("I-BT-OUTCOME-PNL-REFUTED: a gap through the stop produces outcome LOSS with positive PnL", () => {
    // Shrunk counterexample: 73 bars (seed 854). The only signal (index 60) is WEAK_LONG,
    // TP=85.46 > entry=82.4566 > SL=82.648 (price gapped down between signal bar and
    // entry bar, so the signal's stop sits ABOVE the entry). Bar 61 lows through it,
    // the trade exits at 82.648 for +0.132% — yet is labelled LOSS.
    const bt = runBacktest(backtestGapSeries(854, 73), "BTC/USDC", { lookback: 60, step: 4, resolution: 12 });
    expect(bt.totalSignals).toBe(1);
    const s = bt.signals[0];
    expect(s.action).toBe("WEAK_LONG");
    expect(s.exitReason).toBe("STOP_LOSS");
    expect(s.outcome).toBe("LOSS");
    expect(s.pnlPercent).toBeGreaterThan(0);
    expect(s.directionCorrect).toBe(true); // true != (outcome === "WIN")
    expect(bt.wins).toBe(0);
    expect(bt.losses).toBe(1);
    expect(bt.winRate).toBe(0); // win rate counts this profitable exit as a loss
    // gap-through can also invert the other direction
    expect(s.stopLoss).toBeGreaterThan(s.price);
  });
});

describe("lesson engine", () => {
  it("I-LESSON-TABLE (PROOF-BY-EXHAUSTION over 6 baseline lessons): seeds are well-formed and unique per (setup, regime)", () => {
    const keys = new Set<string>();
    for (const lesson of BASELINE_LESSONS) {
      const key = `${lesson.setupType}:${lesson.regime}`;
      expect(keys.has(key)).toBe(false);
      keys.add(key);
      expect(lesson.minConfidence).toBeGreaterThanOrEqual(0);
      expect(lesson.minConfidence).toBeLessThanOrEqual(100);
      expect(["trusted", "watch", "blocked"]).toContain(lesson.status);
      expect(Number.isFinite(lesson.confidenceAdjustment)).toBe(true);
      if (lesson.winRate !== null) {
        expect(lesson.winRate).toBeGreaterThanOrEqual(0);
        expect(lesson.winRate).toBeLessThanOrEqual(1);
      }
      if (lesson.profitFactor !== null) expect(lesson.profitFactor).toBeGreaterThanOrEqual(0);
    }
  });

  it("I-LESSON-LOOKUP: getStrategyLesson always returns a lesson for the requested setup (specific or ANY fallback)", () => {
    const setups = ["trend_continuation", "breakout", "mean_reversion", "range_trade", "no_edge"] as const;
    for (const setup of setups) {
      for (const regime of REGIMES) {
        const lesson = getStrategyLesson(setup, regime);
        expect(lesson.setupType).toBe(setup);
        expect(lesson.regime === "ANY" || lesson.regime === regime).toBe(true);
      }
    }
    // no_edge always resolves to its ANY lesson
    expect(getStrategyLesson("no_edge", "BREAKOUT").regime).toBe("ANY");
    // trend_continuation TRENDING_UP resolves to the specific seed
    expect(getStrategyLesson("trend_continuation", "TRENDING_UP").confidenceAdjustment).toBe(8);
  });

  it("I-SETUP-DIRECTION: classifyTradeSetup's direction is derived from the action", () => {
    const factors: ConfluenceFactor[] = [
      { name: "TREND", score: 80, weight: 0.3, detail: "", bullish: true },
      { name: "MOMENTUM", score: 70, weight: 0.25, detail: "", bullish: true },
    ];
    for (const action of ACTIONS) {
      const setup = classifyTradeSetup({ action, regime: "TRENDING_UP", factors });
      const expected = action.includes("LONG") ? "long" : action.includes("SHORT") ? "short" : "neutral";
      expect(setup.direction).toBe(expected);
      expect(["trend_continuation", "breakout", "mean_reversion", "range_trade", "no_edge"]).toContain(setup.type);
      expect(setup.evidence.every((e) => typeof e === "string")).toBe(true);
      if (action === "HOLD") expect(setup.type).toBe("no_edge");
    }
  });

  it("I-QUALITY-CALIBRATION: calibrated confidence is the clamped raw+bias and status follows the documented rules", () => {
    for (const action of ACTIONS) {
      const factors: ConfluenceFactor[] = [
        { name: "TREND", score: 75, weight: 0.3, detail: "", bullish: true },
        { name: "MOMENTUM", score: 75, weight: 0.25, detail: "", bullish: true },
        { name: "VOLUME", score: 70, weight: 0.15, detail: "", bullish: true },
        { name: "STRUCTURE", score: 70, weight: 0.15, detail: "", bullish: true },
      ];
      const setup = classifyTradeSetup({ action, regime: "TRENDING_UP", factors });
      for (const raw of [0, 20, 50, 98]) {
        const quality = calibrateSignalQuality({ action, rawConfidence: raw, setup, regime: "TRENDING_UP" });
        const expected = Math.max(0, Math.min(98, Math.round(raw + setup.confidenceBias + quality.lesson.confidenceAdjustment)));
        expect(quality.calibratedConfidence).toBe(expected);
        expect(quality.rawConfidence).toBe(raw);
        expect(quality.blockedReasons.length > 0).toBe(action === "HOLD" || quality.lesson.status === "blocked");
        if (action === "HOLD") expect(quality.status).toBe("blocked");
        expect(quality.minConfidence).toBe(quality.lesson.minConfidence);
      }
    }
  });
});
