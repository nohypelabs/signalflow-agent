/**
 * Live-source invariants for historical fixes whose production code is still live.
 *
 * Why source-fact tests are legitimate here: the fixes are structural contracts
 * (cache headers, SSE honesty, layout guards, provider fallbacks) whose failure
 * mode is a regression *in the source shape* (e.g. a route losing `force-dynamic`,
 * a page reintroducing synthetic data). Each assertion names the historical commit
 * and the user-visible failure mode if the invariant is dropped.
 *
 * Files are resolved from this test file (never `process.cwd()`), so the suite runs
 * from any working directory. If a file was deleted by the deadcode workstream the
 * assertion is skipped cleanly (and the corresponding commit is reported as moot
 * in reports/bugs/coverage.json).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function abs(rel: string): string {
  return join(ROOT, rel);
}

/** Returns file text, or null when the file was deleted (skip cleanly). */
function optional(rel: string): string | null {
  return existsSync(abs(rel)) ? readFileSync(abs(rel), 'utf8') : null;
}

function must(rel: string): string {
  const text = optional(rel);
  expect(text, `${rel} must exist (live production path for a covered historical fix)`).not.toBeNull();
  return text as string;
}

function walkFiles(relDir: string, extensions: string[]): string[] {
  const dir = abs(relDir);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkFiles(rel, extensions));
    else if (extensions.some((ext) => entry.name.endsWith(ext))) out.push(rel);
  }
  return out;
}

function liveSources(extensions = ['.ts', '.tsx']): string[] {
  return walkFiles('src', extensions);
}

function scanFiles(files: string[], pattern: RegExp): Array<{ file: string; match: string }> {
  const hits: Array<{ file: string; match: string }> = [];
  for (const file of files) {
    const text = optional(file);
    if (!text) continue;
    const match = text.match(pattern);
    if (match) hits.push({ file, match: match[0] });
  }
  return hits;
}

const ROUTE_FILES = walkFiles('src/app/api', ['.ts']).filter((file) =>
  /(^|\/)route\.ts$/.test(file),
);

