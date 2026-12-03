/**
 * Invariants for the paper-futures engine (`src/lib/hooks/usePaperTrading.ts`).
 *
 * No DOM test environment is installed, so the hook is executed against a
 * minimal deterministic React stub: `useState` is backed by a slot array,
 * `useCallback` returns the function, `useEffect` is a no-op. Calling
 * `render()` re-invokes the real hook function with the slot state, which is
 * exactly what React does at render time. Every assertion therefore runs
 * against the production hook implementation, not a copy of its formulas.
 */
/* eslint-disable react-hooks/rules-of-hooks -- this file executes the real hook
   against a deterministic React stub (no renderer/dispatcher exists in the node
   test environment); the "hook call" is a plain function invocation. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const rt = vi.hoisted(() => {
  const values: unknown[] = [];
  let cursor = 0;
  return {
    values,
    reset() {
      values.length = 0;
      cursor = 0;
    },
    beginRender() {
      cursor = 0;
    },
    nextSlot() {
      return cursor++;
    },
  };
});

vi.mock("react", () => ({
  useState: (init: unknown) => {
    const i = rt.nextSlot();
    if (!(i in rt.values)) rt.values[i] = init;
    const setter = (v: unknown) => {
      rt.values[i] =
        typeof v === "function" ? (v as (prev: unknown) => unknown)(rt.values[i]) : v;
    };
    return [rt.values[i], setter];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
}));

import {
  PAPER_CAPITAL_MAX,
  PAPER_CAPITAL_MIN,
  usePaperTrading,
} from "@/lib/hooks/usePaperTrading";
import { TRADING_TYPES } from "@/lib/types/trading-type";

type Hook = ReturnType<typeof usePaperTrading>;
type Side = "LONG" | "SHORT";

const WALLET = "0x0000000000000000000000000000000000000001";
const PAIR = "BTC/USDC";
const CAPITAL = 1000;

function useHarnessRender(): Hook {
  rt.beginRender();
  return usePaperTrading(WALLET);
}

function freshHook(): Hook {
  rt.reset();
  const h = useHarnessRender();
  h.configureCapital(CAPITAL);
  return useHarnessRender();
}

/** liq = entry * (1 -/+ 1/lev + 0.005), per the engine's documented formula. */
function liqFor(entry: number, side: Side, lev: number): number {
  return side === "LONG"
    ? entry * (1 - 1 / lev + 0.005)
    : entry * (1 + 1 / lev - 0.005);
}

/** Open a trade that satisfies every validateTrade rule for the given leverage. */
function openValid(
  h: Hook,
  side: Side,
  leverage: number,
  opts: { margin?: number; entry?: number; tradingType?: string } = {},
) {
  const entry = opts.entry ?? 100;
  const liq = liqFor(entry, side, Math.max(1, Math.min(100, leverage)));
  const stopLoss = side === "LONG" ? (entry + liq) / 2 : (entry + liq) / 2;
  return h.openTrade({
    pair: PAIR,
    side,
    leverage,
    margin: opts.margin ?? 10,
    entryPrice: entry,
    takeProfit: side === "LONG" ? entry * 2 : entry / 2,
    stopLoss,
    tradingType: opts.tradingType,
  });
}

function rerender(): Hook {
  return useHarnessRender();
}

