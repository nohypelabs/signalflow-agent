# Dead-code workstream — SUMMARY (wave3-hardening)

Owner: `deadcode` (task-2). Branch: `wave3-hardening`. Repo: `dashboard/`. Date: 2026-12-03.
Goal: prove which files/exports are unreachable from the Next.js app surface, delete what is provably safe, and report the honest deletable ceiling vs the "delete half the codebase" target.

## 1. Method

- **Reachability analyzer** (`scripts/deadcode-analyze.mjs`, TypeScript compiler API 5.9.3): builds the module graph from all 65 `src/app/**` framework entrypoints (42 `route.ts`, 18 `page.tsx`, 2 `layout.tsx`, `providers.tsx`, `template.tsx`, `loading.tsx`), resolving static imports/re-exports, `import()` / `require()`, `import type(...)`, the `@/*` path alias, CSS imports, and type-only edges separately. Output: `reports/deadcode/inventory.json`.
- **Independent verifier + batch planner** (`scripts/deadcode-verify.mjs`): re-hashes every candidate, greps the whole repo (independent of the TS program) for module specifiers resolving to it and for filename literals from live files/tests/scripts/configs, proves every importer is itself in the dead set, refuses `src/app|public|prisma` paths, then emits a dependency-ordered batch plan (importers before imported, ≤15 files/batch). Output: `reports/deadcode/verify.json`.
- **Backed-up deletion** (`scripts/deadcode-delete.mjs`): copies each file to `.ci/deadcode-backup/<ts>/files/<path>.bak` (gitignored; `.bak` so lint does not scan copies) **before** deleting; refuses hash-changed/held files; `--next` always deletes the first batch of the freshest plan; `--restore <ts>` restores a batch and corrects the manifest. Output: `reports/deadcode/deleted-manifest.json`.
- **Per-batch gate attribution** (`scripts/deadcode-gate-report.mjs`): mechanically classifies each `gate.sh` log into tsc errors by area, lint errors per file, failing test files, and deleted-path mentions, producing a `SRC-CLEAN`/`SRC-DIRTY` verdict. Batch loop: `scripts/deadcode-run-batches.sh`.
- **Final independent check** (`scripts/deadcode-final-check.mjs`) → `reports/deadcode/final-verification.json`: disk absence, repo-wide grep (runtime-import vs mention vs docs vs config), fresh reachability, LOC accounting.

Commands (reproducible):
```bash
node scripts/deadcode-analyze.mjs                                    # inventory + unused exports + duplicates (compiler findReferences)
node scripts/deadcode-verify.mjs                                     # re-scan + proof + batch plan (run immediately before each batch)
node scripts/deadcode-delete.mjs --next                              # delete next dependency-safe batch (backed up)
node scripts/deadcode-delete.mjs --restore <backup-timestamp>        # restore a batch from .ci backups
bash scripts/gate.sh                                                 # fast gate after every batch
node scripts/deadcode-gate-report.mjs <gate-log> --up-to <batch>     # mechanical attribution
node scripts/deadcode-final-check.mjs                                # end-state independent verification
```

## 2. Results

Baseline (reports/README.md, re-measured): **310 `src/**/*.ts(x)` files / 48,509 lines**. Framework entrypoints under `src/app`: **65** (never deleted).

| Metric | Before | After | Delta |
|---|---|---|---|
| `src/` .ts/.tsx files | 310 | **217** | **-93 (30%)** |
| `src/` .ts/.tsx lines (measured) | 48,509 | **29816** | **-18693 (38.54%)** |
| Deleted LOC (authoritative: `wc -l` at deletion time) | — | **19059** | **39.29% of baseline** |
| Framework entrypoints | 65 | 65 | untouched |
| Remaining files | — | 208 reachable (143 app-reachable + 65 entrypoints) + 9 type-only + 0 unreachable | fully accounted for |
| Unreachable files left | 90 | **0** | |
| Deletion candidates left | 90 | **0** | |

