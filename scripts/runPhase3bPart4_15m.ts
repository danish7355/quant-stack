/**
 * Phase 3B Parts 4 & 5 on 15m 180d Dataset (All 6 Strategies, Deep Dives, All 8 Exit Profiles)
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

  const ds15m180 = (
    await buildMultiTimeframeReplayDatasets(SYMBOLS, { timeframe: '15m', daysBack: 180, useCache: true, endTimeMs: anchorEndMs })
  ).datasets;
  const cost = COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW;

  console.log('=== 15M 180D: 6 STRATEGIES INDEPENDENTLY ===');
  const matrix15m: Record<string, any> = {};
  const standalone15m: Record<string, any> = {};

  for (const strat of ALL_ACTIVE_STRATEGIES) {
    const m = runUnifiedReplay(ds15m180, {
      strategies: [strat],
      settings,
      costModel: cost,
      enforceRegimeMatrix: true,
      experiment: { name: `15m_MAT_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    const f = runUnifiedReplay(ds15m180, {
      strategies: [strat],
      settings,
      costModel: cost,
      enforceRegimeMatrix: false,
      experiment: { name: `15m_FREE_${strat}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
    });
    matrix15m[strat] = pickMetrics(m);
    standalone15m[strat] = pickMetrics(f);
    console.log(fmtLine(`15m MAT  ${strat}`, m));
    console.log(fmtLine(`15m FREE ${strat}`, f));
  }

  console.log('\n=== 15M 180D: TARGETED STRATEGY DEEP DIVES ===');
  const deepDives15m: Record<string, any> = {};
  const ddSpecs: Array<{ key: string; strats: ActiveStrategyId[]; matrix: boolean; exp: any }> = [
    { key: 'DELTA_15m_STRICT', strats: ['DELTA_CLIMAX'], matrix: true, exp: { name: 'DELTA_15m_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', deltaClimaxStrictConfirmation: true } },
    { key: 'VCB_15m_RELAXED', strats: ['VCB'], matrix: false, exp: { name: 'VCB_15m_RELAXED', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', vcbResearchRelaxed: true } },
    { key: 'COIL_15m_STRICT', strats: ['COIL_BREAKOUT'], matrix: true, exp: { name: 'COIL_15m_STRICT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', coilStrictConfirmation: true } },
    { key: 'RANGE_15m_STRUCT_EXIT', strats: ['RANGE_REGIME_V1'], matrix: true, exp: { name: 'RANGE_15m_STRUCT_EXIT', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: 'RANGE_STRUCTURAL_EXITS' } },
    { key: 'TREND_15m_HTF_BTC', strats: ['TREND_PULLBACK'], matrix: true, exp: { name: 'TREND_15m_HTF_BTC', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', htfDirectionalAlignment: 'COIN_AND_BTC_HTF' } },
    { key: 'LSR_15m_RR2_E30', strats: ['LIQUIDITY_SWEEP_REVERSAL'], matrix: false, exp: { name: 'LSR_15m_RR2_E30', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', lsrMinRewardRisk: 2.0, lsrEdgeZonePct: 30 } },
  ];
  for (const spec of ddSpecs) {
    const r = runUnifiedReplay(ds15m180, {
      strategies: spec.strats,
      settings,
      costModel: cost,
      enforceRegimeMatrix: spec.matrix,
      experiment: spec.exp,
    });
    deepDives15m[spec.key] = pickMetrics(r);
    console.log(fmtLine(spec.key, r));
  }

  console.log('\n=== 15M 180D: PART 5 EXIT MANAGEMENT PROFILES ===');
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
  for (const em of exitModes) {
    const r15 = runUnifiedReplay(ds15m180, {
      strategies: ALL_ACTIVE_STRATEGIES,
      settings,
      costModel: cost,
      experiment: { name: `EXIT_15m_${em}`, regimeParityMode: 'EXPERIMENTAL_RANGE_FIX', exitProfileMode: em },
    });
    exit15m[em] = pickMetrics(r15);
    console.log(fmtLine(`15m MKT  ${em}`, r15));
  }

  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_part4to5_15m.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify({ matrix15m, standalone15m, deepDives15m, exit15m }, null, 2)
  );
  console.log(`\nSaved 15m Part 4-5 to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