describe('API cache contract — 1894f7f (stale data / double-refresh bug)', () => {
  it('every route handler is force-dynamic and every response path is explicitly uncacheable', () => {
    expect(ROUTE_FILES.length).toBeGreaterThanOrEqual(40);
    const missingDynamic = ROUTE_FILES.filter((file) => {
      const text = optional(file) ?? '';
      return !/export const dynamic = "force-dynamic"/.test(text);
    });
    // Failure mode (1894f7f): Next/Vercel statically caches a route and the browser
    // serves stale signals/balances for one extra refresh.
    expect(missingDynamic).toEqual([]);

    const allowedNoCacheMarkers =
      /jsonNoCache|apiSuccess|apiError|buildTierResponse|v1ApiError|Cache-Control/;
    const withoutNoCache = ROUTE_FILES.filter((file) => {
      const text = optional(file) ?? '';
      // POST-only webhooks are not browser-cacheable GET endpoints; they only
      // need force-dynamic (checked above).
      const isPostOnlyWebhook = /webhooks\//.test(file) && !/export async function GET/.test(text);
      return !isPostOnlyWebhook && !allowedNoCacheMarkers.test(text);
    });
    expect(withoutNoCache).toEqual([]);

    const revalidateHits = scanFiles(ROUTE_FILES, /export const revalidate\s*=\s*\d+/);
    expect(revalidateHits).toEqual([]);
  });

  it('service worker is self-unregistering with no cache-first fetch handler', () => {
    const sw = must('public/sw.js');
    // Failure mode (1894f7f): cache-first SW intercepts GETs and serves stale HTML/API.
    expect(sw).toContain('self.registration.unregister()');
    expect(sw).toContain('caches.delete');
    expect(sw).not.toMatch(/caches\.match\(/);
    expect(sw).not.toMatch(/cache\.addAll|fetch\s*event|addEventListener\("fetch"/);
  });

  it('root layout mounts the cache buster + service-worker cleanup', () => {
    const layout = must('src/app/layout.tsx');
    expect(layout).toContain('CacheBuster');
    expect(layout).toContain('ServiceWorkerCleanup');
    expect(layout).toMatch(/<ServiceWorkerCleanup\s*\/>/);
    expect(layout).toMatch(/<CacheBuster\s*\/>/);
  });
});

describe('No fabricated data in production UI — 665aaf2 / 1894f7f', () => {
  it('mock-data module stays deleted and nothing imports it', () => {
    expect(existsSync(abs('src/lib/mock-data.ts'))).toBe(false);
    const imports = scanFiles(liveSources(), /from ["'][^"']*mock-data["']/);
    expect(imports).toEqual([]);
  });

  it('signal log route contains no hardcoded simulated-signal strings', () => {
    const route = must('src/app/api/signal-log/route.ts');
    // Failure mode (665aaf2): the feed invents analysis ("Confluence score: 68/100")
    // instead of reporting real upstream data.
    for (const fake of [
      'EMA20 > EMA50',
      'Confluence score:',
      'delta +$4.2M',
      'Trade setup: trend_continuation',
      'Quality: raw 72%',
      'ORDER_FLOW: Buy pressure',
    ]) {
      expect(route).not.toContain(fake);
    }
    expect(route).toContain('/api/market/tickers');
    expect(route).toContain('/api/orders');
    expect(route).toContain('/api/signals');
  });

  it('signal-history page does not synthesize fake historical signals — fixed 2026-12-03', () => {
    // Failure mode (1894f7f / 665aaf2): a production page mixed live signals with
    // 50 Math.random()-generated "historical" signals, fabricating win-rate/PnL.
    // Fixed in wave3: page now reads only live engine signals + locally recorded,
    // resolved history from localStorage; stats cover resolved records only.
    const page = must('src/components/SignalHistoryPage.tsx');
    expect(page).not.toMatch(/Math\.random\(\)/);
    expect(page).not.toMatch(/Generate synthetic historical signals|Generate mock signal history/);
    expect(page).toContain('signalflow_signal_history');
  });
});

describe('Signal log SSE derives from real routes — fdd429d / 665aaf2 / 113', () => {
  it('maps HOLD to NO TRADE and sorts the actionable board by confidence', () => {
    const route = must('src/app/api/signal-log/route.ts');
    // Failure mode (113): board shows HOLD as an actionable trade / unordered list.
    expect(route).toMatch(/action === "HOLD"\) return "NO TRADE"/);
    expect(route).toMatch(/sort\(\(a, b\) => b\.confidence - a\.confidence\)/);
    expect(route).toContain('Confluence V3');
  });
});

describe('Signals page composition — 099 (duplicate hero)', () => {
  it('renders summary cards once and never re-mounts the top-signal hero', () => {
    const page = must('src/components/SignalsPage.tsx');
    const summaryMounts = page.match(/<SignalSummaryCards/g) ?? [];
    expect(summaryMounts).toHaveLength(1);
    expect(page).not.toContain('TopSignalHighlight');
    // The top bar is the single live TopSignalHighlight mount.
    const allMounts = scanFiles(liveSources(['.tsx']), /<TopSignalHighlight/g);
    expect(allMounts).toHaveLength(1);
    expect(allMounts[0].file).toContain('TopBar');
  });
});

describe('Trading chart safety + engine execution parity — 009/010/018/028/029/055/069/078', () => {
  it('validates, dedupes and sorts candles before rendering', () => {
    const chart = must('src/components/TradingChart.tsx');
    // Failure mode (009/010): invalid/duplicate/unsorted candles crash the chart.
    expect(chart).toContain('function isValidCandle');
    expect(chart).toContain('function normalizeKlines');
    expect(chart).toMatch(/filter\(isValidCandle\)/);
    expect(chart).toMatch(/const sortedCandles = \[\.\.\.candles\]\.sort\(\(a, b\) => \(a\.time as number\) - \(b\.time as number\)\)/);
    expect(chart).toMatch(/candleRef\.current\.setData\(sortedCandles\)/);
  });

  it('guards price-line values against NaN/null (ensureNotNull crash)', () => {
    const chart = must('src/components/TradingChart.tsx');
    // Failure mode (078): lightweight-charts throws on NaN entry/TP/SL price lines.
    const finiteGuards = chart.match(/Number\.isFinite\(ex\.(entry|takeProfit|stopLoss)\)/g) ?? [];
    expect(finiteGuards).toHaveLength(3);
  });

  it('fullscreen uses the native Fullscreen API and syncs on Esc', () => {
    const chart = must('src/components/TradingChart.tsx');
    // Failure mode (028/069): CSS-only fullscreen leaves browser chrome visible and
    // Esc exits without resetting chart state/resize observer.
    expect(chart).toContain('requestFullscreen');
    expect(chart).toContain('exitFullscreen');
    expect(chart).toContain('"fullscreenchange"');
    expect(chart).toMatch(/e\.key === "Escape"/);
    expect(chart).toContain('ResizeObserver');
  });

  it('chart re-fetches when the parent changes pair and prefers live ticker price — 026 / 004', () => {
    const chart = must('src/components/TradingChart.tsx');
    // Failure mode (026): switching to a non-hardcoded pair keeps the previous
    // candles because the fetch effect is not keyed on the derived symbol.
    expect(chart).toMatch(/const sodexSymbol = pair \? `v\$\{pair\.split\("\/"\)\[0\]\}_vUSDC` : ""/);
    expect(chart).toMatch(/\}, \[sodexSymbol, tf\]\)/);
    // Failure mode (004): chart ends at the stale kline close instead of the live
    // ticker last price.
    expect(chart).toMatch(/const currentTicker = tickerMap\?\.get\(sodexSymbol\)/);
    expect(chart).toContain('currentPrice');
  });

  it('chart lives inside an explicit-height wrapper (trading page collapse bug)', () => {
    const page = must('src/components/SignalsPage.tsx');
    // Failure mode (018/019): flex-1 chart without a sized parent renders 0px tall.
    expect(page).toMatch(/signal-evidence-chart h-\[\d+px\]/);
    expect(page).toMatch(/<TradingChart/);
  });

  it('live components never hardcode a 5% execution bracket (engine ATR levels instead)', () => {
    // Failure mode (055/57ef6d2): TP/SL cards show entry ± 5% instead of the
    // engine's volatility-adjusted execution plan.
    const hardcoded = scanFiles(liveSources(['.tsx', '.ts']), /takeProfit\s*[:=][^\n]*(?:1\.05|0\.95)\b/);
    expect(hardcoded).toEqual([]);
    const chart = must('src/components/TradingChart.tsx');
    expect(chart).toMatch(/latestSignal[\s\S]{0,200}execution/);
    expect(chart).toContain('createPriceLine');
  });
});

