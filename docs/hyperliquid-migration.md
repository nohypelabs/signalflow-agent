# Wave-4 data migration: Hyperliquid replaces SoDEX + SoSoValue

Date: 2026-12-03 · branch `wave3-hardening`

## Why

The dashboard's live data depended on two third-party services:

- **SoDEX** (`mainnet-gw.sodex.dev`) — klines, tickers, orderbook, recent trades, perps
  context, and authenticated trading. Required API keys and was the source of the
  "52 upstream calls before the first request" startup behaviour.
- **SoSoValue** (`openapi.sosovalue.com`) — ETF flows, macro events, BTC treasuries,
  news, index snapshots. Monthly-quota API key; the codebase already had quota-degraded
  fallbacks.

The deployment environment could not guarantee either service, but the
[Hyperliquid public info API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint)
is free, keyless, and covers all market data the signal engine needs (candles, L2 book,
trades, mark price, funding, open interest) plus read-only perp account state.
SoDEX/SoSoValue were replaced.

## What changed

| Concern | Before | After |
|---|---|---|
| Candles | SoDEX `/markets/{symbol}/klines` | `POST /info {"type":"candleSnapshot"}` → mapped to `SoDEXKline` (millisecond `t`, string o/h/l/c/v, `q = v × close`) |
| Tickers | SoDEX `/markets/tickers` | `metaAndAssetCtxs` + `allMids` → mapped to `SoDEXTicker` (symbols stay `v{BASE}_vUSDC` so UI/pair-map is unchanged) |
| Symbols | SoDEX `/markets/symbols` | supported pairs derived from `pair-map` + Hyperliquid universe |
| Orderbook | SoDEX orderbook | `{"type":"l2Book"}` → `OrderBook` |
| Recent trades | SoDEX trades | `{"type":"recentTrades"}` → `SoDEXTrade` (`B/A` → `BUY/SELL`) |
| Perps context | SoDEX perps tickers | `metaAndAssetCtxs` → funding rate, open interest, mark/oracle price |
| Perps positions / balance | SoDEX authenticated endpoints | `{"type":"clearinghouseState","user":address}` (read-only, public) |
| Trading (place/cancel) | SoDEX EIP-712 authenticated | **disabled** — throws a clear "live execution unavailable" error |
| Fundamentals (ETF/news/macro/treasuries/indices) | SoSoValue quota-bound client | **decommissioned** — local stubs, no network; engine dimensions and panels degrade to neutral via existing "no data" branches |
| Startup warm-up | ~52 SoDEX/SoSoValue calls | ~34 Hyperliquid calls, single host, cached per request window |

### Files

| File | Role |
|---|---|
| `src/lib/hyperliquid.ts` | New public-info client: timeout, TTL cache, concurrency cap (6), response-shape mappings, symbol alias `XAUT ↔ PAXG` (tokenised gold proxy) |
| `src/lib/sodex.ts` | Compatibility shim — same exported functions/types, delegated to Hyperliquid; trading functions disabled |
| `src/lib/sodex-perps.ts` | Same types; tickers/orderbook/positions from Hyperliquid; trading disabled |
| `src/lib/sosovalue.ts` | Decommissioned: keeps type contracts, all functions return typed empty/neutral data without network |
| `src/app/api/signals/route.ts` | Dropped SoSoValue fetch waves + direct Hyperliquid fetch; perps context via shim; dimensions use real mark/24h change; sources report `marketData: "hyperliquid"` |
| `src/app/api/signals/analyze/route.ts` | Same simplification for the single-coin analysis path |
| `src/lib/api-v1/data-fetcher.ts` | V1 public API signals/performance now Hyperliquid-backed, fundamentals neutral |
| `src/app/api/status/route.ts` | Reports Hyperliquid connectivity instead of SoDEX/SoSoValue |
| `scripts/e2e/mock-upstream.cjs` | E2E benchmark mock now serves Hyperliquid info shapes |

## Verification

- **Live smoke test (real Hyperliquid network, no mocks):** `/api/signals` returned
  10 signals with `sources.marketData="hyperliquid"`, 10 pairs of klines, 3 orderbooks,
  3 trade feeds, 10 perp contexts; `/api/market/tickers|klines`, `/api/orderbook`,
  `/api/status`, `/api/balance`, `/api/signals/analyze` all 200 with live data.
- **Tests:** 29 files / 385 passing + 1 expected-fail (documented thinking-framework gap).
  New: `tests/regression/hyperliquid-client.test.ts` (mapping + timeout/cache/concurrency
  invariants) and `tests/regression/hyperliquid-decommission.test.ts` (zero-network stubs).
- **Gate:** `bash scripts/gate.sh --full` green (typecheck, lint 0 errors, tests, build).
- **E2E benchmark (all upstreams mocked, fresh process per run):**
  `reports/perf/e2e-handler-hyperliquid.json` — see the final report for before/after.

## Known limits / follow-ups

1. **No fundamentals.** ETF flow, macro calendar, news sentiment, BTC treasuries and
   index cards now render their empty/degraded states; the engine's fundamental factor
   dimensions are neutral (50) instead of data-driven. Re-introducing them requires a new
   fundamentals provider, not Hyperliquid.
2. **No live trading.** Order placement/cancellation throws a descriptive error;
   read-only perp positions/balances for any EVM address still work (`clearinghouseState`).
3. **Hyperliquid public rate limits are IP-based.** The client caps concurrency at 6,
   caches candles for 10 s (window-aligned key), perp context/trade/book for 2–5 s per coin.
   A production deployment behind a shared IP should monitor 429s; the existing route
   result cache (5 min) already absorbs most repeat traffic.
4. **XAUT is proxied by PAXG** (Hyperliquid's tokenised gold). Ticker/pair names stay
   `XAUT` in the UI so the rest of the app is unchanged.
5. **Rollback:** `git revert` this commit (restores SoDEX/SoSoValue clients from history) —
   the shim architecture means no call-site changes are needed to revert.
