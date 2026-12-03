/**
 * Invariants for small pure utilities: formatting, pair mapping, chart-drawing
 * math, API tier limits, and the security primitives (idempotency, rate limit,
 * trading authorisation).
 */
import { describe, expect, it, vi } from "vitest";
import {
  SUPPORTED_SIGNAL_PAIRS,
  pairToSodexSymbol,
  sodexSymbolToBase,
} from "@/lib/pair-map";
import {
  candleCount,
  fibPriceAtLevel,
  fmtDrawingPrice,
  fmtFibLevel,
  formatMeasureLabel,
  generateDrawingId,
  measureColor,
  priceChangePercent,
  priceDifference,
  timeframeToMs,
} from "@/lib/chart-drawings/math";
import { TIER_CONFIGS, isEndpointAllowed } from "@/lib/api-v1/tier-limits";
import { verifyOrderOwnership, requireTradingAuthorization } from "@/lib/security/trading-auth";
import { markIdempotency, readIdempotency } from "@/lib/security/idempotency";
import { RATE_LIMITS, checkRateLimit, getClientIp } from "@/lib/security/rate-limit";

describe("pair-map", () => {
  it("I-PAIR-BIJECTION (PROOF-BY-EXHAUSTION over 10 supported pairs): mapping is injective and round-trips", () => {
    const mapped = SUPPORTED_SIGNAL_PAIRS.map((pair) => pairToSodexSymbol(pair));
    expect(new Set(mapped).size).toBe(SUPPORTED_SIGNAL_PAIRS.length);
    for (const pair of SUPPORTED_SIGNAL_PAIRS) {
      const base = pair.split("/")[0];
      const symbol = pairToSodexSymbol(pair);
      expect(symbol).toBe(`v${base}_vUSDC`);
      expect(sodexSymbolToBase(symbol)).toBe(base);
      // symbols are fixed points of the display->symbol mapper
      expect(pairToSodexSymbol(symbol)).toBe(symbol);
    }
  });

  it("I-PAIR-UNKNOWN: unknown bases get a deterministic synthetic symbol that round-trips", () => {
    expect(pairToSodexSymbol("FOO/USDT")).toBe("vFOO_vUSDC");
    expect(sodexSymbolToBase(pairToSodexSymbol("FOO/USDT"))).toBe("FOO");
    expect(pairToSodexSymbol("vBAR/USDC")).toBe("vBAR_vUSDC");
    expect(sodexSymbolToBase("not-a-sodex-symbol")).toBe("not-a-sodex-symbol");
  });
});

describe("chart-drawing math", () => {
  it("I-CHART-TF (PROOF-BY-EXHAUSTION over the 5 configured timeframes): exact millisecond mapping", () => {
    const expected: Record<string, number> = {
      "15m": 900_000,
      "1h": 3_600_000,
      "4h": 14_400_000,
      "1D": 86_400_000,
      "1W": 604_800_000,
    };
    for (const [tf, ms] of Object.entries(expected)) expect(timeframeToMs(tf)).toBe(ms);
    expect(timeframeToMs("bogus")).toBe(3_600_000); // silent 1h default
    expect(timeframeToMs("bogus")).toBeGreaterThan(0);
  });

  it("I-CHART-CANDLES: candle count is a non-negative integer, non-decreasing in span, and zero for zero spans", () => {
    for (const [a, b, interval] of [[0, 0, 1000], [0, 1000, 1000], [1000, 0, 1000], [0, 2200, 1000], [0, 6200, 1000]]) {
      const n = candleCount(a, b, interval);
      expect(Number.isInteger(n)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBe(candleCount(b, a, interval));
    }
    expect(candleCount(0, 0, 1000)).toBe(0);
    expect(candleCount(0, 5000, 0)).toBe(0);
    expect(candleCount(0, 5000, -10)).toBe(0);
    expect(candleCount(0, 1000, 1000)).toBe(1);
    expect(candleCount(0, 1500, 1000)).toBe(2);
    // larger span never reports fewer candles
    let prev = -1;
    for (const end of [0, 400, 900, 1400, 2100, 9000]) {
      const n = candleCount(0, end, 1000);
      expect(n).toBeGreaterThanOrEqual(prev);
      prev = n;
    }
  });

  it("I-CHART-CANDLES-SYMMETRY-REFUTED: Math.round tie-breaking makes half-interval spans direction-dependent", () => {
    // Math.round(-1.5) = -1 while Math.round(1.5) = 2, then abs() -> 1 vs 2.
    expect(candleCount(0, 1500, 1000)).toBe(2);
    expect(candleCount(1500, 0, 1000)).toBe(1);
    expect(candleCount(0, 1500, 1000)).not.toBe(candleCount(1500, 0, 1000));
  });

  it("I-CHART-PCT: priceChangePercent is zero for a zero base and otherwise the exact formula", () => {
    expect(priceChangePercent(0, 100)).toBe(0);
    expect(priceChangePercent(100, 110)).toBeCloseTo(10, 10);
    expect(priceChangePercent(100, 90)).toBeCloseTo(-10, 10);
    expect(priceDifference(100, 90)).toBe(-10);
  });

  it("I-CHART-FIB: level 0 maps to high, level 1 to low, and price decreases monotonically in level", () => {
    const high = 110;
    const low = 90;
    expect(fibPriceAtLevel(high, low, 0)).toBe(high);
    expect(fibPriceAtLevel(high, low, 1)).toBe(low);
    let prev = Infinity;
    for (const level of [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]) {
      const price = fibPriceAtLevel(high, low, level);
      expect(Number.isFinite(price)).toBe(true);
      expect(price).toBeLessThanOrEqual(prev);
      expect(price).toBeGreaterThanOrEqual(low);
      expect(price).toBeLessThanOrEqual(high);
      prev = price;
    }
    expect(fmtFibLevel(0)).toBe("0");
    expect(fmtFibLevel(1)).toBe("1");
    expect(fmtFibLevel(0.618)).toBe("0.618");
  });

  it("I-CHART-FMT: drawing price formatting picks the documented precision tiers; colours follow direction", () => {
    expect(fmtDrawingPrice(12345.678)).not.toContain(".");
    expect(fmtDrawingPrice(123.456)).toContain(".");
    expect(fmtDrawingPrice(0.123456)).toBe("0.12346");
    expect(measureColor(100, 101)).toBe("#00E5A8");
    expect(measureColor(101, 100)).toBe("#EF4444");
    expect(measureColor(100, 100)).toBe("#00E5A8");
    const label = formatMeasureLabel({ time: 0, price: 100 }, { time: 3_600_000, price: 110 }, "1h");
    expect(label).toContain("+10.00%");
    expect(label).toContain("1 candle");
  });

  it("I-CHART-DRAWING-ID-REFUTED: id uniqueness depends on clock+random only (collision under frozen stubs)", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const rnd = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const a = generateDrawingId();
      const b = generateDrawingId();
      expect(a).toMatch(/^draw-\d+-[a-z0-9]+$/);
      expect(a).toBe(b); // uniqueness/determinism contract refuted under identical stubs
    } finally {
      now.mockRestore();
      rnd.mockRestore();
    }
  });
});

