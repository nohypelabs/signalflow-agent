# Implicit invariants of the SignalFlow strategy core — catalog and evidence

**Workstream:** task-4 (invariants), branch `wave3-hardening`.  
**Commit state:** perf parity was locked first (behaviour-preserving refactor, golden-exact);
then three semantic fixes were applied as one separate commit (see §9). The invariant suite was
re-run green against the post-fix tree (157/157).  
**Deliverables:** this catalog, `tests/invariants/**` (machine-checked),
`reports/invariants/SUMMARY.md`, `reports/invariants/counterexamples/*.json`.

## 0. What "formal" means in this document (honest scope)

This is **not** a general theorem prover over TypeScript. Every claim below is one of:

| Method | What was actually done |
|---|---|
| **PROVED (exhaustion)** | The input domain is finite and small; every element was evaluated. Domains are listed in §1. |
| **PROVED (algebra)** | A closed-form argument on real arithmetic, with a property test as regression cover. |
| **TESTED (property)** | fast-check property over a constrained generator (100–300 runs in-suite, 10k-run hunts in `reports/invariants/hunt-report.json`); no counterexample found within that domain and run budget. |
| **ORACLE** | Compared against an independently implemented reference (Wilder RSI, naive drawdown). |
| **REFUTED** | A concrete counterexample is machine-checked in the suite and saved under `reports/invariants/counterexamples/`. |
| **FIXED** | The invariant was REFUTED before 2026-12-03; a src fix landed (see §9) and the machine-checked assertion now holds as a normal passing test. |

A TESTED invariant is *evidence*, not proof; the run budget is stated per method. REFUTED
statements are exact counterexamples and do not depend on the run budget.

## 1. Proof-by-exhaustion domains

| Domain | Size | Invariants |
|---|---|---|
| closes ∈ {0,1,2,3}^5 × period ∈ {1..6}, SMA | **6,144** | IND-SMA-EXH |
| trading types (4) | 4 | TT-WEIGHT-SUM, TT-DUAL-REGISTRY, TT-CONFIG-BOUNDS, EFF-DEFAULT |
| type × regime (4 × 6) | 24 | TF-DEFAULT-SUM |
| baseline lessons | 6 | LESSON-TABLE |
| setup × regime (5 × 5) | 25 | LESSON-LOOKUP |
| action × raw confidence (7 × 4) | 28 | QUALITY-CALIBRATION, TPSL-SIZE |
| supported pairs (10) | 10 | PAIR-BIJECTION |
| configured timeframes (5) | 5 | CHART-TF |
| endpoints × tiers (14 × 3) | 42 | TIER-MONOTONE, TIER-SET |
| presets (3) | 3 | CFG-PRESETS |
| liq leverage ∈ {1,2,5,10,20,50,100} | 7 | PAPER-LIQ |

## 2. Catalog


