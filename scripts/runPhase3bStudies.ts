/**
 * Phase 3B Stage 2: Comprehensive Offline Research Studies (Parts 1.1, 2, 3, 4, 5)
 * Runs strictly from cached historical candles (zero network calls, zero production changes).
 */
import fs from 'fs';
import path from 'path';
import { buildMultiTimeframeReplayDatasets } from '../src/backtest/historicalDataFetcher';
import {
  ALL_ACTIVE_STRATEGIES,
  ActiveStrategyId,
  ExitProfileMode,
} from '../src/backtest/adapters';
import {
  COST_SCENARIOS,
  SLIPPAGE_SENSITIVITY_BPS,
  withSlippageBps,
} from '../src/backtest/costModel';
import {
  ReplayDataset,
  ReplayResult,
  runUnifiedReplay,
} from '../src/backtest/replayEngine';
import { computeStatisticalSummary } from '../src/backtest/statistics';
import { PHASE3B_SYMBOLS } from './fetchPhase3bData';

function pickMetrics(r: ReplayResult) {
  const stats = computeStatisticalSummary(r.trades, 300);
  const topRejects = Object.entries(r.rejectCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  return {
    label: r.configLabel,
    timeframe: r.timeframe,
    parity: r.regimeParityMode,
    overall: r.overall,
    byDirection: r.byDirection,
    byStrategy: r.byStrategy,
    byRegime: r.byRegime,
    byStrategyAndRegime: r.byStrategyAndRegime,
    byMacroColor: r.byMacroColor,
    byExitReason: r.byExitReason,
    executionDiagnostics: r.executionDiagnostics,
    stats: {
      effectiveN: stats.effectiveIndependentClusters,
      wrCI95: stats.winRateCI95Pct,
      expCI95: stats.expectancyCI95R,
      clusterExpCI95: stats.clusterAdjustedExpectancyCI95R,
      outliers: stats.outliers,
    },
    topRejects,
  };
}

function fmtLine(label: string, r: ReplayResult): string {
  const o = r.overall;
  return (
    `${label.padEnd(42)} | N=${String(o.trades).padStart(4)} | WR=${o.winRatePct.toFixed(1).padStart(5)}% | ` +
    `Gross=${o.grossProfitR.toFixed(2).padStart(7)}R | Cost=${o.totalCostR.toFixed(2).padStart(6)}R (${o.avgCostShareOf1RPct.toFixed(1)}%1R) | ` +
    `Net=${o.netProfitR.toFixed(2).padStart(7)}R | Exp=${o.expectancyR.toFixed(3).padStart(7)}R | PF=${o.profitFactor.toFixed(2).padStart(5)} | ` +
    `SL=${o.avgStopDistancePct.toFixed(2)}% | MFE=${o.avgMfeR.toFixed(2)} | Hold=${(o.avgHoldMinutes / 60).toFixed(1)}h`
  );
}

async function main() {
  const t0 = Date.now();
  const settings = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'settings.json'), 'utf-8'));
  const valMeta = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), '.backtest_cache', 'phase3b_dataset_validation.json'), 'utf-8')
  );
  const anchorEndMs = new Date(valMeta.anchorEndIso).getTime();

  const ds15m180 = (
    await buildMultiTimeframeReplayDatasets(PHASE3B_SYMBOLS, {
      timeframe: '15m',
      daysBack: 180,
      useCache: true,
      endTimeMs: anchorEndMs,
    })
  ).datasets;

  const ds1h365 = (
    await buildMultiTimeframeReplayDatasets(PHASE3B_SYMBOLS, {
      timeframe: '1h',
      daysBack: 365,
      useCache: true,
      endTimeMs: anchorEndMs,
    })
  ).datasets;

  // Exact common 180d 1h window matching 15m start timestamp
  const common180StartSec = Math.floor(new Date(valMeta.validation15m180.commonStartIso).getTime() / 1000);
  const ds1h180: ReplayDataset[] = ds1h365.map(d => ({
    ...d,
    execCandles: d.execCandles.filter(c => c.time >= common180StartSec),
    btcExecCandles: d.btcExecCandles?.filter(c => c.time >= common180StartSec),
  }));

  // Primary realistic DMA cost model: verified current raw DMA fee (0.015%/side, 0% GST) + assumed 10 bps/side slippage
  const costDmaCurrent = COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW;
  const costDmaHistAvg = COST_SCENARIOS.COINSWITCH_DMA_HISTORICAL_AVG;
  const costConfigV2 = COST_SCENARIOS.COINSWITCH_CONFIGURED_V2;

  const results: Record<string, any> = {
    meta: {
      anchorEndIso: valMeta.anchorEndIso,
      symbols: PHASE3B_SYMBOLS,
      primaryCostModel: costDmaCurrent,
      secondaryCostModels: { costDmaHistAvg, costConfigV2 },
    },
  };

  console.log('\n=== PART 1.1: PRODUCTION PARITY (PRODUCTION_EXACT vs EXPERIMENTAL_RANGE_FIX) ===');
  const p15Prod = runUnifiedReplay(ds15m180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: '15m_180d_PRODUCTION_EXACT', regimeParityMode: 'PRODUCTION_EXACT' },
  });
  const p15Fix = runUnifiedReplay(ds15m180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: '15m_180d_EXPERIMENTAL_RANGE_FIX', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
  });
  const p1hProd = runUnifiedReplay(ds1h365, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: '1h_365d_PRODUCTION_EXACT', regimeParityMode: 'PRODUCTION_EXACT' },
  });
  const p1hFix = runUnifiedReplay(ds1h365, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: '1h_365d_EXPERIMENTAL_RANGE_FIX', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
  });
  console.log(fmtLine('15m 180d PRODUCTION_EXACT', p15Prod));
  console.log(fmtLine('15m 180d EXPERIMENTAL_RANGE_FIX', p15Fix));
  console.log(fmtLine('1h  365d PRODUCTION_EXACT', p1hProd));
  console.log(fmtLine('1h  365d EXPERIMENTAL_RANGE_FIX', p1hFix));
  results.part1_parity = {
    m15_180d_prod: pickMetrics(p15Prod),
    m15_180d_rangeFix: pickMetrics(p15Fix),
    h1_365d_prod: pickMetrics(p1hProd),
    h1_365d_rangeFix: pickMetrics(p1hFix),
  };

  console.log('\n=== PART 2: TIMEFRAME COMPARISON (Common 180d + Full 365d) ===');
  const cfgA_180 = p15Prod;
  const cfgB_180 = runUnifiedReplay(ds1h180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: 'Config_B_1h_4h_1d_180d', regimeParityMode: 'PRODUCTION_EXACT' },
  });
  const cfgB_180_fix = runUnifiedReplay(ds1h180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: 'Config_B_1h_4h_1d_180d_RangeFix', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
  });
  const cfgB_365_wideSl = runUnifiedReplay(ds1h365, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: 'Config_B_1h_365d_MaxStop8Pct',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      maxStopDistancePctOverride: 8.0,
    },
  });
  const cfgC_180 = runUnifiedReplay(ds15m180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: 'Config_C_15m_Strict_1h_4h_Align',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      htfDirectionalAlignment: 'COIN_AND_BTC_HTF',
      htfMacroAlignment: 'DIRECTION_AND_MACRO',
    },
  });
  const cfgD_180 = runUnifiedReplay(ds1h180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: 'Config_D_1h_PullbackRetest_180d',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      requireStructuralPullback: true,
      htfDirectionalAlignment: 'COIN_AND_BTC_HTF',
    },
  });
  const cfgD_365 = runUnifiedReplay(ds1h365, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: 'Config_D_1h_PullbackRetest_365d',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      requireStructuralPullback: true,
      htfDirectionalAlignment: 'COIN_AND_BTC_HTF',
    },
  });
  const cfgD_365_macro = runUnifiedReplay(ds1h365, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: 'Config_D_1h_Strict_4h_1d_Macro_365d',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      requireStructuralPullback: true,
      htfDirectionalAlignment: 'COIN_AND_BTC_HTF',
      htfMacroAlignment: 'DIRECTION_AND_MACRO',
    },
  });

  for (const [lbl, r] of [
    ['Config A: 15m/1h/4h (180d PROD)', cfgA_180],
    ['Config B: 1h/4h/1d (180d PROD)', cfgB_180],
    ['Config B: 1h/4h/1d (180d RangeFix)', cfgB_180_fix],
    ['Config C: 15m Strict 1h+4h (180d)', cfgC_180],
    ['Config D: 1h Pullback+HTF (180d)', cfgD_180],
    ['Config B: 1h/4h/1d (365d RangeFix)', p1hFix],
    ['Config B: 1h 365d MaxStop 8%', cfgB_365_wideSl],
    ['Config D: 1h Pullback+HTF (365d)', cfgD_365],
    ['Config D+: 1h Strict 4h+1d (365d)', cfgD_365_macro],
  ] as const) {
    console.log(fmtLine(lbl, r));
  }

  results.part2_timeframes = {
    cfgA_15m_180d_prod: pickMetrics(cfgA_180),
    cfgA_15m_180d_fix: pickMetrics(p15Fix),
    cfgB_1h_180d_prod: pickMetrics(cfgB_180),
    cfgB_1h_180d_fix: pickMetrics(cfgB_180_fix),
    cfgC_15m_strict_180d: pickMetrics(cfgC_180),
    cfgD_1h_pullback_180d: pickMetrics(cfgD_180),
    cfgB_1h_365d_prod: pickMetrics(p1hProd),
    cfgB_1h_365d_fix: pickMetrics(p1hFix),
    cfgB_1h_365d_wideSl: pickMetrics(cfgB_365_wideSl),
    cfgD_1h_pullback_365d: pickMetrics(cfgD_365),
    cfgD_1h_strictMacro_365d: pickMetrics(cfgD_365_macro),
  };

  console.log('\n=== PART 3: EXECUTION METHODS & COST SENSITIVITY ===');
  const exec15mMarket = p15Fix;
  const exec15mLimit = runUnifiedReplay(ds15m180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: '15m_180d_LIMIT_RETEST_ESTIMATE',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      executionMethod: 'LIMIT_RETEST',
      limitRetestOffsetR: 0.25,
      limitRetestTtlBars: 3,
      limitTouchOnlyFillRatio: 0.5,
    },
  });
  const exec15mCond = runUnifiedReplay(ds15m180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: '15m_180d_CONDITIONAL_BREAKOUT',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      executionMethod: 'CONDITIONAL_BREAKOUT',
      conditionalBreakoutTtlBars: 2,
    },
  });

  const exec1hMarket = p1hFix;
  const exec1hLimit = runUnifiedReplay(ds1h365, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: '1h_365d_LIMIT_RETEST_ESTIMATE',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      executionMethod: 'LIMIT_RETEST',
      limitRetestOffsetR: 0.25,
      limitRetestTtlBars: 3,
      limitTouchOnlyFillRatio: 0.5,
    },
  });
  const exec1hCond = runUnifiedReplay(ds1h365, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: '1h_365d_CONDITIONAL_BREAKOUT',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      executionMethod: 'CONDITIONAL_BREAKOUT',
      conditionalBreakoutTtlBars: 2,
    },
  });

  for (const [lbl, r] of [
    ['15m MARKET_NEXT_OPEN (180d)', exec15mMarket],
    ['15m LIMIT_RETEST [EST] (180d)', exec15mLimit],
    ['15m CONDITIONAL_BREAKOUT (180d)', exec15mCond],
    ['1h  MARKET_NEXT_OPEN (365d)', exec1hMarket],
    ['1h  LIMIT_RETEST [EST] (365d)', exec1hLimit],
    ['1h  CONDITIONAL_BREAKOUT (365d)', exec1hCond],
  ] as const) {
    const ed = r.executionDiagnostics;
    console.log(
      fmtLine(lbl, r) +
      ` | fill=${ed.fillRatePct}% (full=${ed.ordersFilledFull},part=${ed.ordersFilledPartial},canc=${ed.ordersCancelledUnfilled},missW=${ed.missedWinnersCount},advSL=${ed.immediateAdverseStopRatePct}%)`
    );
  }

  // Slippage sensitivity (5, 10, 15, 25 bps) + Fee schedule comparison on 15m 180d and 1h 365d
  const costGrid15m: any[] = [];
  const costGrid1h: any[] = [];
  for (const [schedKey, sched] of [
    ['DMA_CURRENT_RAW_0.015', costDmaCurrent],
    ['DMA_HIST_AVG_0.0247', costDmaHistAvg],
    ['CONFIGURED_V2_0.05_GST', costConfigV2],
  ] as const) {
    for (const bps of SLIPPAGE_SENSITIVITY_BPS) {
      const cm = withSlippageBps(sched, bps);
      const r15 = runUnifiedReplay(ds15m180, {
        strategies: ALL_ACTIVE_STRATEGIES,
        settings,
        costModel: cm,
        experiment: { name: `15m_${schedKey}_${bps}bps`, regimeParityMode: 'PRODUCTION_EXACT' },
      });
      const r1h = runUnifiedReplay(ds1h365, {
        strategies: ALL_ACTIVE_STRATEGIES,
        settings,
        costModel: cm,
        experiment: { name: `1h_${schedKey}_${bps}bps`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
      });
      costGrid15m.push({ schedule: schedKey, bps, overall: r15.overall });
      costGrid1h.push({ schedule: schedKey, bps, overall: r1h.overall });
    }
  }

  results.part3_execution = {
    m15_market: pickMetrics(exec15mMarket),
    m15_limitRetestEstimate: pickMetrics(exec15mLimit),
    m15_conditionalBreakout: pickMetrics(exec15mCond),
    h1_market: pickMetrics(exec1hMarket),
    h1_limitRetestEstimate: pickMetrics(exec1hLimit),
    h1_conditionalBreakout: pickMetrics(exec1hCond),
    costGrid15m,
    costGrid1h,
  };

  console.log('\n=== PART 4: INDEPENDENT STRATEGY & SPECIAL DIAGNOSTICS ===');
  const stratStandalone15m: Record<string, any> = {};
  const stratStandalone1h: Record<string, any> = {};
  const stratMatrix15m: Record<string, any> = {};
  const stratMatrix1h: Record<string, any> = {};

  for (const strat of ALL_ACTIVE_STRATEGIES) {
    const s15Mat = runUnifiedReplay(ds15m180, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: true,
      experiment: { name: `15m_MATRIX_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const s15Free = runUnifiedReplay(ds15m180, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: false,
      experiment: { name: `15m_STANDALONE_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const s1hMat = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: true,
      experiment: { name: `1h_MATRIX_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const s1hFree = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: false,
      experiment: { name: `1h_STANDALONE_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });

    stratMatrix15m[strat] = pickMetrics(s15Mat);
    stratStandalone15m[strat] = pickMetrics(s15Free);
    stratMatrix1h[strat] = pickMetrics(s1hMat);
    stratStandalone1h[strat] = pickMetrics(s1hFree);

    console.log(fmtLine(`15m MATRIX     ${strat}`, s15Mat));
    console.log(fmtLine(`15m STANDALONE ${strat}`, s15Free));
    console.log(fmtLine(`1h  MATRIX     ${strat}`, s1hMat));
    console.log(fmtLine(`1h  STANDALONE ${strat}`, s1hFree));
  }

  // Targeted Strategy Deep Dives (Part 4 specific questions)
  const deepDives: Record<string, any> = {};
  const ddSpecs: Array<{ key: string; ds: ReplayDataset[]; strats: ActiveStrategyId[]; matrix: boolean; exp: any }> = [
    // DELTA_CLIMAX: raw vs strict 2-candle on 15m and 1h
    { key: 'DELTA_15m_STRICT', ds: ds15m180, strats: ['DELTA_CLIMAX'], matrix: true, exp: { name: 'DELTA_15m_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    { key: 'DELTA_1h_STRICT', ds: ds1h365, strats: ['DELTA_CLIMAX'], matrix: true, exp: { name: 'DELTA_1h_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    { key: 'DELTA_1h_STRICT_FREE', ds: ds1h365, strats: ['DELTA_CLIMAX'], matrix: false, exp: { name: 'DELTA_1h_STRICT_FREE', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    // VCB: relaxed research diagnosis on 15m and 1h
    { key: 'VCB_15m_RELAXED', ds: ds15m180, strats: ['VCB'], matrix: false, exp: { name: 'VCB_15m_RELAXED', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', vcbResearchRelaxed: true } },
    { key: 'VCB_1h_RELAXED', ds: ds1h365, strats: ['VCB'], matrix: false, exp: { name: 'VCB_1h_RELAXED', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', vcbResearchRelaxed: true } },
    // COIL_BREAKOUT: strict confirmation + 1h + limit retest
    { key: 'COIL_15m_STRICT', ds: ds15m180, strats: ['COIL_BREAKOUT'], matrix: true, exp: { name: 'COIL_15m_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true } },
    { key: 'COIL_1h_STRICT', ds: ds1h365, strats: ['COIL_BREAKOUT'], matrix: true, exp: { name: 'COIL_1h_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true } },
    { key: 'COIL_1h_STRICT_HTF', ds: ds1h365, strats: ['COIL_BREAKOUT'], matrix: false, exp: { name: 'COIL_1h_STRICT_HTF', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true, htfDirectionalAlignment: 'COIN_AND_BTC_HTF' } },
    // RANGE_REGIME_V1: 1h + structural range targets vs Fib
    { key: 'RANGE_15m_STRUCT_EXIT', ds: ds15m180, strats: ['RANGE_REGIME_V1'], matrix: true, exp: { name: 'RANGE_15m_STRUCT_EXIT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'RANGE_1h_STRUCT_EXIT', ds: ds1h365, strats: ['RANGE_REGIME_V1'], matrix: true, exp: { name: 'RANGE_1h_STRUCT_EXIT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'RANGE_1h_FREE_STRUCT_EXIT', ds: ds1h365, strats: ['RANGE_REGIME_V1'], matrix: false, exp: { name: 'RANGE_1h_FREE_STRUCT_EXIT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    // TREND_PULLBACK: 1h + HTF alignment + pullback location + trend runner exit
    { key: 'TREND_15m_HTF_BTC', ds: ds15m180, strats: ['TREND_PULLBACK'], matrix: true, exp: { name: 'TREND_15m_HTF_BTC', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', htfDirectionalAlignment: 'COIN_AND_BTC_HTF' } },
    { key: 'TREND_1h_HTF_BTC', ds: ds1h365, strats: ['TREND_PULLBACK'], matrix: false, exp: { name: 'TREND_1h_HTF_BTC', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', htfDirectionalAlignment: 'COIN_AND_BTC_HTF' } },
    { key: 'TREND_1h_MACRO_RUNNER', ds: ds1h365, strats: ['TREND_PULLBACK'], matrix: false, exp: { name: 'TREND_1h_MACRO_RUNNER', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', htfDirectionalAlignment: 'COIN_AND_BTC_HTF', htfMacroAlignment: 'DIRECTION_AND_MACRO', exitProfileMode: 'TREND_RUNNER_EXITS' } },
    // LSR: minRR 3.0 vs 2.0, edgeZone 15% vs 30%, 15m vs 1h
    { key: 'LSR_15m_RR2_E30', ds: ds15m180, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_15m_RR2_E30', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30 } },
    { key: 'LSR_1h_RR3_E15', ds: ds1h365, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR3_E15', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 3.0, lsrEdgeZonePct: 15 } },
    { key: 'LSR_1h_RR2_E30', ds: ds1h365, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR2_E30', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30 } },
    { key: 'LSR_1h_RR2_E30_STRUCT', ds: ds1h365, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR2_E30_STRUCT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30, exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
  ];

  console.log('\n--- Targeted Strategy Deep Dives ---');
  for (const spec of ddSpecs) {
    const r = runUnifiedReplay(spec.ds, {
      strategies: spec.strats,
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: spec.matrix,
      experiment: spec.exp,
    });
    deepDives[spec.key] = pickMetrics(r);
    console.log(fmtLine(spec.key, r));
  }

  results.part4_strategies = {
    matrix15m: stratMatrix15m,
    standalone15m: stratStandalone15m,
    matrix1h: stratMatrix1h,
    standalone1h: stratStandalone1h,
    deepDives,
  };

  console.log('\n=== PART 5: EXIT MANAGEMENT RESEARCH (15m 180d & 1h 365d) ===');
  const exitModes: ExitProfileMode[] = [
    'PRODUCTION_FIB',
    'EARLY_PROGRESSIVE_LOCK',
    'PARTIAL_50_AT_1_5R',
    'PARTIAL_35_AT_1_2R',
    'RANGE_STRUCTURAL_EXITS',
    'TREND_RUNNER_EXITS',
    'STRATEGY_SPECIFIC_FIB',
    'EARLIER_STAGNATION',
  ];
  const exit15m: Record<string, any> = {};
  const exit1h: Record<string, any> = {};
  for (const em of exitModes) {
    const r15 = runUnifiedReplay(ds15m180, {
      strategies: ALL_ACTIVE_STRATEGIES,
      settings,
      costModel: costDmaCurrent,
      experiment: { name: `EXIT_15m_${em}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: em },
    });
    const r1h = runUnifiedReplay(ds1h365, {
      strategies: ALL_ACTIVE_STRATEGIES,
      settings,
      costModel: costDmaCurrent,
      experiment: { name: `EXIT_1h_${em}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: em },
    });
    exit15m[em] = pickMetrics(r15);
    exit1h[em] = pickMetrics(r1h);
    console.log(fmtLine(`15m EXIT ${em}`, r15) + ` | CapEff=${r15.overall.avgCaptureEfficiency ?? 'n/a'}`);
    console.log(fmtLine(`1h  EXIT ${em}`, r1h) + ` | CapEff=${r1h.overall.avgCaptureEfficiency ?? 'n/a'}`);
  }
  results.part5_exits = { exit15m, exit1h };

  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_studies.json');
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
  console.log(`\nSaved Phase 3B Studies to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