describe('Layout overflow guards — 087 / 091 / 190', () => {
  it('html/body clamp horizontal overflow and shells scroll internally', () => {
    const css = must('src/app/globals.css');
    // Failure mode (091): one wide table/panel makes the whole app scroll sideways.
    expect(css).toMatch(/html\s*\{[^}]*overflow-x:\s*hidden/);
    expect(css).toMatch(/body\s*\{[^}]*overflow-x:\s*hidden/);
    const shell = must('src/components/layout/AppShell.tsx');
    expect(shell).toContain('overflow-x-hidden');
    const grid = must('src/components/dashboard/DashboardGridLayout.tsx');
    // Failure mode (087): dashboard grid bleeds past the viewport.
    expect(grid).toMatch(/className="dashboard-grid relative w-full overflow-x-hidden"/);
  });
});

describe('Signals localStorage SWR cache — 106', () => {
  it('keeps a namespaced cache with initialData + revalidate, never clears whole storage', () => {
    const hook = must('src/lib/hooks/useSignals.ts');
    // Failure mode (106): reload under slow network blocks on network (no cached
    // render), or a cache-buster wipes unrelated user data with localStorage.clear().
    expect(hook).toContain('SIGNALS_CACHE_KEY_PREFIX');
    expect(hook).toContain('getLocalSignalsCache');
    expect(hook).toContain('setLocalSignalsCache');
    expect(hook).toMatch(/initialData:\s*\(\)\s*=>\s*getLocalSignalsCache\(storageKey\)/);
    expect(hook).not.toContain('localStorage.clear()');
  });
});