### indicators

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `IND-SMA-CONTRACT` | SMA output length equals input length; entries i<p-1 are NaN | ∀n≥0,p∈[1,60],c∈ℝ^n: |sma(c,p)|=n ∧ (i<p−1 ⇒ sma[i]=NaN) | property (fast-check) | **TESTED** | `indicators.test.ts::I-SMA-LEN-HEAD` |
| `IND-SMA-VALUE` | SMA tail entries equal the arithmetic mean of their window | ∀i≥p−1: sma[i]=(1/p)·Σ_{j=i−p+1..i} c[j] | property | **TESTED** | `indicators.test.ts::I-SMA-VALUE` |
| `IND-SMA-EXH` | SMA never throws and stays within [min,max] of the window | exhaustive over c∈{0,1,2,3}^5, p∈{1..6} (6,144 cases) | proof by exhaustion | **PROVED** | `indicators.test.ts::I-SMA-EDGE` |
| `IND-SMA-EDGE` | period 1 is identity; period 0 is all-NaN; period<0 degenerates to zero | sma(c,1)=c; sma(c,0)=NaN^n; sma(c,p<0)=-0^n | edge-case property | **TESTED** | `indicators.test.ts::I-SMA-PERIOD1` |
| `IND-EMA-CONTRACT` | EMA seed equals SMA(period) at p−1; recurrence holds afterwards; finite input is NaN only in head | e[p−1]=mean(c[0..p−1]); e[i]=c[i]·k+e[i−1]·(1−k), k=2/(p+1) | property + induction | **TESTED** | `indicators.test.ts::I-EMA-SEED, I-EMA-RECUR, I-EMA-FINITE` |
| `IND-RSI-BOUNDS` | RSI is NaN for i<period and finite ∈[0,100] afterwards (100 inclusive) | ∀i≥p: rsi[i]∈[0,100]; ∀i<p: NaN | property | **TESTED** | `indicators.test.ts::I-RSI-BOUNDS` |
| `IND-RSI-CAUSAL` | RSI is causal: future bars never change past values | ∀k: rsi(c[0..k])[0..k] = rsi(c)[0..k] | property (prefix invariance) | **TESTED** | `indicators.test.ts::I-RSI-CAUSAL` |
| `IND-RSI-WILDER-REFUTED` | rsi() is Cutler-style rolling SMA, not Wilder-smoothed as the comment claims; only the first value matches Wilder | rsi[period]=wilder[period]; ∃i>period: rsi[i]≠wilder[i] | oracle refutation (reference Wilder impl) + minimal counterexample | **REFUTED** | `indicators.test.ts::I-RSI-WILDER-REFUTED; counterexamples/rsi-wilder-mismatch.json` |
| `IND-RSI-100-REACH` | strict rsi<100 does not hold; exactly 100 is reachable in double precision | ∃c,p: rsi=100 (e.g. c=[0.01,0.01,0.0344],p=2) | property refutation + counterexample | **REFUTED** | `indicators.test.ts::I-RSI-EDGE; counterexamples/rsi-exactly-100.json` |
| `IND-RSI-FLAT` | constant series takes the avgLoss==0 sentinel path → 99.0099, not a neutral value | c≡k ⇒ rsi[i]=99.0099… (i≥p) | case analysis | **OBSERVED** | `indicators.test.ts::I-RSI-EDGE` |
| `IND-MACD-CONTRACT` | MACD arrays share input length; histogram=macd−signal where both finite, NaN otherwise; head NaN at slowPeriod−1 / +signalPeriod−1 | ∀i: hist[i]=macd[i]−signal[i] (finite) else NaN; signal finite iff i≥slow+signal−2 | property | **TESTED** | `indicators.test.ts::I-MACD-ALIGN, I-MACD-HEAD` |
| `IND-BB-CONTRACT` | Bollinger bands are symmetric around the middle; width/percentB follow the documented formulas; flat windows give 0/0.5 | upper+lower=2·middle; width=(u−l)/m·100 (m≠0); %B=(p−l)/(u−l) (u≠l) else 0.5 | property + case analysis | **TESTED** | `indicators.test.ts::I-BB-SYMMETRY, I-BB-FORMULAS, I-BB-FLAT` |
| `IND-ATR-CONTRACT` | ATR seed equals mean true range at p−1; Wilder recursion holds; non-negative for valid OHLC | tr[0]=h0−l0; atr[p−1]=mean(tr[0..p−1]); atr[i]=(atr[i−1]·(p−1)+tr[i])/p ≥0 | oracle + property | **TESTED** | `indicators.test.ts::I-ATR-SEED, I-ATR-RECUR, I-ATR-FLAT` |
| `IND-ATR-P1-FIXED` | ATR(period=1) now equals each bar's true range (was all-NaN; TRNG-ATR-FIX 2026-12-03) | atr(·,1)[i]=TR[i] ∀i, including TR[0]=h0−l0 | algebra + property | **FIXED** | `indicators.test.ts::I-ATR-PERIOD1; counterexamples/atr-period1-nan.json` |
| `IND-ATR-EDGE` | period≤0 never throws and yields NaN values | atr(·,p≤0)[i]=NaN for i≥1 | edge-case property | **TESTED** | `indicators.test.ts::I-ATR-EDGE` |
| `IND-ADX-CONTRACT` | adx() now satisfies its contract: +DI/−DI finite from p−1, ADX finite from 2(p−1), all bounded [0,100] on well-formed bars (was all-NaN; TRNG-ADX-FIX 2026-12-03) | ∀i≥p−1: DI∈[0,100]; ∀i≥2(p−1): ADX∈[0,100]; head NaN | property over 40 seeded OHLC series | **FIXED** | `indicators.test.ts::I-ADX-CONTRACT; counterexamples/adx-seed-nan.json` |
| `IND-ADX-TREND` | a monotone trend yields maximal ADX (100) with +DI>−DI; a random walk stays inside the mid band | trend ⇒ ADX[i]≈100 (i≥2(p−1)); random-walk adx∈(0,100) | case analysis | **TESTED** | `indicators.test.ts::I-ADX-TREND` |
| `IND-ADX-CONTRIBUTION` | scoreTrend converts finite ADX/DI into ~18 extra points; the path is now reachable from live adx() | Δ(scoreTrend | finite ADX) ≥ 10 on a strong trend | case analysis | **TESTED** | `indicators.test.ts::I-TREND-ADX-CONTRIBUTION` |
| `IND-ADX-FLAT` | zero-range series never throws and yields NaN DI/ADX | h=l=c ⇒ DI=ADX=NaN | case analysis | **TESTED** | `indicators.test.ts::I-ADX-FLAT` |
| `IND-OBV-CONTRACT` | OBV seeds 0 and steps by ±volume on direction, 0 on equal closes; empty input returns [0] | obv[0]=0; obv[i]=obv[i−1]±v[i] or obv[i−1] | property | **TESTED** | `indicators.test.ts::I-OBV-RECUR` |
| `IND-ROC-CONTRACT` | ROC is NaN before period / on zero base, otherwise exact % change | roc[i]=NaN (i<p ∨ c[i−p]=0) else (c[i]−c[i−p])/c[i−p]·100 | property | **TESTED** | `indicators.test.ts::I-ROC-FORMULA` |
| `IND-SR-CONTRACT` | S&R discovery returns non-empty finite levels for non-empty closes; empty input leaks ±Infinity sentinels | non-empty ⇒ supports/resistances ≠ ∅ and finite; empty ⇒ [∞]/[−∞] | property + edge case | **TESTED** | `indicators.test.ts::I-SR-NONEMPTY, I-SR-EMPTY-EDGE` |
| `IND-LAST` | last() returns the final non-NaN value or NaN | last(a)=a[max{i:¬NaN}] or NaN | property | **TESTED** | `indicators.test.ts::I-LAST` |
| `IND-NORMALIZE` | normalizeKlines parses string OHLCV fields to numbers and preserves integer timestamps | parseFloat(field) mapping; t strings parsed base-10 | case analysis | **TESTED** | `indicators.test.ts::I-NORMALIZE-KLINES` |
| `IND-STOCH-CONTRACT` | stochRSI k/d keep input length, share NaN positions, are bounded [0,100] and correctly aligned: first k = max(rsiP,stochP−1)+kSmooth−1, first d = that+dSmooth−1 | as stated; d = dSmooth-SMA of emitted k where contiguous | property + case analysis | **TESTED** | `indicators.test.ts::I-STOCH-LENS, I-STOCH-ALIGN, I-STOCH-D-FORMULA` |
| `IND-STOCH-CAUSAL` | stochRSI is causal (no look-ahead) | ∀k: stoch(c[0..k])[0..k] = stoch(c)[0..k] for k and d | property (prefix invariance) | **TESTED** | `indicators.test.ts::I-STOCH-CAUSAL` |
| `IND-STOCH-SUSPICION-REFUTED` | Lead suspicion (#2) REFUTED: the `ki>=kSmooth` mapping with dSmooth is correct (NaN prefixes cancel the offset), only the unused local `d` array is dead code | no non-causal cells and no d misalignment over 39 cuts | targeted refutation | **REFUTED-SUSPICION** | `indicators.test.ts::I-STOCH-FLAT, I-STOCH-EDGE; counterexamples/stochrsi-suspicion-refuted.json` |

### signal scoring / classification

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `SCORE-BASE-BOUNDS` | The five base factor scorers return integer scores ∈[0,100] with bullish ⇔ score>50 | ∀klines: score∈[0,100]∩ℤ ∧ bullish=(score>50) | property | **TESTED** | `signal-scoring.test.ts::I-FACTOR-BOUNDS` |
| `SCORE-RSI-STOCH-FLAG-REFUTED` | RSI/STOCH_RSI factors violate the documented `bullish ⇔ score>50` contract | ∃f: f.bullish ≠ (f.score>50) | counterexample from generateSignalV2 | **REFUTED** | `signal-scoring.test.ts::I-FACTOR-FLAG-REFUTED; signal-builder.test.ts::I-BUILD-FACTOR-FLAG-REFUTED; counterexamples/factor-bullish-flag.json` |
| `CONF-IDENTITY` | Confluence score is exactly round(Σ score·weight); counts are >60 (bull) and <40 (bear) | score=round(Σ_i s_i·w_i); bull=#{s_i>60}; bear=#{s_i<40} | property | **TESTED** | `signal-scoring.test.ts::I-CONF-IDENTITY` |
| `CONF-WEIGHTSUM-REFUTED` | factor weights are not fractions of a total (Σw=1.18…1.75) and confluence exceeds the documented 0-100 range | Σw≠1; ∃ factors: round(Σs·w)>100 | algebra + real-signal counterexample | **REFUTED** | `signal-scoring.test.ts::I-CONF-WEIGHTS-REFUTED; signal-builder.test.ts::I-BUILD-WEIGHT-SUM-REFUTED, I-BUILD-CONFLUENCE-RANGE-REFUTED; counterexamples/confluence-scale.json` |
| `CONF-NEUTRAL-REFUTED` | all-neutral factors do not aggregate to the neutral value (base+RSI+Stoch → 59, with micro/SMC → higher) | s_i=50 ∀i ⇒ score=round(50·Σw)≠50 | algebra + counterexample | **REFUTED** | `signal-scoring.test.ts::I-CONF-NEUTRAL-REFUTED; signal-builder.test.ts::I-BUILD-NEUTRAL-SCALE-REFUTED` |
| `CLASS-THRESHOLDS` | classification thresholds are strict and match the code: STRONG_LONG score>70, LONG >58, SHORT <42, STRONG_SHORT <30 plus count gates | as stated (boundary cases 70/71, 58/59, 42/41, 30/29) | case analysis at boundaries | **TESTED** | `signal-scoring.test.ts::I-CLASS-THRESHOLD-*` |
| `CLASS-OUTPUT` | classification is total over ConfluenceResult and returns one of the 7 documented actions | classify: C→{7 actions} | property | **TESTED** | `signal-scoring.test.ts::I-CLASS-OUTPUT` |
| `CLASS-FILTER-REFUTED` | classifySignal can emit a directional action that passesFilter rejects (engine silently downgrades to HOLD) | ∃c: passesFilter(c, classify(c)) = false | counterexample (engine base weights) | **REFUTED** | `signal-scoring.test.ts::I-CLASS-FILTER-REFUTED; counterexamples/classifier-passfilter.json` |
| `CLASS-MONOTONE-REFUTED` | classification is not monotone in factor scores: +2 on one factor downgrades SHORT→WEAK_SHORT | ∃c,c′: c′≥c componentwise ∧ rank(classify(c′))<rank(classify(c)) | counterexample | **REFUTED** | `signal-scoring.test.ts::I-CLASS-MONOTONE-REFUTED; counterexamples/classifier-monotonicity.json` |
| `GUARD-IDEMPOTENT` | applyCoverageGuardrail is a no-op on every classifySignal output | ∀c: guard(c,classify(c))=classify(c) | algebraic proof + property regression | **PROVED** | `signal-scoring.test.ts::I-GUARDRAIL-IDEMPOTENT` |
| `GUARD-DOMAIN` | guardrail only maps HOLD→WEAK_LONG/WEAK_SHORT and implements the documented 56/44 thresholds | HOLD∧score≥56∧bull≥2∧bear=0 ⇒ WEAK_LONG; symmetric 44/2/0 ⇒ WEAK_SHORT | case analysis + constants check | **TESTED** | `signal-scoring.test.ts::I-GUARDRAIL-DOMAIN, I-GUARDRAIL-CONSTANTS` |
| `FILTER-HOLD` | HOLD always passes the coverage filter | ∀c: passesFilter(c,HOLD)=true | property | **TESTED** | `signal-scoring.test.ts::I-FILTER-HOLD` |
| `WEAK-ALIGNED` | WEAK_* actions require at least two aligned factor counts | classify(c)=WEAK_LONG ⇒ bull≥2; WEAK_SHORT ⇒ bear≥2 | property | **TESTED** | `signal-scoring.test.ts::I-WEAK-ALIGNED` |
| `TPSL-ORDER` | for positive ATR, buy/HOLD plans satisfy TP>entry>SL and sell plans SL>entry>TP; entry equals input price | as stated | property over 7 actions × 5 regimes × 4 types | **TESTED** | `signal-scoring.test.ts::I-TPSL-ORDER` |
| `TPSL-RR` | riskReward string equals |TP−entry|/|entry−SL| (or —:1 when risk=0) | parse(rr)=reward/risk | property | **TESTED** | `signal-scoring.test.ts::I-TPSL-RR-STRING` |
| `TPSL-SIZE` | position size / order type follow the action-strength table | STRONG→3-5%, LONG→2-4%, WEAK→1-2%, HOLD→0% (hold)/Limit | exhaustive over 7 actions | **TESTED** | `signal-scoring.test.ts::I-TPSL-SIZE` |
| `TPSL-FLAT-REFUTED` | zero ATR collapses TP and SL onto the entry price | atr=0 ⇒ TP=SL=price | counterexample | **REFUTED** | `signal-scoring.test.ts::I-TPSL-FLAT-REFUTED; counterexamples/tpsl-position-rr.json` |
| `TPSL-RR-DOC-REFUTED` | position type's R:R never reaches its documented 3:1–5:1 band (actual 2.67–3.00) | ∀regime: rr(position)∈[2.67,3.00] ⊄ [3,5] | algebra + exhaustive over regimes | **REFUTED** | `signal-scoring.test.ts::I-TPSL-RR-DOC-REFUTED; counterexamples/tpsl-position-rr.json` |

### signal builder

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `BUILD-MINBARS` | <60 klines returns null; 60+ returns a signal | |klines|<60 ⇒ null | case analysis | **TESTED** | `signal-builder.test.ts::I-BUILD-MINBARS` |
| `BUILD-DOMAIN` | generated signals obey all enum/range contracts: action∈7, regime∈5, confidence∈[0,98] integer, HOLD⇒confidence≤55 and quality blocked, STRONG⇒quality not blocked, dimensions∈[0,100], factors integer scores/positive weights | as stated | property over 80-seed battery × 4 trading types | **TESTED** | `signal-builder.test.ts::I-BUILD-DOMAIN` |
| `BUILD-CONFLUENCE-IDENTITY` | reported confluence equals round(Σ score·weight) of the emitted factors | signal.confluence = round(Σ f.score·f.weight) | property | **TESTED** | `signal-builder.test.ts::I-BUILD-CONFLUENCE-IDENTITY` |
| `BUILD-ACTION-FILTER` | every emitted directional action passes passesFilter on its own confluence | action≠HOLD ⇒ passesFilter(confluence,action) | property over 60 seeds | **TESTED** | `signal-builder.test.ts::I-BUILD-ACTION-FILTER` |
| `BUILD-TPSL` | execution plan respects direction ordering; entry=price; RR format valid | as stated | property | **TESTED** | `signal-builder.test.ts::I-BUILD-TPSL` |
| `BUILD-SOURCES` | engine source labels always present; conditional sources follow inputs | SoDEX Klines ∧ Multi-Factor Confluence Engine V2 ∈ sources; news⇒SoSoValue News | case analysis | **TESTED** | `signal-builder.test.ts::I-BUILD-SOURCES` |
| `BUILD-WEIGHTSUM-REFUTED` | emitted factor weights never sum to 1 (1.18–1.75 depending on optional factors) | Σw>1 for all emitted signals | algebra + property | **REFUTED** | `signal-builder.test.ts::I-BUILD-WEIGHT-SUM-REFUTED` |
| `BUILD-CONFLUENCE-RANGE-REFUTED` | a real signal emits confluence 119, outside the documented 0-100 | ∃signal: confluence>100 | deterministic synthetic counterexample | **REFUTED** | `signal-builder.test.ts::I-BUILD-CONFLUENCE-RANGE-REFUTED; counterexamples/confluence-scale.json` |
| `BUILD-ID-FORMAT` | signal ids follow v2-<base>-<epoch-ms>-<sequence> | id matches /^v2-[a-z0-9]+-\d+-\d+$/ | case analysis | **TESTED** | `signal-builder.test.ts::I-BUILD-ID-FORMAT` |
| `BUILD-ID-UNIQUE` | signal ids are unique across same-pair calls in the same millisecond (monotonic suffix; TRNG-ID-FIX 2026-12-03) | frozen clock ⇒ |{id_i}|=N ∧ suffix strictly increasing; real clock ⇒ 100/100 unique | property | **FIXED** | `signal-builder.test.ts::I-BUILD-ID-UNIQUE; counterexamples/signal-id-collision.json` |
| `BUILD-DETERMINISM` | everything except id is deterministic for identical input | signal(input) − id = signal(input) − id′ | case analysis | **TESTED** | `signal-builder.test.ts::I-BUILD-DETERMINISM` |
| `BUILD-BATCH` | generateSignalsV2 emits one signal per eligible pair in requested order | output pairs = filter(pairs,|klines|≥60) preserving order | case analysis | **TESTED** | `signal-builder.test.ts::I-BUILD-BATCH` |
| `BUILD-CLASSIFY-CONSISTENT` | emitted action equals classifySignal(confluence) unless the filter/blocked fallback applies | action≠HOLD ⇒ action=classify(c) | property | **TESTED** | `signal-builder.test.ts::I-BUILD-CLASSIFY-CONSISTENT` |
| `REGIME-CASES` | regime detector returns documented regimes for the canonical strong-trend/volatile/ranging/flat cases and is total over arbitrary finite inputs | detectRegime ∈ 5 regimes | case analysis + property | **TESTED** | `signal-builder.test.ts::I-REGIME-*` |
| `REGIME-EXCLUSIVE-REFUTED` | trendingUp/trendingDown predicates are not mutually exclusive under moderate ADX (overlapping ORs); ordering silently prefers up | ∃inputs: trendingUp∧trendingDown | case analysis + counterexample | **REFUTED** | `signal-builder.test.ts::I-REGIME-EXCLUSIVE-REFUTED; counterexamples/regime-mutual-exclusion.json` |

### trading types / thinking framework / config

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `TT-WEIGHT-SUM` | every trading type's factor weights sum to exactly 100 | ∀t∈4 types: Σ weights[t]=100 | proof by exhaustion (4 types) | **PROVED** | `thinking-framework.test.ts::I-TT-WEIGHT-SUM` |
| `TT-DUAL-REGISTRY` | the duplicate weight registries (TRADING_TYPES.weights vs FRAMEWORK_DEFAULT_WEIGHTS) stay identical | ∀t: TRADING_TYPES[t].weights = FRAMEWORK_DEFAULT_WEIGHTS[t] | proof by exhaustion (4 types) | **PROVED** | `thinking-framework.test.ts::I-TT-DUAL-REGISTRY` |
| `TT-CONFIG-BOUNDS` | leverage/multiplier/threshold configs are coherent and monotone in horizon | 1≤default≤maxLev; 0<tpMin≤tpMax; 0<slMin≤slMax; maxLev non-increasing across types | proof by exhaustion (4 types) | **PROVED** | `thinking-framework.test.ts::I-TT-CONFIG-BOUNDS` |
| `TT-RECOMMEND` | getRecommendedType maps every regime string to a registered type | ∀regime∈{5,+2 unknown}: result∈types | exhaustive over finite input domain | **PROVED** | `thinking-framework.test.ts::I-TT-RECOMMEND` |
| `TF-DEFAULT-SUM` | default profiles re-normalise to exactly 100 after framework execution in every type×regime combination | ∀type∈4,regime∈6: Σw=100 | proof by exhaustion (24 cases) | **PROVED** | `thinking-framework.test.ts::I-TF-DEFAULT-SUM` |
| `TF-CUSTOM-SUM-REFUTED` | custom profiles bypass the documented re-normalisation when final clamps fire (sums 115/118) | ∃profile: Σapply(p)≠100 | counterexample | **REFUTED** | `thinking-framework.test.ts::I-TF-CUSTOM-SUM-REFUTED; counterexamples/thinking-framework-weight-sum.json` |
| `TF-SANITIZE-NO-NORMALISE-REFUTED` | sanitizeStrategyConfig clamps each weight to [0,60] but never normalises the sum (all-60 → 300) | Σsanitize(p) unbounded up to 300 | counterexample | **REFUTED** | `thinking-framework.test.ts::I-TF-SANITIZE-NO-NORMALISE-REFUTED` |
| `TF-CAP-REFUTED` | the 45%-per-factor principle is exceeded by the default position profile in trend regimes (47%) | ∃profile: max(w)>45 | counterexample | **REFUTED** | `thinking-framework.test.ts::I-TF-CAP-REFUTED` |
| `TF-TRACE` | framework trace entries record real before/after changes and a non-empty note | ∀change: before≠after; note≠∅ | case analysis | **TESTED** | `thinking-framework.test.ts::I-TF-TRACE` |
| `TF-NO-MUTATION` | framework execution does not mutate input profiles | apply(p) leaves p unchanged | case analysis | **TESTED** | `thinking-framework.test.ts::I-TF-DEFAULT-NO-MUTATION` |
| `EFF-WEIGHTS` | custom typeProfiles win over registry defaults and are passed through verbatim; sanitised weights are finite ∈[0,60] | getEffectiveWeights(t,{t:w})=w; default=TRADING_TYPES[t] | property + exhaustion | **TESTED** | `thinking-framework.test.ts::I-EFF-CUSTOM, I-EFF-DEFAULT, I-EFF-RANGE` |
| `CFG-SANITIZE` | config sanitisation is idempotent and clamps every field to its documented interval | sanitize∘sanitize = sanitize; field intervals hold | property | **TESTED** | `thinking-framework.test.ts::I-CFG-IDEMPOTENT` |
| `CFG-PRESETS` | each preset round-trips through getPresetName | ∀preset: getPresetName(PRESETS[name])=name | proof by exhaustion (3 presets) | **PROVED** | `thinking-framework.test.ts::I-CFG-PRESETS` |
| `CFG-SERIALIZE` | serialisation is deterministic and the active summary mirrors sanitised values | serialize(c)=serialize(sanitize(c)); summary fields=cfg fields | case analysis | **TESTED** | `thinking-framework.test.ts::I-CFG-SERIALIZE` |

### backtest / lessons

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `BT-CONSERVATION` | wins+losses+neutrals partition the actionable signals; totals/breakdowns are consistent with the signal list | w+l+n=totalSignals≤totalCandidates=|signals|; long+short=totalSignals; breakdown counts match | property over 7-run battery | **TESTED** | `backtest.test.ts::I-BT-CONSERVATION` |
| `BT-WINRATE` | winRate = round(wins/total·100,0.1) ∈[0,100] (same for long/short rates) | as stated | property | **TESTED** | `backtest.test.ts::I-BT-WINRATE` |
| `BT-PROFITFACTOR` | profitFactor matches grossProfit/grossLoss derived from the truncated per-trade PnL list | pf=grossProfit/grossLoss | property | **TESTED** | `backtest.test.ts::I-BT-PROFITFACTOR` |
| `BT-EQUITY` | equity curve = 1 point per candidate + initial 10k, finite/positive, recomputes the reported drawdown, and final equity matches totalPnl | |curve|=candidates+1; curve[0]=10k; dd=max peak-to-trough; final=10k+totalPnl·100 | property | **TESTED** | `backtest.test.ts::I-BT-EQUITY` |
| `BT-STREAKS` | reported max win/loss streaks equal the recomputed streaks | as stated | property | **TESTED** | `backtest.test.ts::I-BT-STREAKS` |
| `BT-BREAKDOWNS` | per-regime / per-setup breakdowns partition the signals and stay bounded | Σregime.total=totalSignals; Σsetup.total=candidates; tradable sums match | property | **TESTED** | `backtest.test.ts::I-BT-REGIME, I-BT-SETUP` |
| `BT-LESSON-REPORT` | coverage percent/status is a pure function of the signal list and thresholds; recommendations follow the documented rule | watchable=|{outcome≠null ∨ watch}|; status=dead/thin/healthy | property | **TESTED** | `backtest.test.ts::I-BT-LESSON-REPORT` |
| `BT-SIGNAL-FIELDS` | signals carry engine confluence/TP/SL, monotone bar indices and valid enums | as stated | property | **TESTED** | `backtest.test.ts::I-BT-SIGNAL-FIELDS` |
| `BT-DIRECTIONCORRECT` | directionCorrect is exactly (pnlPercent>0) | directionCorrect = pnl>0 | property | **TESTED** | `backtest.test.ts::I-BT-DIRECTIONCORRECT` |
| `BT-EMPTY` | too-few-bars result is zeroed and its equity curve is empty (shape differs from non-empty runs) | totalBars<lookback+resolution ⇒ all counts 0, curve=[] | case analysis | **TESTED** | `backtest.test.ts::I-BT-EMPTY` |
| `BT-OUTCOME-PNL-REFUTED` | gap through a level makes exit reason contradict PnL sign (LOSS with +PnL) and directionCorrect disagree with the WIN label; blocked-quality signals are counted as tradable | ∃s: outcome=LOSS ∧ pnl>0; directionCorrect≠(outcome=WIN) | shrunk counterexample (73 bars, seed 854) | **REFUTED** | `backtest.test.ts::I-BT-OUTCOME-PNL-REFUTED; counterexamples/backtest-gap-exit.json` |
| `LESSON-TABLE` | baseline lessons are unique per (setup,regime) and well-formed | unique keys; status∈3; 0≤minConfidence≤100; winRate∈[0,1] or null | proof by exhaustion (6 lessons) | **PROVED** | `backtest.test.ts::I-LESSON-TABLE` |
| `LESSON-LOOKUP` | getStrategyLesson always returns a matching lesson (specific or ANY fallback) | ∀setup,regime: lesson.setupType=setup ∧ (regime=ANY ∨ regime matches) | exhaustive over 5×5 | **PROVED** | `backtest.test.ts::I-LESSON-LOOKUP` |
| `SETUP-DIRECTION` | setup direction derives from the action; HOLD always maps to no_edge | direction=long/short/neutral by action substring; HOLD⇒no_edge | exhaustive over 7 actions | **TESTED** | `backtest.test.ts::I-SETUP-DIRECTION` |
| `QUALITY-CALIBRATION` | calibratedConfidence = clamp(round(raw+bias),0,98); blocked status iff HOLD or blocked lesson; raw preserved | as stated | exhaustive over 7 actions × 4 raw values | **TESTED** | `backtest.test.ts::I-QUALITY-CALIBRATION` |

### policy / legacy engine

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `POLICY-PRESERVE` | policy preserves array length/order and never rewrites ids/pairs | |out|=|in|; out[i].id=in[i].id | case analysis | **TESTED** | `policy-legacy.test.ts::I-POLICY-PRESERVE` |
| `POLICY-GATE` | directional signals below minConfidence become HOLD with confidence≤55, status blocked, prefixed reasoning | conf<min ∧ action∈{LONG,SHORT} ⇒ action′=HOLD ∧ conf′=min(55,conf) | case analysis | **TESTED** | `policy-legacy.test.ts::I-POLICY-GATE` |
| `POLICY-MONOTONE` | raising minConfidence can only add blocks | min↑ ⇒ blockedSet ⊇ | property (ordered configs) | **TESTED** | `policy-legacy.test.ts::I-POLICY-MONOTONE` |
| `POLICY-IDEMPOTENT` | policy is idempotent | policy(policy(s,c),c)=policy(s,c) | case analysis | **TESTED** | `policy-legacy.test.ts::I-POLICY-IDEMPOTENT` |
| `POLICY-PURE` | policy does not mutate inputs | input JSON unchanged | case analysis | **TESTED** | `policy-legacy.test.ts::I-POLICY-PURE` |
| `POLICY-HOLD` | HOLD signals are never blocked further | action=HOLD ⇒ policy output action=HOLD, conf unchanged | case analysis | **TESTED** | `policy-legacy.test.ts::I-POLICY-HOLD` |
| `POLICY-BOUND` | output confidence stays finite ∈[0,98] | as stated | exhaustive over actions×conf grid | **TESTED** | `policy-legacy.test.ts::I-POLICY-CONFIDENCE-BOUND` |
| `LIQ-DOMAIN` | liquidity-flow signals stay in action/confidence/regime/price domains with consistent confluence=confidence | action∈3; conf∈[20,98]; confluence=conf; price>0 | case analysis + property | **TESTED** | `policy-legacy.test.ts::I-LIQ-DOMAIN, I-LIQ-EMPTY` |
| `LIQ-ORDER` | liquidity-flow executions satisfy TP>entry>SL for LONG / reverse for SHORT, HOLD plans collapse to entry | as stated | property over 20 seeds | **TESTED** | `policy-legacy.test.ts::I-LIQ-ORDER` |
| `LIQ-POLICY` | after the gate every non-HOLD liquidity signal meets minConfidence | action≠HOLD ⇒ conf≥minConfidence | case analysis | **TESTED** | `policy-legacy.test.ts::I-LIQ-POLICY` |
| `LEGACY-SCORE-BOUNDS` | legacy dimension scorers return integers ∈[0,100] with 50 fallback for empty input | score∈[0,100]∩ℤ; empty⇒50 | property | **TESTED** | `policy-legacy.test.ts::I-LEGACY-SCORE-BOUNDS` |
| `LEGACY-DYNAMIC-WEIGHTS` | dynamicWeightScore weights stay within 4 points of 100 and overall is bounded [0,104] | |Σw−100|≤4 (proved: drift≤5−capped); overall∈[0,104] | algebraic bound + property | **PROVED** | `policy-legacy.test.ts::I-LEGACY-DYNAMIC-WEIGHTS` |
| `LEGACY-SIGNAL` | fallback TA engine surfaces bounded, directionally ordered, deterministic signals (except id) | conf∈[50,98]; ordering by action; deterministic modulo id | property over 25 seeds | **TESTED** | `policy-legacy.test.ts::I-LEGACY-SIGNAL, I-LEGACY-BATCH` |

### utility math / API / security

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `PAIR-BIJECTION` | supported pair→SoDEX-symbol mapping is injective and round-trips through sodexSymbolToBase; mapped symbols are fixed points | ∀10 pairs: symbol=v<base>_vUSDC ∧ sodexSymbolToBase(symbol)=base ∧ pairToSodexSymbol(symbol)=symbol | proof by exhaustion (10 supported pairs) | **PROVED** | `misc-math.test.ts::I-PAIR-BIJECTION` |
| `PAIR-UNKNOWN` | unknown bases map deterministically to v<BASE>_vUSDC and round-trip; non-sodex inputs pass through unchanged | as stated | case analysis | **TESTED** | `misc-math.test.ts::I-PAIR-UNKNOWN` |
| `CHART-TF` | timeframe strings map to exact millisecond values; unknown strings fall back to 1h | 15m/1h/4h/1D/1W exact; default=3.6e6 | proof by exhaustion (5 configured values) | **PROVED** | `misc-math.test.ts::I-CHART-TF` |
| `CHART-CANDLES` | candle count is a non-negative integer, direction-symmetric and monotone in span for non-tie spans | candleCount≥0∩ℤ; c(a,b)=c(b,a) (|Δ|/interval∉ℤ+½); monotone | property | **TESTED** | `misc-math.test.ts::I-CHART-CANDLES` |
| `CHART-CANDLES-REFUTED` | half-interval spans are direction-dependent (Math.round tie-breaking), so full symmetry fails | candleCount(0,1500,1000)=2 ≠ candleCount(1500,0,1000)=1 | counterexample | **REFUTED** | `misc-math.test.ts::I-CHART-CANDLES-SYMMETRY-REFUTED; counterexamples/misc-edge-sentinels.json` |
| `CHART-PCT-FIB` | percent change/price difference follow formulas; fib price maps level 0→high, 1→low, decreasing in level | as stated | case analysis | **TESTED** | `misc-math.test.ts::I-CHART-PCT, I-CHART-FIB` |
| `CHART-FMT` | drawing price/label formatting follows precision tiers and direction colours | as stated | case analysis | **TESTED** | `misc-math.test.ts::I-CHART-FMT` |
| `CHART-DRAWING-ID-REFUTED` | drawing ids are only Date.now()+Math.random(), so uniqueness relies on clock/random; deterministic collision under frozen stubs | frozen stubs ⇒ id1=id2 | counterexample | **REFUTED** | `misc-math.test.ts::I-CHART-DRAWING-ID-REFUTED` |
| `TIER-MONOTONE` | access and quotas are non-decreasing with subscription tier; cache TTL non-increasing | FREE⊆PRO⊆WHALE endpoints; quotas↑; ttl↓ | proof by exhaustion (14 endpoints × 3 tiers) | **PROVED** | `misc-math.test.ts::I-TIER-MONOTONE` |
| `TIER-SET` | isEndpointAllowed agrees with the configured endpoint set | ∀tier,endpoint: isEndpointAllowed=allowedEndpoints.has | proof by exhaustion (14 endpoints × 3 tiers) | **PROVED** | `misc-math.test.ts::I-TIER-SET` |
| `SEC-OWNERSHIP` | order ownership is granted only on case-insensitive address equality; missing owner counts as unowned | owner=∅ ⇒ true; owner≠∅ ⇒ lower(owner)=lower(wallet) | case analysis | **TESTED** | `misc-math.test.ts::I-SEC-OWNERSHIP` |
| `SEC-AUTH` | trading authorisation gates on wallet-header format and server key configuration (401/503/authorized) | invalid header⇒401; missing env⇒503; valid⇒context | case analysis | **TESTED** | `misc-math.test.ts::I-SEC-AUTH` |
| `SEC-IDEMPOTENCY` | idempotency records are readable until TTL expiry, then reads return null | read(key)=record while now<expiresAt; null after | case analysis with fake clock | **TESTED** | `misc-math.test.ts::I-IDEMPOTENCY` |
| `SEC-RATELIMIT` | exactly max calls pass per window per IP; the next returns 429 with Retry-After≥1; buckets are IP-isolated and reset with the window | count≤max ⇒ null; count=max+1 ⇒ 429 | case analysis with fake clock | **TESTED** | `misc-math.test.ts::I-RATELIMIT` |
| `SEC-CLIENT-IP` | client IP header precedence: x-forwarded-for(first)>x-real-ip>cf-connecting-ip>unknown | as stated | case analysis | **TESTED** | `misc-math.test.ts::I-CLIENT-IP` |

### paper futures

| ID | Invariant | Formalization | Method | Status | Evidence |
|---|---|---|---|---|---|
| `PAPER-LEV-CLAMP` | engine leverage is clamped to hard [1,100] regardless of request | leverage′=clamp(1,100,request) | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-LEV-CLAMP` |
| `PAPER-LEV-CAP-REFUTED` | documented per-trading-type maxLeverage is not enforced by the paper engine (position+100x accepted) | ∃trade: leverage>maxLeverage(tradingType) | counterexample | **REFUTED** | `paper-trading.test.ts::I-PAPER-LEV-CAP-REFUTED; counterexamples/paper-trading-math.json` |
| `PAPER-LIQ` | liquidation model: long liq<entry<short liq, liqLong+liqShort=2·entry, long liq increasing / short decreasing in leverage | liqL=e(1−1/L+0.005); liqS=e(1+1/L−0.005) | algebra + property (L∈[1,100]) | **PROVED** | `paper-trading.test.ts::I-PAPER-LIQ-ORDER, I-PAPER-LIQ-MONO` |
| `PAPER-ORDERING` | engine-built valid trades satisfy liq<SL<entry<TP (long) / TP<entry<SL<liq (short) | as stated | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-ORDER` |
| `PAPER-PNL-IDENTITY` | pnlPercent=roi·leverage and pnl=margin·roi/100 within rounding; roi is the unleveraged price change | as stated | property over 2 sides × 4 leverages × 6 exits | **TESTED** | `paper-trading.test.ts::I-PAPER-PNL-ID` |
| `PAPER-CLOSE-SIGN` | TP closes profitable, SL closes at a loss, LIQ loses at most the margin | as stated | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-CLOSE-SIGN` |
| `PAPER-BALANCE-IDENTITY` | total=initial+closedPnl+unrealized; available=max(0,total−marginUsed); marginUsed=Σ open margins | as stated | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-BALANCE-ID` |
| `PAPER-STATS-CONS` | winCount+lossCount=closedTrades; open+closed=total; winRate∈[0,100]; totalPnl=Σ closed pnl; best≥worst; profitFactor≥0 | as stated | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-STATS-CONS` |
| `PAPER-DRAWDOWN-REFUTED` | stats.maxDrawdown returns min PnL instead of a drawdown, so it is negative after any loss | maxDrawdown=min(minPnl)<0 | counterexample | **REFUTED** | `paper-trading.test.ts::I-PAPER-DRAWDOWN-BUG; counterexamples/paper-trading-math.json` |
| `PAPER-VALIDATE` | invalid orders (TP/SL side, liquidation ordering, margin, non-finite input) are rejected without state change | invalid ⇒ null ∧ trades unchanged ∧ error set | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-VALIDATE` |
| `PAPER-CAP` | capital configuration clamps to [100,10000]; non-finite maps to the unconfigured sentinel 0 | normalizeCapital(ℝ)=clamp; non-finite⇒0 | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-CAP` |
| `PAPER-CLOSE-IDEMPOTENT` | checkTpSl never re-closes an already closed trade | closed trade unchanged by further ticks | case analysis | **TESTED** | `paper-trading.test.ts::I-PAPER-CLOSE-IDEMPOTENT` |

## 3. Refuted invariants (what the code does NOT guarantee)

| ID | Refuted claim | Counterexample |
|---|---|---|
| `IND-RSI-WILDER-REFUTED` | rsi() is Cutler-style rolling SMA, not Wilder-smoothed as the comment claims; only the first value matches Wilder | rsi[period]=wilder[period]; ∃i>period: rsi[i]≠wilder[i] |
| `IND-RSI-100-REACH` | strict rsi<100 does not hold; exactly 100 is reachable in double precision | ∃c,p: rsi=100 (e.g. c=[0.01,0.01,0.0344],p=2) |
| `SCORE-RSI-STOCH-FLAG-REFUTED` | RSI/STOCH_RSI factors violate the documented `bullish ⇔ score>50` contract | ∃f: f.bullish ≠ (f.score>50) |
| `CONF-WEIGHTSUM-REFUTED` | factor weights are not fractions of a total (Σw=1.18…1.75) and confluence exceeds the documented 0-100 range | Σw≠1; ∃ factors: round(Σs·w)>100 |
| `CONF-NEUTRAL-REFUTED` | all-neutral factors do not aggregate to the neutral value (base+RSI+Stoch → 59, with micro/SMC → higher) | s_i=50 ∀i ⇒ score=round(50·Σw)≠50 |
| `CLASS-FILTER-REFUTED` | classifySignal can emit a directional action that passesFilter rejects (engine silently downgrades to HOLD) | ∃c: passesFilter(c, classify(c)) = false |
| `CLASS-MONOTONE-REFUTED` | classification is not monotone in factor scores: +2 on one factor downgrades SHORT→WEAK_SHORT | ∃c,c′: c′≥c componentwise ∧ rank(classify(c′))<rank(classify(c)) |
| `TPSL-FLAT-REFUTED` | zero ATR collapses TP and SL onto the entry price | atr=0 ⇒ TP=SL=price |
| `TPSL-RR-DOC-REFUTED` | position type's R:R never reaches its documented 3:1–5:1 band (actual 2.67–3.00) | ∀regime: rr(position)∈[2.67,3.00] ⊄ [3,5] |
| `BUILD-WEIGHTSUM-REFUTED` | emitted factor weights never sum to 1 (1.18–1.75 depending on optional factors) | Σw>1 for all emitted signals |
| `BUILD-CONFLUENCE-RANGE-REFUTED` | a real signal emits confluence 119, outside the documented 0-100 | ∃signal: confluence>100 |
| `REGIME-EXCLUSIVE-REFUTED` | trendingUp/trendingDown predicates are not mutually exclusive under moderate ADX (overlapping ORs); ordering silently prefers up | ∃inputs: trendingUp∧trendingDown |
| `TF-CUSTOM-SUM-REFUTED` | custom profiles bypass the documented re-normalisation when final clamps fire (sums 115/118) | ∃profile: Σapply(p)≠100 |
| `TF-SANITIZE-NO-NORMALISE-REFUTED` | sanitizeStrategyConfig clamps each weight to [0,60] but never normalises the sum (all-60 → 300) | Σsanitize(p) unbounded up to 300 |
| `TF-CAP-REFUTED` | the 45%-per-factor principle is exceeded by the default position profile in trend regimes (47%) | ∃profile: max(w)>45 |
| `BT-OUTCOME-PNL-REFUTED` | gap through a level makes exit reason contradict PnL sign (LOSS with +PnL) and directionCorrect disagree with the WIN label; blocked-quality signals are counted as tradable | ∃s: outcome=LOSS ∧ pnl>0; directionCorrect≠(outcome=WIN) |
| `CHART-CANDLES-REFUTED` | half-interval spans are direction-dependent (Math.round tie-breaking), so full symmetry fails | candleCount(0,1500,1000)=2 ≠ candleCount(1500,0,1000)=1 |
| `CHART-DRAWING-ID-REFUTED` | drawing ids are only Date.now()+Math.random(), so uniqueness relies on clock/random; deterministic collision under frozen stubs | frozen stubs ⇒ id1=id2 |
| `PAPER-LEV-CAP-REFUTED` | documented per-trading-type maxLeverage is not enforced by the paper engine (position+100x accepted) | ∃trade: leverage>maxLeverage(tradingType) |
| `PAPER-DRAWDOWN-REFUTED` | stats.maxDrawdown returns min PnL instead of a drawdown, so it is negative after any loss | maxDrawdown=min(minPnl)<0 |

Suspicion #2 from the brief (stochRSI alignment/look-ahead) is **not** in this table: it
was tested and **refuted as a suspicion** (`IND-STOCH-SUSPICION-REFUTED`) — the mapping is
causal and correctly aligned; only an unused local array is dead code.

## 4. Counterexample catalogue (`reports/invariants/counterexamples/`)

| File | ID | Severity | Finding |
|---|---|---|---|
| [adx-seed-nan.json](../reports/invariants/counterexamples/adx-seed-nan.json) | `ADX-1` | high | adx() returned all-NaN for every input — FIXED (seed now [0]) |
| [atr-period1-nan.json](../reports/invariants/counterexamples/atr-period1-nan.json) | `ATR-1` | low (Lead shortlisted fix) | atr(period=1) returned all-NaN — FIXED (explicit TR passthrough branch) |
| [backtest-gap-exit.json](../reports/invariants/counterexamples/backtest-gap-exit.json) | `BT-1` | high (win-rate integrity) | gap through the stop produces outcome=LOSS with positive PnL; blocked-quality signals are also counted as tradable |
| [classifier-monotonicity.json](../reports/invariants/counterexamples/classifier-monotonicity.json) | `CLASS-2` | low (design: conflict gate) | classification is not monotone in factor scores: +2 on one factor downgrades SHORT to WEAK_SHORT |
| [classifier-passfilter.json](../reports/invariants/counterexamples/classifier-passfilter.json) | `CLASS-1` | medium (internally masked by builder fallback) | classifySignal can emit a directional action that passesFilter rejects |
| [confluence-scale.json](../reports/invariants/counterexamples/confluence-scale.json) | `CONF-1` | high (product decision required) | calculateConfluence is a weighted SUM with sum(weights) up to 1.75, not a weighted mean; confluence exceeds its documented 0-100 contract |
| [coverage-guardrail-noop.json](../reports/invariants/counterexamples/coverage-guardrail-noop.json) | `GUARD-1` | none (harmless dead path) | applyCoverageGuardrail is a no-op on every classifySignal output |
| [factor-bullish-flag.json](../reports/invariants/counterexamples/factor-bullish-flag.json) | `FACTOR-1` | low | RSI/STOCH_RSI factor.bullish contradicts the documented 'true if score > 50' contract |
| [misc-edge-sentinels.json](../reports/invariants/counterexamples/misc-edge-sentinels.json) | `MISC-1` | low | collection of edge-case sentinel behaviours pinned by the suite |
| [paper-trading-math.json](../reports/invariants/counterexamples/paper-trading-math.json) | `PAPER-1` | medium | paper engine ignores documented per-trading-type leverage caps and reports min-PnL as 'maxDrawdown' |
| [regime-mutual-exclusion.json](../reports/invariants/counterexamples/regime-mutual-exclusion.json) | `REGIME-1` | low | trendingUp and trendingDown predicates are not mutually exclusive (partial-alignment ORs overlap) |
| [rsi-exactly-100.json](../reports/invariants/counterexamples/rsi-exactly-100.json) | `RSI-2` | low | rsi() bounds are [0,100] inclusive; exactly 100 is reachable in floating point |
| [rsi-wilder-mismatch.json](../reports/invariants/counterexamples/rsi-wilder-mismatch.json) | `RSI-1` | medium (documented comment vs implementation) | rsi() is Cutler-style rolling SMA, not Wilder-smoothed |
| [signal-id-collision.json](../reports/invariants/counterexamples/signal-id-collision.json) | `ID-1` | medium (Lead shortlisted fix) | signal id Date.now() collisions — FIXED (monotonic sequence suffix) |
| [stochrsi-suspicion-refuted.json](../reports/invariants/counterexamples/stochrsi-suspicion-refuted.json) | `STOCH-REFUTED` | none | stochRSI alignment/NaN/causality suspicion REFUTED |
| [thinking-framework-weight-sum.json](../reports/invariants/counterexamples/thinking-framework-weight-sum.json) | `TF-1` | medium (product decision required) | applyThinkingFramework's 'Re-normalizes weights to ~100' contract fails for custom profiles because final safety clamps run after renormalisation |
| [tpsl-position-rr.json](../reports/invariants/counterexamples/tpsl-position-rr.json) | `TPSL-1` | low (config semantics; Lead: not fixing) | position trading type R:R never reaches its documented 3:1-5:1 target band |

## 5. Quantified impact of the two product-level refutations

### 5.1 Fixing ADX (APPLIED 2026-12-03 — see §9)

The delta below was measured **before** applying the fix (live all-NaN adx vs patched adx on a
paired 160-signal battery); it is retained as the change-size evidence for the commit. The
post-fix contract is machine-checked by `I-ADX-CONTRACT` / `I-ADX-TREND`.

Paired battery: **160** signals (120 bars, 4 trading types), live adx vs patched adx.

| Metric | Value |
|---|---|
| Action changes | **8 / 160** (5%) |
| Regime changes | **8 / 160** (5%) |
| Confidence delta (all signals) | mean 0.19, min -35, max 38, changed 134 |
| Confluence delta | mean -0.15, range [-7, 7] |
| TREND factor delta | mean -0.43, range [-15, 15] |

Action transitions: `{'WEAK_LONG -> HOLD': 6, 'HOLD -> WEAK_LONG': 1, 'HOLD -> WEAK_SHORT': 1}`; regime transitions: `{'TRENDING_UP -> RANGING': 3, 'TRENDING_DOWN -> RANGING': 4, 'TRENDING_DOWN -> VOLATILE': 1}`.

### 5.2 If confluence were normalised (NOT fixed — product decision)

| Battery | Raw weight-sum | Raw confluence >100 | Action flips if normalised |
|---|---|---|---|
| 160 signals, no microstructure | mean 1.387, max 1.4200000000000004 | 0 | **97 / 160 (60.6%)** |
| 60 signals with orderbook/trades/perps | max 1.75 | **19 / 60 (31.7%)**, max raw 114 | **34 / 60 (56.7%)** |

### 5.3 Custom Thinking Framework profile (product decision)

- Counterexample profile (position): `{'weights': {'trend': 35, 'momentum': 25, 'volatility': 8, 'volume': 25, 'structure': 25}}` → weight sum **118** (should be 100).
- 80-signal paired battery: confluence mean delta **8.51** (range 1..17), confidence mean delta 7.03, action changes **2**.
- Weight sums: custom 1.568 vs baseline 1.389.

### 5.4 Elevated counterexample hunt (fast-check, 20k runs per property)

| Property | Runs | Result | Shrunk counterexample |
|---|---|---|---|
| guardrail is identity on classifySignal outputs | 20000 | PASS | `—` |
| confluence identity round(sum(score*weight)) | 20000 | PASS | `—` |
| HOLD always passes passesFilter | 20000 | PASS | `—` |
| rsi finite inputs stay in [0,100] | 20000 | PASS | `—` |
| sma tail equals window mean | 20000 | PASS | `—` |
| ema recurrence | 20000 | PASS | `—` |
| TP/SL ordering for positive ATR | 20000 | PASS | `—` |
| REFUTED: confluence is always in [0,100] (engine weight set) | 20000 | **COUNTEREXAMPLE** | `[[99,99,40,98,100,74,37,0]]…` |
| REFUTED: factor weights sum to 1 | 20000 | **COUNTEREXAMPLE** | `[[{"name":"TREND","score":0,"weight":0,"detail":"0","bullish":false}]]…` |
| REFUTED: position-type R:R lies in documented [3,5] | 20000 | **COUNTEREXAMPLE** | `[0.01,0.0001,"STRONG_LONG"]…` |
| REFUTED: classifySignal output always passes passesFilter | 20000 | **COUNTEREXAMPLE** | `[[{"name":"TREND","score":0,"weight":0,"detail":"0","bullish":false},{"name":"TREND","score":0,"weight":0,"detail":"1","…` |

All seven HELD invariants survived 20k runs with no counterexample; the four deliberately
false contractions were falsified and shrunk automatically. Raw data:
`reports/invariants/hunt-report.json`.

## 6. Fix-risk classification (aligned with Lead decisions)

| Finding | Severity | Decision | Risk of fix |
|---|---|---|---|
| ADX seed NaN (`ADX-1`) | high | **FIX after perf parity lock** — patch prepared, `it.fails` contract test in place | medium: 5% action / 5% regime changes on battery; re-baseline goldens |
| Backtest gap exit (`BT-1`) | high | **product decision** (needs gap accounting policy) | medium: changes win rate semantics |
| Confluence scale (`CONF-1`) | high | **product decision** | high: 56–61% action flips on battery; thresholds need re-tuning |
| Thinking Framework sums (`TF-1`) | medium | **product decision** | medium: affects any custom profile user |
| Paper maxDrawdown (`PAPER-1`) | medium | **FIX** (shortlisted) | low: metric-only |
| Paper per-type leverage caps (`PAPER-1`) | medium | **FIX** (shortlisted) | low: clamp in openTrade |
| Blocked-signal win-rate double count (`BT-1`) | medium | **FIX** (shortlisted) | low: classification of blocked signals in backtest stats |
| Signal id collision (`ID-1`) | medium | **FIXED 2026-12-03** — monotonic suffix, same-ms uniqueness now asserted | low |
| ATR(period=1) NaN (`ATR-1`) | low | **FIXED 2026-12-03** — explicit TR passthrough | low |
| rsi Cutler vs Wilder (`RSI-1`) | medium | **not fixing** (design choice) | — |
| TP/SL R:R doc targets (`TPSL-1`) | low | **not fixing** (config semantics) | — |
| Classifier non-monotonicity (`CLASS-2`) | low | **not fixing** (designed conflict gate) | — |
| Coverage guardrail no-op (`GUARD-1`) | none | **not fixing** (harmless dead path) | — |
| RSI exactly 100 (`RSI-2`), flat-RSI sentinel, format/∞, S&R empty sentinels, candle asymmetry, drawing-id uniqueness | low | observation only | — |

## 7. Coverage limits and exclusions

- **Excluded — deleted as dead code** (confirmed zero importers; Lead approved deletion): `src/lib/strategy/accuracy-tracker.ts`, `src/lib/utils/risk.ts`, `src/lib/utils/format.ts`. Their invariants (win-rate conservation, ratio bounds, NaN/∞ formatting, round-trip) are documented here as *unenforced by design* because the code no longer exists. `src/lib/eip712.ts` is also dead-listed, so EIP-712 order-hashing invariants are out of scope.
- **Not covered:** React components/hooks that need a DOM or wallet provider; API route handlers and middleware (request/response plumbing, network); Prisma/DB layer; AI provider clients; external API adapters (SoSoValue/SoDEX/Hyperliquid). The paper-trading engine's pure math *is* covered by executing the real hook against a deterministic React stub (see header of `tests/invariants/paper-trading.test.ts`).
- **Bounded generators:** numeric inputs are bounded (prices ∈ [0.01,1e6], periods ∈ [1,60], arrays ≤ 90 bars) to keep the suite < 60 s; invariants about overflow at 1e308 are therefore not tested.
- **Time dependence:** invariants that would depend on wall-clock time are tested with frozen clocks/fake timers (ids, idempotency TTL, rate-limit windows, backtest rolling windows excluded).
- **Suite runtime:** ~2 s for 158 test cases (see `reports/invariants/SUMMARY.md`).

## 8. Reproduction

```bash
cd dashboard
pnpm exec vitest run tests/invariants          # full invariant suite (~2 s)
pnpm exec tsc --noEmit                          # typecheck (includes tests)
pnpm exec eslint tests/invariants               # lint
```

## 9. Fixes applied (2026-12-03)

Applied by the Lead as one semantic commit **after** perf parity was locked
(`2dbced0 (2dbced09289411c6fc25dbef81aee48827fd399e)`; cite this hash in external reports). Perf goldens are regenerated separately.

| ID | Change | Files | Test changes |
|---|---|---|---|
| ADX-1 | Wilder seed `plusDM/minusDM` `[NaN]` → `[0]` (bar 0 has no directional movement) | `src/lib/strategy/signal-engine-v2/indicator-engine.ts` | `I-ADX-FIX-PENDING` → `I-ADX-CONTRACT`; two REFUTED ADX tests replaced; new `I-ADX-TREND`; `I-TREND-ADX-CONTRIBUTION` now asserts live reachability |
| ATR-1 | explicit `period === 1` true-range passthrough | `src/lib/strategy/indicators.ts` | `I-ATR-PERIOD1-REFUTED` → `I-ATR-PERIOD1` |
| ID-1 | module-level monotonic sequence appended to `Date.now()` id suffix, format `v2-<base>-<ms>-<seq>` | `src/lib/strategy/signal-engine-v2/signal-builder.ts` | `I-BUILD-ID-DETERMINISM-REFUTED` → `I-BUILD-ID-UNIQUE` + updated format regex |

Post-fix re-verification: **157/157 invariant tests pass** (no expected-fail), `tsc --noEmit` and
`eslint tests/invariants` clean for this suite. Counterexample artifacts for the three fixed bugs are
retained with `"status": "FIXED"` and post-fix evidence (`reports/invariants/fixes-applied.json`).

Machine-readable artifacts: `reports/invariants/adx-fix-delta.json`,
`reports/invariants/confluence-normalisation-impact.json`,
`reports/invariants/custom-profile-impact.json`,
`reports/invariants/counterexamples/*.json`.