describe("paper futures — engine invariants", () => {
  beforeEach(() => {
    rt.reset();
  });

  it("I-PAPER-LEV-CLAMP: leverage is clamped to the engine's hard [1,100] range", () => {
    for (const lev of [1, 2, 5, 20, 50, 100]) {
      const h = freshHook();
      const t = openValid(h, "LONG", lev);
      expect(t).not.toBeNull();
      expect(t!.leverage).toBe(lev);
    }
    for (const lev of [0, -5, 0.4]) {
      const h = freshHook();
      const t = openValid(h, "LONG", lev);
      expect(t).not.toBeNull();
      expect(t!.leverage).toBe(1);
    }
    const h = freshHook();
    const t = openValid(h, "LONG", 1e9);
    expect(t).not.toBeNull();
    expect(t!.leverage).toBe(100);
  });

  it("I-PAPER-LEV-CAP-REFUTED: per-trading-type maxLeverage is NOT enforced by the engine", () => {
    // Documented caps: position 3x, swing 5x, intraday 10x, scalping 20x.
    const h = freshHook();
    const t = openValid(h, "LONG", 100, { tradingType: "position" });
    expect(t).not.toBeNull();
    expect(t!.leverage).toBe(100);
    expect(TRADING_TYPES.position.maxLeverage).toBe(3);
    // 30x > every documented cap except none: only scalping is >= 20.
    expect(openValid(freshHook(), "LONG", 30)).not.toBeNull();
  });

  it("I-PAPER-LIQ-ORDER: long liq < entry < short liq; liqLong + liqShort == 2*entry", () => {
    for (const lev of [1, 2, 5, 10, 20, 50, 100]) {
      const long = openValid(freshHook(), "LONG", lev, { entry: 200 });
      const short = openValid(freshHook(), "SHORT", lev, { entry: 200 });
      expect(long!.liquidationPrice).toBeLessThan(200);
      expect(long!.liquidationPrice).toBeGreaterThan(0);
      expect(short!.liquidationPrice).toBeGreaterThan(200);
      expect(long!.liquidationPrice + short!.liquidationPrice).toBeCloseTo(400, 10);
    }
  });

  it("I-PAPER-LIQ-MONO: long liq price increases with leverage, short decreases", () => {
    let prevLong = -Infinity;
    let prevShort = Infinity;
    for (const lev of [1, 2, 3, 5, 10, 20, 50, 100]) {
      const long = openValid(freshHook(), "LONG", lev, { entry: 200 });
      const short = openValid(freshHook(), "SHORT", lev, { entry: 200 });
      expect(long!.liquidationPrice).toBeGreaterThan(prevLong);
      expect(short!.liquidationPrice).toBeLessThan(prevShort);
      prevLong = long!.liquidationPrice;
      prevShort = short!.liquidationPrice;
    }
  });

  it("I-PAPER-ORDER: engine-built trades satisfy liq < SL < entry < TP (long) / TP < entry < SL < liq (short)", () => {
    const long = openValid(freshHook(), "LONG", 5);
    expect(long!.liquidationPrice).toBeLessThan(long!.stopLoss);
    expect(long!.stopLoss).toBeLessThan(long!.entryPrice);
    expect(long!.entryPrice).toBeLessThan(long!.takeProfit);

    const short = openValid(freshHook(), "SHORT", 5);
    expect(short!.takeProfit).toBeLessThan(short!.entryPrice);
    expect(short!.entryPrice).toBeLessThan(short!.stopLoss);
    expect(short!.stopLoss).toBeLessThan(short!.liquidationPrice);
  });

  it("I-PAPER-PNL-ID: pnlPercent == roi * leverage and pnl == margin * roi / 100 (rounding tolerance)", () => {
    for (const side of ["LONG", "SHORT"] as const) {
      for (const lev of [1, 3, 10, 25]) {
        for (const exit of [80, 95, 99, 101, 105, 120]) {
          const h = freshHook();
          const margin = 50;
          const entry = 100;
          const trade = openValid(h, side, lev, { margin, entry })!;
          h.closeTrade(trade.id, exit);
          const after = rerender();
          const closed = after.trades.find((t) => t.id === trade.id)!;
          expect(closed.status).toBe("CLOSED_MANUAL");
          const expectedRoi =
            side === "LONG" ? ((exit - entry) / entry) * 100 : ((entry - exit) / entry) * 100;
          expect(closed.roi).toBeCloseTo(expectedRoi, 1);
          expect(closed.pnlPercent).toBeCloseTo(expectedRoi * lev, 1);
          expect(closed.pnl).toBeCloseTo((closed.pnlPercent! / 100) * margin, 2);
        }
      }
    }
  });

  it("I-PAPER-CLOSE-SIGN: TP closes profitable, SL closes at a loss, LIQ loses at most margin", () => {
    {
      const h = freshHook();
      const t = openValid(h, "LONG", 5)!;
      h.checkTpSl(new Map([["BTC", t.takeProfit * 1.001]]));
      const closed = rerender().trades.find((x) => x.id === t.id)!;
      expect(closed.status).toBe("CLOSED_TP");
      expect(closed.pnl!).toBeGreaterThan(0);
    }
    {
      const h = freshHook();
      const t = openValid(h, "LONG", 5)!; // entry 100, liq 80.5, SL 90.25
      h.checkTpSl(new Map([["BTC", 85]]));
      const closed = rerender().trades.find((x) => x.id === t.id)!;
      expect(closed.status).toBe("CLOSED_SL");
      expect(closed.pnl!).toBeLessThan(0);
    }
    {
      const h = freshHook();
      const t = openValid(h, "LONG", 20)!;
      h.checkTpSl(new Map([["BTC", 1]]));
      const closed = rerender().trades.find((x) => x.id === t.id)!;
      expect(closed.status).toBe("CLOSED_LIQ");
      expect(closed.pnl!).toBeLessThan(0);
      expect(closed.pnl!).toBeGreaterThanOrEqual(-t.margin);
    }
    {
      const h = freshHook();
      const t = openValid(h, "SHORT", 10)!;
      h.checkTpSl(new Map([["BTC", t.liquidationPrice * 1.01]]));
      const closed = rerender().trades.find((x) => x.id === t.id)!;
      expect(closed.status).toBe("CLOSED_LIQ");
      expect(closed.pnl!).toBeLessThanOrEqual(0);
    }
  });

  it("I-PAPER-BALANCE-ID: total = initial + closedPnl + unrealized; available = max(0,total-marginUsed)", () => {
    const h = freshHook();
    openValid(h, "LONG", 5, { margin: 100 });
    openValid(h, "SHORT", 2, { margin: 50, entry: 200 });
    const after = rerender();
    const open = after.trades.filter((t) => t.status === "OPEN");
    const init = after.balance.initialBalance;
    const closedPnl = after.trades.filter((t) => t.status !== "OPEN").reduce((s, t) => s + (t.pnl ?? 0), 0);
    const unrealized = open.reduce((s, t) => s + t.currentPnl, 0);
    expect(after.balance.total).toBeCloseTo(init + closedPnl + unrealized, 3);
    expect(after.balance.marginUsed).toBeCloseTo(open.reduce((s, t) => s + t.margin, 0), 6);
    expect(after.balance.available).toBeCloseTo(Math.max(0, after.balance.total - after.balance.marginUsed), 3);
    expect(after.balance.initialBalance).toBe(CAPITAL);
  });

  it("I-PAPER-STATS-CONS: winCount + lossCount == closedTrades; winRate in [0,100]; totalPnl == sum(closed pnl)", () => {
    const h = freshHook();
    const a = openValid(h, "LONG", 5)!;
    h.checkTpSl(new Map([["BTC", a.takeProfit * 1.001]]));
    const h2 = rerender();
    const b = openValid(h2, "LONG", 5)!;
    h2.checkTpSl(new Map([["BTC", b.liquidationPrice * 0.99]]));
    const h3 = rerender();
    expect(h3.stats.closedTrades).toBe(2);
    expect(h3.stats.winCount + h3.stats.lossCount).toBe(h3.stats.closedTrades);
    expect(h3.stats.winRate).toBeGreaterThanOrEqual(0);
    expect(h3.stats.winRate).toBeLessThanOrEqual(100);
    const closedPnl = h3.trades.filter((t) => t.status !== "OPEN").reduce((s, t) => s + (t.pnl ?? 0), 0);
    expect(h3.stats.totalPnl).toBeCloseTo(closedPnl, 4);
    expect(h3.stats.bestTrade).toBeGreaterThanOrEqual(h3.stats.worstTrade);
    expect(h3.stats.profitFactor).toBeGreaterThanOrEqual(0);
    expect(h3.stats.longCount + h3.stats.shortCount).toBe(h3.stats.totalTrades);
    expect(h3.stats.openTrades + h3.stats.closedTrades).toBe(h3.stats.totalTrades);
  });

  it("I-PAPER-DRAWDOWN-BUG: maxDrawdown is negative after a loss (metric is min PnL, not drawdown)", () => {
    const h = freshHook();
    const t = openValid(h, "LONG", 5)!;
    h.checkTpSl(new Map([["BTC", t.liquidationPrice * 0.99]]));
    const after = rerender();
    expect(after.stats.maxDrawdown).toBeLessThan(0); // a drawdown is >= 0; refutes the metric
    const minPnl = Math.min(...after.trades.map((x) => x.minPnl));
    expect(after.stats.maxDrawdown).toBe(minPnl);
  });

  it("I-PAPER-VALIDATE: invalid orders are rejected without state change", () => {
    const h = freshHook();
    const cases: Array<Record<string, unknown>> = [
      { takeProfit: 90 }, // LONG TP <= entry
      { stopLoss: 110 }, // LONG SL >= entry
      { stopLoss: 10 }, // below liquidation
      { margin: 2000 }, // > available
      { entryPrice: 0 },
      { entryPrice: NaN },
      { margin: NaN },
    ];
    for (const c of cases) {
      const before = h.trades.length;
      const res = h.openTrade({
        pair: PAIR, side: "LONG", leverage: 5, margin: 10,
        entryPrice: 100, takeProfit: 110, stopLoss: 90,
        ...(c as object),
      });
      const after = rerender();
      expect(res).toBeNull();
      expect(after.trades.length).toBe(before);
      expect(after.error).toBeTruthy();
    }
    const after2 = rerender();
    expect(after2.openTrade({ pair: PAIR, side: "LONG", leverage: 5, margin: 10, entryPrice: 100, takeProfit: 110, stopLoss: 90 })).not.toBeNull();
  });

  it("I-PAPER-CAP: configured capital is clamped to [100,10000]; non-finite maps to 0 (unset)", () => {
    const h = useHarnessRender();
    h.configureCapital(50);
    let r = useHarnessRender();
    expect(r.balance.initialBalance).toBe(PAPER_CAPITAL_MIN);
    r.configureCapital(1e9);
    r = useHarnessRender();
    expect(r.balance.initialBalance).toBe(PAPER_CAPITAL_MAX);
    r.configureCapital(NaN);
    r = useHarnessRender();
    expect(r.balance.initialBalance).toBe(0); // documented sentinel: not configured
  });

  it("I-PAPER-CLOSE-IDEMPOTENT: checkTpSl does not re-close a closed trade", () => {
    const h = freshHook();
    const t = openValid(h, "LONG", 5)!;
    h.checkTpSl(new Map([["BTC", t.takeProfit * 1.001]]));
    const h3 = rerender();
    const first = h3.trades.find((x) => x.id === t.id)!;
    h3.checkTpSl(new Map([["BTC", t.takeProfit * 2]]));
    const h4 = rerender();
    const second = h4.trades.find((x) => x.id === t.id)!;
    expect(second.closedAt).toBe(first.closedAt);
    expect(second.exitPrice).toBe(first.exitPrice);
  });
});