describe("api-v1 tier limits", () => {
  const TIERS = ["FREE", "PRO", "WHALE"] as const;
  const ENDPOINTS = [
    "SYSTEM_DATA", "SIGNALS", "SIGNALS_ANALYZE", "MARKET_TICKERS", "MARKET_KLINES",
    "MARKET_ORDERBOOK", "ETF_FLOW", "MACRO", "NEWS", "PERFORMANCE", "CORRELATION",
    "SCREENER", "FUNDING", "BACKTEST",
  ];

  it("I-TIER-MONOTONE (PROOF-BY-EXHAUSTION over 14 endpoints): access and quotas are non-decreasing with tier", () => {
    for (const endpoint of ENDPOINTS) {
      const free = isEndpointAllowed("FREE" as never, endpoint as never);
      const pro = isEndpointAllowed("PRO" as never, endpoint as never);
      const whale = isEndpointAllowed("WHALE" as never, endpoint as never);
      if (free) expect(pro).toBe(true);
      if (pro) expect(whale).toBe(true);
      expect(whale).toBe(true); // WHALE is the superset tier
    }
    const [free, pro, whale] = TIERS.map((t) => TIER_CONFIGS[t]);
    expect(free.requestsPerDay).toBeLessThanOrEqual(pro.requestsPerDay);
    expect(pro.requestsPerDay).toBeLessThanOrEqual(whale.requestsPerDay);
    expect(free.rateLimitPerMin).toBeLessThanOrEqual(pro.rateLimitPerMin);
    expect(pro.rateLimitPerMin).toBeLessThanOrEqual(whale.rateLimitPerMin);
    expect(free.maxApiKeys).toBeLessThanOrEqual(pro.maxApiKeys);
    expect(pro.maxApiKeys).toBeLessThanOrEqual(whale.maxApiKeys);
    expect(free.maxSignals).toBeLessThanOrEqual(pro.maxSignals);
    expect(pro.maxSignals).toBeLessThanOrEqual(whale.maxSignals);
    // cache TTL shrinks as the tier gets fresher data
    expect(free.cacheTtlSeconds).toBeGreaterThanOrEqual(pro.cacheTtlSeconds);
    expect(pro.cacheTtlSeconds).toBeGreaterThanOrEqual(whale.cacheTtlSeconds);
    // capability booleans never regress
    expect(Number(free.canAnalyze)).toBeLessThanOrEqual(Number(pro.canAnalyze));
    expect(Number(free.canBacktest)).toBeLessThanOrEqual(Number(whale.canBacktest));
    for (const cfg of [free, pro, whale]) {
      expect(cfg.requestsPerDay).toBeGreaterThan(0);
      expect(cfg.rateLimitPerMin).toBeGreaterThan(0);
      expect(cfg.cacheTtlSeconds).toBeGreaterThan(0);
    }
  });

  it("I-TIER-SET: isEndpointAllowed agrees with the configured endpoint set", () => {
    for (const tier of TIERS) {
      for (const endpoint of ENDPOINTS) {
        expect(isEndpointAllowed(tier as never, endpoint as never)).toBe(
          TIER_CONFIGS[tier].allowedEndpoints.has(endpoint as never),
        );
      }
    }
  });
});

