/**
 * Phase 3B Parts 4 & 5 on 1H 365d Dataset (All 6 Strategies, Deep Dives, All 8 Exit Profiles)
 */
import fs from 'fs';
import path from 'path';
import { buildMultiTimeframeReplayDatasets } from '../src/backtest/historicalDataFetcher';
import { ALL_ACTIVE_STRATEGIES, ActiveStrategyId, ExitProfileMode } from '../src/backtest/adapters';
import { COST_SCENARIOS } from '../src/backtest/costModel';
import { ReplayResult, runUnifiedReplay } from '../src/backtest/replayEngine';
import { computeStatisticalSummary } from '../src/backtest/statistics';

const SYMBOLS = ['ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'AVAXUSDT', 'LINKUSDT', 'ADAUSDT'];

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
    `${label.padEnd(32)} | N=${String(o.trades).padStart(4)} | WR=${o.winRatePct.toFixed(1).padStart(5)}% | ` +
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

  const ds1h365 = (
    await buildMultiTimeframeReplayDatasets(SYMBOLS, { timeframe: '1h', daysBack: 365, useCache: true, endTimeMs: anchorEndMs })
  ).datasets;
  const cost = COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW;

  console.log('=== 1H 365D: 6 STRATEGIES INDEPENDENTLY ===');
  const matrix1h: Record<string, any> = {};
  const standalone1h: Record<string, any> = {};
  const cond1h: Record<string, any> = {};

  for (const strat of ALL_ACTIVE_STRATEGIES) {
    const m = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: cost,
      enforceRegimeMatrix: true,
      experiment: { name: `1h_MAT_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const f = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: cost,
      enforceRegimeMatrix: false,
      experiment: { name: `1h_FREE_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const c = runUnifiedReplay(ds1h365, {
      strategies: [strat],
      settings,
      costModel: cost,
      enforceRegimeMatrix: false,
      experiment: {
        name: `1h_COND_${strat}`,
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        executionMethod: 'CONDITIONAL_BREAKOUT',
        conditionalBreakoutTtlBars: 2,
      },
    });
    matrix1h[strat] = pickMetrics(m);
    standalone1h[strat] = pickMetrics(f);
    cond1h[strat] = pickMetrics(c);
    console.log(fmtLine(`1h MAT  ${strat}`, m));
    console.log(fmtLine(`1h FREE ${strat}`, f));
    console.log(fmtLine(`1h COND ${strat}`, c));
  }

  console.log('\n=== 1H 365D: TARGETED STRATEGY DEEP DIVES ===');
  const deepDives1h: Record<string, any> = {};
  const ddSpecs: Array<{ key: string; strats: ActiveStrategyId[]; matrix: boolean; exp: any }> = [
    { key: 'DELTA_1h_STRICT', strats: ['DELTA_CLIMAX'], matrix: true, exp: { name: 'DELTA_1h_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    { key: 'DELTA_1h_STRICT_FREE', strats: ['DELTA_CLIMAX'], matrix: false, exp: { name: 'DELTA_1h_STRICT_FREE', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    { key: 'DELTA_1h_STRICT_COND', strats: ['DELTA_CLIMAX'], matrix: false, exp: { name: 'DELTA_1h_STRICT_COND', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true, executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2 } },
    { key: 'VCB_1h_RELAXED', strats: ['VCB'], matrix: false, exp: { name: 'VCB_1h_RELAXED', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', vcbResearchRelaxed: true } },
    { key: 'COIL_1h_STRICT', strats: ['COIL_BREAKOUT'], matrix: true, exp: { name: 'COIL_1h_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true } },
    { key: 'COIL_1h_STRICT_COND', strats: ['COIL_BREAKOUT'], matrix: false, exp: { name: 'COIL_1h_STRICT_COND', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true, executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2 } },
    { key: 'RANGE_1h_STRUCT_EXIT', strats: ['RANGE_REGIME_V1'], matrix: true, exp: { name: 'RANGE_1h_STRUCT_EXIT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'RANGE_1h_FREE_STRUCT', strats: ['RANGE_REGIME_V1'], matrix: false, exp: { name: 'RANGE_1h_FREE_STRUCT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'RANGE_1h_COND_STRUCT', strats: ['RANGE_REGIME_V1'], matrix: false, exp: { name: 'RANGE_1h_COND_STRUCT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2, exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'TREND_1h_HTF_MACRO', strats: ['TREND_PULLBACK'], matrix: false, exp: { name: 'TREND_1h_HTF_MACRO', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', htfDirectionalAlignment: 'COIN_AND_BTC_HTF', htfMacroAlignment: 'DIRECTION_AND_MACRO', exitProfileMode: 'TREND_RUNNER_EXITS' } },
    { key: 'LSR_1h_RR3_E15', strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR3_E15', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 3.0, lsrEdgeZonePct: 15 } },
    { key: 'LSR_1h_RR2_E30', strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR2_E30', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30 } },
    { key: 'LSR_1h_RR2_E30_COND', strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_1h_RR2_E30_COND', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30, executionMethod: 'CONDITIONAL_BREAKOUT', conditionalBreakoutTtlBars: 2 } },
  ];
  for (const spec of ddSpecs) {
    const r = runUnifiedReplay(ds1h365, {
      strategies: spec.strats,
      settings,
      costModel: cost,
      enforceRegimeMatrix: spec.matrix,
      experiment: spec.exp,
    });
    deepDives1h[spec.key] = pickMetrics(r);
    console.log(fmtLine(spec.key, r));
  }

  console.log('\n=== 1H 365D: PART 5 EXIT MANAGEMENT PROFILES ===');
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
  const exit1h: Record<string, any> = {};
  const exit1hCond: Record<string, any> = {};
  for (const em of exitModes) {
    const r1h = runUnifiedReplay(ds1h365, {
      strategies: ALL_ACTIVE_STRATEGIES,
      settings,
      costModel: cost,
      experiment: { name: `EXIT_1h_${em}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: em },
    });
    const r1hC = runUnifiedReplay(ds1h365, {
      strategies: ALL_ACTIVE_STRATEGIES,
      settings,
      costModel: cost,
      experiment: {
        name: `EXIT_1hCond_${em}`,
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        executionMethod: 'CONDITIONAL_BREAKOUT',
        conditionalBreakoutTtlBars: 2,
        exitProfileMode: em,
      },
    });
    exit1h[em] = pickMetrics(r1h);
    exit1hCond[em] = pickMetrics(r1hC);
    console.log(fmtLine(`1h  MKT  ${em}`, r1h));
    console.log(fmtLine(`1h  COND ${em}`, r1hC));
  }

  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_part4to5_1h.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify({ matrix1h, standalone1h, cond1h, deepDives1h, exit1h, exit1hCond }, null, 2)
  );
  console.log(`\nSaved 1H Part 4-5 to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