describe('Matched-pair fallback for hero/dimensions — 001167e / 7bb689f / 6eebb75', () => {
  it('provider falls back from AI → selected → matched live signal (never WAITING)', () => {
    const provider = must('src/lib/dashboard/SignalProvider.tsx');
    // Failure mode (115): non-BTC pairs render WAITING because displaySignal only
    // accepts an exact pair match.
    expect(provider).toContain('matchedLiveSignal');
    expect(provider).toMatch(/normalizePair\(/);
    expect(provider).toMatch(/displaySignal = pairScopedAiSignal \?\? pairScopedSelectedSignal \?\? matchedLiveSignal/);
    expect(provider).toMatch(/signalsData\.dimensions\[coin\]/);
  });

  it('dashboard grid falls back to the first live signal when the pair is unmatched', () => {
    const grid = must('src/components/dashboard/DashboardGridLayout.tsx');
    // Failure mode (109): selected pair has no exact signal → hero empty.
    expect(grid).toMatch(/d\.liveSignals\.find\(/);
    expect(grid).toMatch(/\?\?\s*d\.liveSignals\[0\]\s*\?\?\s*null/);
    expect(grid).toMatch(/const activeSignal = d\.displaySignal \?\? pairSignal/);
  });

  it('route builds dimensions/overall/weights/capped for every emitted pair', () => {
    const route = must('src/app/api/signals/route.ts');
    // Failure mode (111): only BTC/ETH got dimension bars; other pairs looked dead.
    expect(route).toMatch(/for \(const signal of signals\) \{/);
    expect(route).toContain('dimensionsMap[coin] = dims');
    expect(route).toContain('overallMap[coin] = weighted.overall');
    expect(route).toContain('weightsMap[coin] = weighted.weights');
    expect(route).toContain('cappedMap[coin] = weighted.capped');
  });
});

describe('HOLD rendering + removed N/A execute path — 1ffff645 / 113', () => {
  it('HOLD has a first-class label everywhere and no N/A execute flow exists', () => {
    const badge = must('src/components/signals/SignalTypeBadge.tsx');
    // Failure mode (1ffff645): HOLD signal shows "N/A" instead of a trade label.
    expect(badge).toContain('HOLD: hold');
    const tradingPage = optional('src/app/(dashboard)/trading/page.tsx') ?? '';
    if (tradingPage) {
      // The old execute-button N/A path was removed with the trading page (redirect).
      expect(tradingPage).toContain('redirect("/signals")');
    }
    const route = must('src/app/api/signal-log/route.ts');
    expect(route).toMatch(/action === "HOLD"\) return "NO TRADE"/);
  });
});

describe('Wallet stack replacement invariants — 001 / 047 / 048 / 080 / 081', () => {
  it('connect/disconnect delegate to RainbowKit + wagmi with no custom auto-connect', () => {
    const walletConfig = optional('src/lib/wallet-config.ts');
    if (!walletConfig) return; // wallet stack removed in a future refactor
    // Failure mode (047): a custom reconnect path silently reconnects the last
    // wallet and bypasses the picker, making wallet switching impossible.
    expect(walletConfig).not.toContain('reconnectOnMount');
    expect(walletConfig).not.toContain('autoConnect');
    const button = optional('src/components/WalletButton.tsx') ?? '';
    expect(button).toContain('ConnectButton.Custom');
    expect(button).toContain('openConnectModal');
    const provider = optional('src/lib/dashboard/WalletProvider.tsx') ?? '';
    expect(provider).toContain('useDisconnect');
  });
});

describe('Misc live replacements for fixed UI bugs', () => {
  it('manual generate logs real pipeline progress, not fabricated lines — 060/092', () => {
    const route = must('src/app/api/signals/analyze/route.ts');
    // Failure mode (060): the generate modal shows invented logs that never match
    // what the engine actually did; live logs must come from the real pipeline.
    expect(route).toContain('signal-log-bus');
    expect(route).toContain('Manual generate started for');
    expect(route).toContain('Market data loaded for');
    expect(route).toContain('Microstructure loaded for');
  });

  it('layer breakdown renders the real engine factor scores — 073', () => {
    const layer = must('src/components/dashboard/LayerBreakdown.tsx');
    // Failure mode (073): breakdown shows placeholder factor rows instead of the
    // actual signal.factors scores/weights.
    expect(layer).toMatch(/const factors = signal\?\.factors \?\? \[\]/);
    expect(layer).toMatch(/f\.name\.replaceAll\("_", " "\)/);
    expect(layer).toMatch(/score: Math\.round\(f\.score\)/);
  });

  it('settings labels SoDEX as Mainnet, not Testnet — 003', () => {
    const settings = must('src/components/SettingsPage.tsx');
    // Failure mode (003): KPI/settings claim Testnet while trading mainnet.
    expect(settings).toMatch(/label: "SoDEX Network", value: "Mainnet"/);
  });

  it('footer declares Buildathon Wave 3 and sidebar uses the rounded neumorphic control — 093', () => {
    const shell = must('src/components/layout/AppShell.tsx');
    expect(shell).toContain('SoSoValue Buildathon Wave 3 — 2026');
    const sidebar = must('src/components/layout/Sidebar.tsx');
    expect(sidebar).toContain('rounded-[35px]');
  });

  it('layer breakdown card stays overflow-hidden with a glass surface — 114/093', () => {
    const layer = must('src/components/dashboard/LayerBreakdown.tsx');
    // Failure mode (114): expanded breakdown overlaps following dashboard cards.
    expect(layer).toContain('overflow-hidden');
    expect(layer).toContain('variant="glass"');
  });

  it('SVG filter primitives use React camelCase attributes (no console warnings) — 23084bc', () => {
    const kebab = scanFiles(liveSources(['.tsx']), /\b(flood-color|flood-opacity|std-deviation|stop-color|stop-opacity)=/);
    // Failure mode (23084bc): kebab-case SVG attributes are dropped by React and
    // log warnings; the shadow/noise effect silently disappears.
    expect(kebab).toEqual([]);
    const gauge = must('src/components/ui/SpeedometerGauge.tsx');
    expect(gauge).toContain('feDropShadow');
    expect(gauge).toContain('floodColor');
    expect(gauge).toContain('floodOpacity');
    expect(gauge).toContain('stdDeviation');
  });

  it('background canvas clamps particle positions to the viewport — 090', () => {
    const background = must('src/components/dashboard/SignalNetworkBackground.tsx');
    // Failure mode (090): orbiting nodes escape the hero and cause visual clipping.
    const clamps = background.match(/THREE\.MathUtils\.clamp\(positions\[/g) ?? [];
    expect(clamps.length).toBeGreaterThanOrEqual(3);
  });

  it('paper trading recomputes unrealized PnL on every tick and folds it into the balance — 023', () => {
    const hook = must('src/lib/hooks/usePaperTrading.ts');
    // Failure mode (023): Unrealized PnL stays frozen at 0 until position close.
    expect(hook).toMatch(/const currentPnl = calculatePnl\(trade, price\)\.pnl/);
    expect(hook).toMatch(/currentPnl,\s*\n\s*maxPnl: Math\.max\(trade\.maxPnl, currentPnl\)/);
    expect(hook).toMatch(/const total = initialBalance \+ closedTradesPnl \+ unrealizedPnl/);
  });

  it('performance page reads dashboard context when rendered standalone — 101', () => {
    const page = must('src/components/PerformancePage.tsx');
    // Failure mode (101): /performance renders empty outside the dashboard page.
    expect(page).toContain('useDashboard()');
    expect(page).toMatch(/props\.signalHistory \?\? d\.history/);
  });

  it('provider state objects are memoized — 110', () => {
    const market = must('src/lib/dashboard/MarketProvider.tsx');
    const signal = must('src/lib/dashboard/SignalProvider.tsx');
    // Failure mode (110): new object identity each render re-renders whole dashboard.
    expect(market).toMatch(/return useMemo\(\(\) => \(\{/);
    expect(signal).toMatch(/return useMemo\(\(\) => \(\{/);
  });

  it('performance route fetches coins in parallel — 096', () => {
    const route = must('src/app/api/performance/route.ts');
    // Failure mode (096): sequential per-coin fetches make /performance slow.
    expect(route).toMatch(/await Promise\.all\(/);
  });

  it('speedometer settles with a bounded easing animation — 107', () => {
    const gauge = must('src/components/ui/SpeedometerGauge.tsx');
    // Failure mode (107): needle snaps to the score (no readable transition) or
    // sweeps forever instead of settling.
    expect(gauge).toContain('const duration = 1200');
    expect(gauge).toContain('requestAnimationFrame');
  });

  it('product tour targets are mounted in stable wrappers — 102', () => {
    const tours = must('src/lib/tours.ts');
    const targets = Array.from(tours.matchAll(/target:\s*"([^"]+)"/g)).map((m) => m[1]);
    expect(targets.length).toBe(19);
    const mounts = new Set<string>();
    for (const file of liveSources(['.tsx'])) {
      const text = optional(file) ?? '';
      for (const m of text.matchAll(/data-tour="([^"]+)"/g)) mounts.add(m[1]);
    }
    const missing = targets.filter((target) => target !== 'signals-tab' && !mounts.has(target));
    // Failure mode (102): a tour target mounts conditionally → spotlight collapses
    // to a zero-size box or points at nothing.
    expect(missing).toEqual([]);
    const productTour = must('src/components/layout/ProductTour.tsx');
    expect(productTour).toContain('current.target === "signals-tab"');
    const settings = must('src/components/SettingsPage.tsx');
    expect(settings).toContain('data-tour="settings-profile"');
  });

  it('next.config keeps dev-only import optimization + LAN HMR origins — 054', () => {
    const config = must('next.config.ts');
    // Failure mode (054): slow dev compiles / LAN HMR blocked by Next 16 defaults.
    expect(config).toContain('allowedDevOrigins');
    expect(config).toContain('optimizePackageImports');
    expect(config).toContain("'lucide-react'");
  });

  it('manual generate route runs the fused V3 engine and keeps a fast includeAI=false path — 065/068/077', () => {
    const route = must('src/app/api/signals/analyze/route.ts');
    // Failure mode (077): AI analyst path drifts from the fused backend engine.
    expect(route).toContain('generateSignalsV2');
    expect(route).toContain('applyConfluenceStrategyPolicy');
    // Failure mode (068): manual generate always waits for the slow AI call.
    expect(route).toContain('const includeAI = body.includeAI !== false');
    expect(route).toContain('if (!includeAI)');
    // Failure mode (072): internal error text leaks to the client.
    expect(route).toContain('Signal analysis failed. Please try again.');
  });

  it('signals page lazy-loads the chart and welcome CTA enters /dashboard — 098/061', () => {
    const page = must('src/components/SignalsPage.tsx');
    // Failure mode (098): chart bundle bloats first paint on /signals.
    expect(page).toContain('dynamic(() => import("./TradingChart")');
    const welcome = must('src/components/layout/WelcomeExperience.tsx');
    expect(welcome).toContain('href="/dashboard"');
    const dashboardLayout = optional('src/app/(dashboard)/layout.tsx') ?? '';
    expect(dashboardLayout).not.toContain('ServiceWorkerCleanup');
  });
});

describe('Removed production paths stay removed (moot historical fixes)', () => {
  // These historical fixes lived in code deleted by the wave-3 deadcode workstream
  // (reports/deadcode/deleted-manifest.json). The invariant is that the removed
  // paths do not silently reappear without their regression tests being restored.
  const removed = [
    'src/components/TradingPageContent.tsx',
    'src/components/OrderbookDepth.tsx',
    'src/components/PortfolioChart.tsx',
    'src/components/KPICards.tsx',
    'src/components/StrategyConfig.tsx',
    'src/components/StrategySelectionModal.tsx',
    'src/components/TraderTypeModal.tsx',
    'src/components/OrderForm.tsx',
    'src/components/FuturesFundingPanel.tsx',
    'src/components/PortfolioPage.tsx',
    'src/components/PaperTradingStats.tsx',
    'src/components/PriceHeatmap.tsx',
    'src/components/DocsPage.tsx',
    'src/components/JournalEditor.tsx',
    'src/components/JournalEntryCard.tsx',
    'src/components/JournalPage.tsx',
    'src/components/dashboard/command-center/SignalFlowCommandCenter.tsx',
    'src/lib/hooks/useWallet.ts',
    'src/lib/hooks/useWalletAutoReconnect.ts',
    'src/lib/hooks/useDashboardMetrics.ts',
    'src/components/layout/FlowBackground.tsx',
    'src/components/layout/MobileBottomNav.tsx',
    'src/components/layout/DashboardIntroGate.tsx',
    'src/lib/mock-data.ts',
  ];

  it('deleted paths are absent and not resurrected through stale imports', () => {
    const present = removed.filter((path) => existsSync(abs(path)));
    expect(present, 'deleted production paths must stay deleted (see deleted-manifest.json)').toEqual([]);
  });
});