describe("security primitives", () => {
  const ADDRESS = "0xAbC1234567890abcdef1234567890abcdef12345";

  it("I-SEC-OWNERSHIP: only a case-insensitive address match grants ownership; missing owner is treated as unowned", () => {
    const auth = { authorized: true as const, walletAddress: ADDRESS, apiKeyName: "k", apiKeyPrivate: "p" };
    expect(verifyOrderOwnership(auth, undefined)).toBe(true);
    expect(verifyOrderOwnership(auth, ADDRESS)).toBe(true);
    expect(verifyOrderOwnership(auth, ADDRESS.toLowerCase())).toBe(true);
    expect(verifyOrderOwnership(auth, ADDRESS.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(verifyOrderOwnership(auth, "0xDeadBeef00000000000000000000000000000001")).toBe(false);
  });

  it("I-SEC-AUTH: wallet header validation and server-key configuration gate the request", async () => {
    const savedName = process.env.SODEX_API_KEY_NAME;
    const savedPrivate = process.env.SODEX_API_KEY_PRIVATE;
    try {
      delete process.env.SODEX_API_KEY_NAME;
      delete process.env.SODEX_API_KEY_PRIVATE;
      const req = (headers: Record<string, string>) => new Request("http://localhost/api/orders", { headers });
      const missing = await requireTradingAuthorization(req({}));
      expect(missing).toBeInstanceOf(Response);
      expect((missing as Response).status).toBe(401);
      const malformed = await requireTradingAuthorization(req({ "x-wallet-address": "0x1234" }));
      expect((malformed as Response).status).toBe(401);
      const unconfigured = await requireTradingAuthorization(req({ "x-wallet-address": ADDRESS }));
      expect((unconfigured as Response).status).toBe(503);
      process.env.SODEX_API_KEY_NAME = "key-name";
      process.env.SODEX_API_KEY_PRIVATE = "key-private";
      const ok = await requireTradingAuthorization(req({ "x-wallet-address": ADDRESS }));
      expect(ok).toMatchObject({ authorized: true, walletAddress: ADDRESS, apiKeyName: "key-name" });
    } finally {
      if (savedName === undefined) delete process.env.SODEX_API_KEY_NAME;
      else process.env.SODEX_API_KEY_NAME = savedName;
      if (savedPrivate === undefined) delete process.env.SODEX_API_KEY_PRIVATE;
      else process.env.SODEX_API_KEY_PRIVATE = savedPrivate;
    }
  });

  it("I-IDEMPOTENCY: records are readable until their TTL expires, then reads return null", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const key = `order-${Math.random()}`;
      expect(readIdempotency(key)).toBeNull();
      markIdempotency(key, "pending");
      expect(readIdempotency(key)).toMatchObject({ status: "pending" });
      markIdempotency(key, "completed", { ok: true });
      expect(readIdempotency(key)).toMatchObject({ status: "completed", response: { ok: true } });
      vi.advanceTimersByTime(10 * 60_000 + 1);
      expect(readIdempotency(key)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("I-RATELIMIT: exactly `max` calls pass per window, the next is a 429 with Retry-After, and IPs are isolated", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const max = RATE_LIMITS.orders.max;
      const windowMs = RATE_LIMITS.orders.windowMs;
      const ip = `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
      const req = (addr = ip) => new Request("http://localhost/api/orders", { headers: { "x-forwarded-for": addr } });
      for (let i = 0; i < max; i++) expect(checkRateLimit(req(), "orders")).toBeNull();
      const limited = checkRateLimit(req(), "orders");
      expect(limited).toBeInstanceOf(Response);
      expect((limited as Response).status).toBe(429);
      const retryAfter = Number((limited as Response).headers.get("Retry-After"));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      // a different client has its own bucket
      expect(checkRateLimit(req("203.0.113.7"), "orders")).toBeNull();
      // window reset restores the bucket
      vi.advanceTimersByTime(windowMs + 1);
      expect(checkRateLimit(req(), "orders")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("I-CLIENT-IP: header precedence is x-forwarded-for (first value) > x-real-ip > cf-connecting-ip > unknown", () => {
    const req = (headers: Record<string, string>) => new Request("http://localhost/", { headers });
    expect(getClientIp(req({ "x-forwarded-for": " 1.2.3.4 , 5.6.7.8", "x-real-ip": "9.9.9.9" }))).toBe("1.2.3.4");
    expect(getClientIp(req({ "x-real-ip": "9.9.9.9", "cf-connecting-ip": "8.8.8.8" }))).toBe("9.9.9.9");
    expect(getClientIp(req({ "cf-connecting-ip": "8.8.8.8" }))).toBe("8.8.8.8");
    expect(getClientIp(req({}))).toBe("unknown");
  });
});