Line-accounting note: the measured delta (18693 lines) differs from the 19059 deleted lines by **+366 net lines added by concurrent refactors** (perf stream behaviour-preserving refactor + the Lead's live-bug fix). Both numbers are stated side by side: authoritative deleted lines **19059 (39.29%)**, measured net src delta **18693 (38.54%)**. The **19059 lines = 39.29%** figure is measured at deletion time and is the authoritative deletion number.

Deleted by area: **70 components / 16765 lines**, **22 lib modules / 2294 lines**.
Git status: the first 30 files / 11750 lines are already committed by the Lead in `a8026a1`; the remaining **63 files / 7309 lines are pending** in the working tree (Lead owns git).

## 3. Deletion batches (all files)

### Batch 1 — 15 files / 7951 lines

| LOC | file |
|---:|---|
| 1807 | `src/components/DocsPage.tsx` |
| 792 | `src/components/StrategyConfig.tsx` |
| 780 | `src/components/PortfolioPage.tsx` |
| 680 | `src/components/TradingPageContent.tsx` |
| 613 | `src/components/dashboard/SignalFlowTransparencyDashboard.tsx` |
| 421 | `src/components/TradeForm.tsx` |
| 404 | `src/components/PortfolioChart.tsx` |
| 375 | `src/components/KPICards.tsx` |
| 341 | `src/components/AlertPanel.tsx` |
| 341 | `src/components/layout/WalletDropdown.tsx` |
| 329 | `src/components/StrategySelectionModal.tsx` |
| 297 | `src/components/layout/FlowBackground.tsx` |
| 275 | `src/components/MacroEventHistory.tsx` |
| 248 | `src/components/NewsSentimentDashboard.tsx` |
| 248 | `src/components/signals/AccuracyDashboard.tsx` |

### Batch 2 — 15 files / 3799 lines

| LOC | file |
|---:|---|
| 473 | `src/components/OrderForm.tsx` |
| 432 | `src/components/FuturesFundingPanel.tsx` |
| 294 | `src/lib/strategy/accuracy-tracker.ts` |
| 287 | `src/components/PaperTradingStats.tsx` |
| 244 | `src/components/JournalPage.tsx` |
| 238 | `src/components/TraderTypeModal.tsx` |
| 231 | `src/components/dashboard/MarketPressureCard.tsx` |
| 222 | `src/components/OrderbookDepth.tsx` |
| 205 | `src/components/SignalHistoryPanel.tsx` |
| 205 | `src/components/TypeSwitcher.tsx` |
| 204 | `src/components/MacroCalendar.tsx` |
| 203 | `src/components/ETFFlowChart.tsx` |
| 195 | `src/components/MacroSurprise.tsx` |
| 183 | `src/components/PriceHeatmap.tsx` |
| 183 | `src/components/ui/motion.tsx` |

### Batch 3 — 15 files / 2499 lines

| LOC | file |
|---:|---|
| 267 | `src/components/JournalEditor.tsx` |
| 234 | `src/components/JournalEntryCard.tsx` |
| 178 | `src/components/RecentTrades.tsx` |
| 172 | `src/components/CompanyProfileCard.tsx` |
| 171 | `src/components/OrderBookAggregation.tsx` |
| 170 | `src/components/dashboard/CurrentDecisionPanel.tsx` |
| 167 | `src/components/SignalList.tsx` |
| 164 | `src/components/dashboard/SignalReliabilityCard.tsx` |
| 150 | `src/lib/hooks/useJournal.ts` |
| 145 | `src/components/dashboard/ExecutionReadinessCard.tsx` |
| 144 | `src/components/dashboard/SignalFlowRail.tsx` |
| 136 | `src/components/ScreenerTable.tsx` |
| 135 | `src/components/OpenOrders.tsx` |
| 133 | `src/components/dashboard/MarketBreadthCard.tsx` |
| 133 | `src/lib/hooks/useWallet.ts` |

### Batch 4 — 15 files / 1571 lines

| LOC | file |
|---:|---|
| 127 | `src/lib/hooks/useWalletAutoReconnect.ts` |
| 126 | `src/components/CorrelationMatrix.tsx` |
| 124 | `src/components/StrategySwitcher.tsx` |
| 120 | `src/components/ui/Polish.tsx` |
| 116 | `src/components/AnalyticsDashboard.tsx` |
| 116 | `src/lib/hooks/useDashboardMetrics.ts` |
| 114 | `src/components/signals/LiveOrderbookRow.tsx` |
| 107 | `src/components/PaperCapitalSetup.tsx` |
| 103 | `src/components/dashboard/SignalThesisLayer.tsx` |
| 100 | `src/components/dashboard/EvidenceFlow.tsx` |
| 93 | `src/components/ui/ErrorBoundary.tsx` |
| 88 | `src/components/dashboard/SignalStream.tsx` |
| 85 | `src/components/RecentTradesList.tsx` |
| 84 | `src/lib/eip712.ts` |
| 68 | `src/lib/hooks/useScreener.ts` |

### Batch 5 — 15 files / 1931 lines

| LOC | file |
|---:|---|
| 371 | `src/components/AISignalGenerator.tsx` |
| 272 | `src/components/EquityCurve.tsx` |
| 245 | `src/components/AIReasoning.tsx` |
| 237 | `src/components/RiskMetrics.tsx` |
| 205 | `src/components/DrawdownChart.tsx` |
| 125 | `src/lib/hooks/useLiveOrderbook.ts` |
| 67 | `src/components/PerpsPositions.tsx` |
| 66 | `src/components/ui/ChartErrorBoundary.tsx` |
| 59 | `src/lib/hooks/useAISignal.ts` |
| 53 | `src/components/TradeProfileBar.tsx` |
| 49 | `src/components/layout/MobileBottomNav.tsx` |
| 47 | `src/components/layout/FavoriteTickerBar.tsx` |
| 47 | `src/lib/hooks/useRecentTrades.ts` |
| 44 | `src/components/MarketOverviewPage.tsx` |
| 44 | `src/lib/hooks/useCorrelation.ts` |

### Batch 6 — 15 files / 958 lines

| LOC | file |
|---:|---|
| 361 | `src/lib/utils/analytics.ts` |
| 127 | `src/lib/hooks/useFavoriteTickers.ts` |
| 60 | `src/components/ui/ConfidenceGauge.tsx` |
| 56 | `src/lib/hooks/useSodexPerpsPositions.ts` |
| 40 | `src/components/HighLowRange.tsx` |
| 39 | `src/components/layout/WelcomeMotionBackground.tsx` |
| 38 | `src/lib/hooks/useMarketaux.ts` |
| 36 | `src/lib/utils/risk.ts` |
| 35 | `src/components/shared/SectionCard.tsx` |
| 35 | `src/components/SpreadIndicator.tsx` |
| 32 | `src/components/layout/DashboardIntroGate.tsx` |
| 32 | `src/lib/types/journal.ts` |
| 31 | `src/lib/hooks/useETFFlow.ts` |
| 21 | `src/lib/api/correlation.ts` |
| 15 | `src/lib/api/recent-trades.ts` |

### Batch 7 — 1 files / 32 lines

| LOC | file |
|---:|---|
| 32 | `src/lib/utils/format.ts` |

### Batch 8 — 1 files / 298 lines

| LOC | file |
|---:|---|
| 298 | `src/lib/api/dashboard-metrics.ts` |

### Batch 9 — 1 files / 20 lines

| LOC | file |
|---:|---|
| 20 | `src/components/ui/PageHeader.tsx` |

## 4. Verification gates per batch

Protocol: fresh verifier re-scan immediately before each batch; `bash scripts/gate.sh` after; mechanical attribution. The shared gate was red mid-flight from other streams' WIP files, so the Lead approved a **scoped-gate protocol**: a batch passes only if (a) zero `src/` tsc errors, (b) zero `src/` lint errors, (c) zero deleted-path mentions in all output, (d) zero tests failing due to deleted code.

| Batch | Files/LOC | tsc src errors | lint src errors | deleted-path mentions | attribution |
|---|---|---|---|---|---|
| 1 | 15 / 7951 | 0 | 0 | 0 | SRC-CLEAN |
| 2 | 15 / 3799 | 0 | 0 | 0 | SRC-CLEAN (gate run at the time: tsc errors all in `tests/`, lint errors both non-`src/`, tests passed; log later overwritten by the batch loop — recovered report `gate-attribution-batch2-recovered.json`) |
| 3 | 15 / 2499 | 0 | 0 | 0 | SRC-CLEAN |
| 4 | 15 / 1571 | 0 | 0 | 0 | SRC-CLEAN |
| 5 | 15 / 1931 | 0 | 0 | 0 | SRC-CLEAN |
| 6 | 15 / 958 | 0 | 0 | 0 | SRC-CLEAN |
| 7 | 1 / 32 | 0 | 0 | 0 | SRC-CLEAN |
| 8 | 1 / 298 | 0 | 0 | 0 | SRC-CLEAN |
| 9 | 1 / 20 | 0 | 0 | 0 | SRC-CLEAN |
| **Final state** | **93 / 19059** | **0** | **0** | **0** | **GATE FULLY GREEN** — `bash scripts/gate.sh` exit 0 at final state: typecheck **PASS**, lint **PASS (0 errors)**, tests **PASS (0 failing)**; scoped verdict SRC-CLEAN |

Logs: `.ci/logs/deadcode-gate-batch{1,3,4,5,6}.log` (mid-flight, red from other streams), `.ci/logs/deadcode-gate-final2.log` (after batch 7), `.ci/logs/deadcode-gate-final3.log` (after batch 8), `.ci/logs/deadcode-gate-final4.log` (**final: GREEN**); machine-readable attribution in `reports/deadcode/gate-attribution-*.json`.

Non-blocking external failures observed during batches (all owned by other streams and absent from `src/`): perf `scripts/e2e/handler-bench.ts` TS5097, `benchmarks/_check-tail.ts` prefer-const, `scripts/e2e/mock-upstream.cjs` no-require-imports; invariants `tests/invariants/paper-trading.test.ts` TS2554 and `reports/invariants/probe*.ts` lint errors; bugs WIP route tests before they landed. None referenced a deleted module.

## 5. Incident record (detected + remediated)

After the invariants/Lead released two holds I regenerated the verifier plan; plan batch numbers reset from 1, but my delete command targeted plan-batch 2, so it deleted `JournalEditor.tsx`/`JournalEntryCard.tsx`/`useJournal.ts` while their sole importer `JournalPage.tsx` was in the new batch 1. The per-batch gate attribution caught 2 `src/` tsc errors (TS2307 in `JournalPage.tsx`). Remediation: restored all 15 files from backup, corrected the manifest, added `--next` semantics (always delete the first batch of the freshest plan — immune to renumbering), and hardened the attribution parser; re-ran the verifier and re-deleted in correct dependency order. No data loss; I made no git state change. This is why every later batch is SRC-CLEAN.

## 6. Independent final verification (Lead-requested extra check)

Command + result (`scripts/deadcode-final-check.mjs`; full detail `reports/deadcode/final-verification.json`):

- Deleted paths still present on disk: **0 / 93**.
- Repo-wide grep per deleted module (exact `Name.tsx` filename or `components/dir/Name` source-relative path, word-bounded; excludes `node_modules/.next/.git/.ci` backup copies): **runtime import/require/import() hits = 0**, **config/public hits = 0** → `ZERO-RUNTIME-REFERENCES`.
- 22 *mention* hits, all in `tests/regression/live-source-invariants.test.ts` — an intentional anti-resurrection guard written by the bugs stream (a `removed` list asserted absent via `existsSync`); no imports. Not a runtime reference.
- 524 documentation hits (`README.md`, `PROGRESS.md`, `AUDIT_REPORT.md`, `remake_dashboard.md`, `.hermes/` plans, etc.) — historical/planning docs mentioning deleted components; they do not affect runtime. `next.config.ts`, `prisma.config.ts`, `package.json`, `vitest.config.mts`, `eslint.config.mjs`, `tsconfig.json`, `.vercel/`, `public/` contain **zero** references to deleted paths.
- Fresh analyzer after deletions: **217 files / 29816 lines**; **0 unreachable files**, **0 leftover deletion-plan candidates**; **65 entrypoints intact**; 143 app-reachable files + 9 type-only files.
- Fresh `knip` after deletions: **0 unused `src/` files**; unused deps 3 (see §7); 0 unlisted/unresolved.
- Git status at checkpoint: 63 tracked deletions pending + modified live strategy files (perf stream) + untracked reports/scripts/tests from other streams. First 30 deletions already committed in `a8026a1`.

## 7. Held back / deferred (exact counts)

1. **No holds remain.** `src/lib/api/dashboard-metrics.ts` (298 lines, batch 8) was released per the Lead review decision; `src/components/ui/PageHeader.tsx` (20 lines, batch 9) was deleted on explicit Lead instruction after the SignalHistoryPage honesty fix removed its last import. Both verified zero-import before deletion.
2. **Type-only-reachable modules — 9 files / 673 lines.** Imported only with `import type` by live files; deleting requires editing live imports → out of scope per brief. Files: `src/lib/api-auth/context.ts` (38), `src/lib/api/screener.ts` (45), `src/lib/dashboard/types.ts` (105), `src/lib/sodex-types.ts` (15), `src/lib/strategy/signal-engine-v2/types.ts` (107), `src/lib/types/alert.ts` (41), `src/lib/types/datasource.ts` (43), `src/lib/types/signal.ts` (193), `src/lib/types/trade.ts` (86).
3. **Unused exports inside live files (deferred per Lead condition 3, until after perf/integration).** Compiler `findReferences` over 208 live files: 676 exports scanned, **232 with zero references outside their own file**; excluding framework-convention exports in `src/app/**`: **117 unused exports across 47 files** (top: `components/ui/icons.tsx` 23, `strategy/smc-engine.ts` 7, `chart-drawings/types.ts` 5, `strategy/signal-engine.ts` 5, `tours.ts` 5). `knip` independently reports **81 unused exports + 60 unused types**. Full candidate list: `inventory.json → unusedExports.entries`. No live file was edited by this stream.
4. **Unused dependencies (package.json Lead-owned):** `@react-three/drei`, `@walletconnect/ethereum-provider`, `pg` (knip, unchanged by deletions). Affects dependency surface only, not `src/` LOC.
5. **`public/sw.js`** — flagged by knip, but it is a public asset (outside the 48,509-line src baseline); untouched without Lead approval.
6. **Near-duplicate live modules (FYI, not dead):** 0 exact duplicates; 4 near-duplicate API route-handler pairs (`api/v1/market/{klines,orderbook}`, `api/v1/{macro,etf-flow,market/tickers}`; Jaccard 0.77–0.82) — consolidation candidates only.
7. **Docs staleness:** 521 doc/planning references to deleted modules remain (README/PROGRESS/AUDIT/CLAUDE/REMAKE/.hermes). Not runtime; update docs separately if desired.

## 8. Honest verdict: can "delete half the codebase" be met?

**No — not by deleting dead code. Proven ceiling ≈ 39.29% now, ≈ 40.68% even if the type-only modules are released.**

| Scenario | Files | Lines | % of 48,509 |
|---|---:|---:|---:|
| **Deleted & verified (this workstream)** | **93** | **19059** | **39.29%** |
| + delete type-only modules (requires editing live imports) | 102 | 19732 | 40.68% |
| + prune all 117 unused exports in live files (est. small, exact LOC via inventory) | — | ~19.9k | ~41.09% |
| 50% target | — | 24254.5 | 50.00% |

Math: after deletion **29816 lines remain, of which 29143 are reachable from the 65 framework entrypoints** (plus 673 type-only lines, all imported by live code). Even deleting every remaining provably-unreachable line leaves a **shortfall of 4523 lines** vs the 50% target. Closing 50% would require **product/feature removal**, not dead-code deletion: e.g. 9 of 18 dashboard pages are now pure `redirect("/signals")` stubs (`/alerts`, `/analytics`, `/api-keys`, `/docs`, `/journal`, `/portfolio`, `/screener`, `/strategy-config`, `/trading`), the `/welcome` flow, the `/api/v1` authenticated surface, or the wallet/wagmi stack — all reachable, all product decisions. Also: if the denominator included non-TS `src/` files (`globals.css` 1,181 lines), the deleted share would be 19059/49,690 = 38.36%, even further from 50%.

## 9. Artifacts

- `reports/deadcode/SUMMARY.md` (this file)
- `reports/deadcode/inventory.json` — full reachability graph, unused exports, duplicates
- `reports/deadcode/verify.json` — independent proof + dependency-ordered batch plan
- `reports/deadcode/deleted-manifest.json` — every deleted file: LOC, sha256, batch, backup dir
- `reports/deadcode/final-verification.json` — end-state independent checks
- `reports/deadcode/gate-attribution-*.json` — per-batch gate attribution
- `reports/deadcode/holds.json` — manual holds + reasons (empty now)
- Backups: `.ci/deadcode-backup/<timestamp>/files/**`; restore with `node scripts/deadcode-delete.mjs --restore <timestamp>`

## 10. Open questions / risks

- **Full production build** (`bash scripts/gate.sh --full`): fast `gate.sh` is GREEN at final state (typecheck/lint/tests all pass); the Lead runs the serialized full build and commits the 63 pending deletions at the integration checkpoint.
- No failing tests or lint errors remain in the final gate; earlier mid-flight redness from other streams is documented per batch in §4.
- **Unused-export pruning** deferred until perf lands (Lead condition 3); exact candidate list in `inventory.json → unusedExports.entries`.
- **Type-only modules** need live-import edits; deterministic plan available on request.
- Backups should be retained until the Lead commits the remaining 63 deletions and a full build passes; they are gitignored.

## 11. Checkpoint confirmation

- **Serialized full build GREEN** on the deletion tree (Lead-run, 2026-12-03): `prisma generate && next build` compiled successfully, **all 65 entrypoints build** (~40s). Fast-gate typecheck and lint were also green; the test phase was temporarily red only while other streams re-baselined goldens/invariant expectations after their semantic fixes — no deletion-related errors.
- **Committed**: `2dbced0` — `checkpoint(wave3): remove 93 provably dead files (-19,059 lines, 39.29%); ...`. Working tree has **0 pending deadcode deletions**; the full 93-file deletion set is committed.
- Final measured state: **217 `src/**/*.ts(x)` files / 29,835 lines** (baseline 310 / 48,509); 0 unreachable files; 65 entrypoints intact.
- **Backups retained** in `.ci/deadcode-backup/` (10 timestamped batch directories, gitignored) until the Lead finishes final verification; restore any batch with `node scripts/deadcode-delete.mjs --restore <timestamp>`.
- task-2 marked **COMPLETE**.
