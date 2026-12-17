/**
 * Phase 3B Parts 4 & 5 Runner (Strategy & Regime Deep Dive + Exit Management Research)
 * Purely cache-backed, zero network calls.
 */
import fs from 'fs';
import path from 'path';
import { buildMultiTimeframeReplayDatasets } from '../src/backtest/historicalDataFetcher';
import {
  ALL_ACTIVE_STRATEGIES,
  ActiveStrategyId,
  ExitProfileMode,
} from '../src/backtest/adapters';
import { COST_SCENARIOS } from '../src/backtest/costModel';
import { ReplayDataset, ReplayResult, runUnifiedReplay } from '../src/backtest/replayEngine';
import { computeStatisticalSummary } from '../src/backtest/statistics';

const SYMBOLS = [
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'ADAUSDT',
];

function pickMetrics(r: ReplayResult) {
  const stats = computeStatisticalSummary(r.trades, 250);
  const topRejects = Object.entries(r.rejectCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  return {
    label: r.configLabel,
    timeframe: r.timeframe,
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
      outliers: stats.outliers,
    },
    topRejects,
  };
}

function fmtLine(label: string, r: ReplayResult): string {
  const o = r.overall;
  return (
    `${label.padEnd(34)} | N=${String(o.trades).padStart(4)} | WR=${o.winRatePct.toFixed(1).padStart(5)}% | ` +
    `Gross=${o.grossProfitR.toFixed(2).padStart(7)}R | Net=${o.netProfitR.toFixed(2).padStart(7)}R | ` +
    `Exp=${o.expectancyR.toFixed(3).padStart(7)}R | PF=${o.profitFactor.toFixed(2).padStart(5)} | ` +
    `MFE=${o.avgMfeR.toFixed(2)} | Cap=${o.avgCaptureEfficiency !== null ? o.avgCaptureEfficiency.toFixed(2) : ' n/a'} | Hold=${(o.avgHoldMinutes / 60).toFixed(1)}h`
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
    await buildMultiTimeframeReplayDatasets(SYMBOLS, { timeframe: '15m', daysBack: 180, useCache: true, endTimeMs: anchorEndMs })
  ).datasets;
  const ds1h365 = (
    await buildMultiTimeframeReplayDatasets(SYMBOLS, { timeframe: '1h', daysBack: 365, useCache: true, endTimeMs: anchorEndMs })
  ).datasets;

  const costDmaCurrent = COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW;

  console.log('=== PART 4A: 6 STRATEGIES INDEPENDENTLY (15m 180d & 1h 365d) ===');
  const matrix15m: Record<string, any> = {};
  const standalone15m: Record<string, any> = {};
  const matrix1h: Record<string, any> = {};
  const standalone1h: Record<string, any> = {};
  const cond1h: Record<string, any> = {};

  for (const strat of ALL_ACTIVE_STRATEGIES) {
    const m15 = runUnifiedReplay(ds15m180, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: true,
      experiment: { name: `15m_MAT_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const f15 = runUnifiedReplay(ds15m180, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: false,
      experiment: { name: `15m_FREE_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const m1h = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: true,
      experiment: { name: `1h_MAT_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const f1h = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: false,
      experiment: { name: `1h_FREE_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const c1h = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: false,
      experiment: {
        name: `1h_COND_${strat}`,
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        executionMethod: 'CONDITIONAL_BREAKOUT',
        conditionalBreakoutTtlBars: 2,
      },
    });
    matrix15m[strat] = pickMetrics(m15);
    standalone15m[strat] = pickMetrics(f15);
    matrix1h[strat] = pickMetrics(m1h);
    standalone1h[strat] = pickMetrics(f1h);
    cond1h[strat] = pickMetrics(c1h);

    console.log(fmtLine(`15m MAT  ${strat}`, m15));
    console.log(fmtLine(`15m FREE ${strat}`, f15));
    console.log(fmtLine(`1h  MAT  ${strat}`, m1h));
    console.log(fmtLine(`1h  FREE ${strat}`, f1h));
    console.log(fmtLine(`1h  COND ${strat}`, c1h));
  }

  console.log('\n=== PART 4B: TARGETED STRATEGY DEEP DIVES ===');
  const deepDives: Record<string, any> = {};
  const ddSpecs: Array<{ key: string; ds: ReplayDataset[]; strats: ActiveStrategyId[]; matrix: boolean; exp: any }> = [
    { key: 'DELTA_15m_STRICT', ds: ds15m180, strats: ['DELTA_CLIMAX'], matrix: true, exp: { name: 'DELTA_15m_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    { key: 'DELTA_1h_STRICT', ds: ds1h365, strats: ['DELTA_CLIMAX'], matrix: true, exp: { name: 'DELTA_1h_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    { key: 'DELTA_1h_STRICT_COND', ds: ds1h365, strats: ['DELTA_CLIMAX'], matrix: false, exp: { name: 'DELTA_1h_STRICT_COND', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true, executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2 } },
    { key: 'VCB_15m_RELAXED', ds: ds15m180, strats: ['VCB'], matrix: false, exp: { name: 'VCB_15m_RELAXED', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', vcbResearchRelaxed: true } },
    { key: 'VCB_1h_RELAXED', ds: ds1h365, strats: ['VCB'], matrix: false, exp: { name: 'VCB_1h_RELAXED', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', vcbResearchRelaxed: true } },
    { key: 'COIL_15m_STRICT', ds: ds15m180, strats: ['COIL_BREAKOUT'], matrix: true, exp: { name: 'COIL_15m_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true } },
    { key: 'COIL_1h_STRICT', ds: ds1h365, strats: ['COIL_BREAKOUT'], matrix: true, exp: { name: 'COIL_1h_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true } },
    { key: 'COIL_1h_STRICT_COND', ds: ds1h365, strats: ['COIL_BREAKOUT'], matrix: false, exp: { name: 'COIL_1h_STRICT_COND', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true, executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2 } },
    { key: 'RANGE_15m_STRUCT_EXIT', ds: ds15m180, strats: ['RANGE_REGIME_V1'], matrix: true, exp: { name: 'RANGE_15m_STRUCT_EXIT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'RANGE_1h_STRUCT_EXIT', ds: ds1h365, strats: ['RANGE_REGIME_V1'], matrix: true, exp: { name: 'RANGE_1h_STRUCT_EXIT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'RANGE_1h_FREE_STRUCT', ds: ds1h365, strats: ['RANGE_REGIME_V1'], matrix: false, exp: { name: 'RANGE_1h_FREE_STRUCT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'RANGE_1h_COND_STRUCT', ds: ds1h365, strats: ['RANGE_REGIME_V1'], matrix: false, exp: { name: 'RANGE_1h_COND_STRUCT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2, exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'TREND_15m_HTF_BTC', ds: ds15m180, strats: ['TREND_PULLBACK'], matrix: true, exp: { name: 'TREND_15m_HTF_BTC', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', htfDirectionalAlignment: 'COIN_AND_BTC_HTF' } },
    { key: 'TREND_15m_COND', ds: ds15m180, strats: ['TREND_PULLBACK'], matrix: true, exp: { name: 'TREND_15m_COND', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2 } },
    { key: 'TREND_1h_HTF_MACRO', ds: ds1h365, strats: ['TREND_PULLBACK'], matrix: false, exp: { name: 'TREND_1h_HTF_MACRO', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', htfDirectionalAlignment: 'COIN_AND_BTC_HTF', htfMacroAlignment: 'DIRECTION_AND_MACRO', exitProfileMode: 'TREND_RUNNER_EXITS' } },
    { key: 'LSR_15m_RR2_E30', ds: ds15m180, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_15m_RR2_E30', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30 } },
    { key: 'LSR_1h_RR3_E15', ds: ds1h365, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR3_E15', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 3.0, lsrEdgeZonePct: 15 } },
    { key: 'LSR_1h_RR2_E30', ds: ds1h365, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR2_E30', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30 } },
    { key: 'LSR_1h_RR2_E30_COND', ds: ds1h365, strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR2_E30_COND', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30, executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2 } },
  ];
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
  const exit1hCond: Record<string, any> = {};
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
    const r1hC = runUnifiedReplay(ds1h365, {
      strategies: ALL_ACTIVE_STRATEGIES,
      settings,
      costModel: costDmaCurrent,
      experiment: {
        name: `EXIT_1hCond_${em}`,
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        executionMethod: 'CONDITIONAL_BREAKOUT',
        conditionalBreakoutTtlBars: 2,
        exitProfileMode: em,
      },
    });
    exit15m[em] = pickMetrics(r15);
    exit1h[em] = pickMetrics(r1h);
    exit1hCond[em] = pickMetrics(r1hC);
    console.log(fmtLine(`15m  ${em}`, r15));
    console.log(fmtLine(`1h   ${em}`, r1h));
    console.log(fmtLine(`1hC  ${em}`, r1hC));
  }

  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_part4to5.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        part4_strategies: { matrix15m, standalone15m, matrix1h, standalone1h, cond1h, deepDives },
        part5_exits: { exit15m, exit1h, exit1hCond },
      },
      null,
      2
    )
  );
  console.log(`\nSaved Part 4-5 to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
