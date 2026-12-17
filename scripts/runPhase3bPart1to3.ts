/**
 * Phase 3B Parts 1.1, 2 & 3 Runner (Parity, Timeframes, Execution Methods, Cost Sensitivity)
 * Purely cache-backed, zero network calls, exits cleanly in ~45s.
 */
import fs from 'fs';
import path from 'path';
import { buildMultiTimeframeReplayDatasets } from '../src/backtest/historicalDataFetcher';
import { ALL_ACTIVE_STRATEGIES } from '../src/backtest/adapters';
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
    `${label.padEnd(40)} | N=${String(o.trades).padStart(4)} | WR=${o.winRatePct.toFixed(1).padStart(5)}% | ` +
    `Gross=${o.grossProfitR.toFixed(2).padStart(7)}R | Cost=${o.totalCostR.toFixed(2).padStart(6)}R (${o.avgCostShareOf1RPct.toFixed(1)}%1R) | ` +
    `Net=${o.netProfitR.toFixed(2).padStart(7)}R | Exp=${o.expectancyR.toFixed(3).padStart(7)}R | PF=${o.profitFactor.toFixed(2).padStart(5)} | ` +
    `SL=${o.avgStopDistancePct.toFixed(2)}% | Hold=${(o.avgHoldMinutes / 60).toFixed(1)}h`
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

  const common180StartSec = Math.floor(new Date(valMeta.validation15m180.commonStartIso).getTime() / 1000);
  const ds1h180: ReplayDataset[] = ds1h365.map(d => ({
    ...d,
    execCandles: d.execCandles.filter(c => c.time >= common180StartSec),
    btcExecCandles: d.btcExecCandles?.filter(c => c.time >= common180StartSec),
  }));

  const costDmaCurrent = COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW;
  const costDmaHistAvg = COST_SCENARIOS.COINSWITCH_DMA_HISTORICAL_AVG;
  const costConfigV2 = COST_SCENARIOS.COINSWITCH_CONFIGURED_V2;

  console.log('=== PART 1.1: PRODUCTION PARITY ===');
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

  console.log('\n=== PART 2: TIMEFRAME COMPARISON ===');
  const cfgB_180_prod = runUnifiedReplay(ds1h180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: 'Config_B_1h_180d_PROD', regimeParityMode: 'PRODUCTION_EXACT' },
  });
  const cfgB_180_fix = runUnifiedReplay(ds1h180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: { name: 'Config_B_1h_180d_RangeFix', regimeParityMode: 'EXPERIMENTAL_RANGE_FIX' },
  });
  const cfgC_180 = runUnifiedReplay(ds15m180, {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings,
    costModel: costDmaCurrent,
    experiment: {
      name: 'Config_C_15m_Strict_1h_4h',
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
      name: 'Config_D_1h_Pullback_180d',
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
      name: 'Config_D_1h_Pullback_365d',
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
      name: 'Config_Dplus_1h_Strict_4h_1d_365d',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      requireStructuralPullback: true,
      htfDirectionalAlignment: 'COIN_AND_BTC_HTF',
      htfMacroAlignment: 'DIRECTION_AND_MACRO',
    },
  });
  for (const [lbl, r] of [
    ['Config A: 15m/1h/4h (180d PROD)', p15Prod],
    ['Config B: 1h/4h/1d (180d PROD)', cfgB_180_prod],
    ['Config B: 1h/4h/1d (180d Fix)', cfgB_180_fix],
    ['Config C: 15m Strict 1h+4h (180d)', cfgC_180],
    ['Config D: 1h Pullback+HTF (180d)', cfgD_180],
    ['Config D: 1h Pullback+HTF (365d)', cfgD_365],
    ['Config D+: 1h Strict 4h+1d (365d)', cfgD_365_macro],
  ] as const) {
    console.log(fmtLine(lbl, r));
  }

  console.log('\n=== PART 3: EXECUTION METHODS & COST SENSITIVITY ===');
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
    ['15m MARKET_NEXT_OPEN (180d)', p15Fix],
    ['15m LIMIT_RETEST [EST] (180d)', exec15mLimit],
    ['15m CONDITIONAL_BREAKOUT (180d)', exec15mCond],
    ['1h  MARKET_NEXT_OPEN (365d)', p1hFix],
    ['1h  LIMIT_RETEST [EST] (365d)', exec1hLimit],
    ['1h  CONDITIONAL_BREAKOUT (365d)', exec1hCond],
  ] as const) {
    const ed = r.executionDiagnostics;
    console.log(
      fmtLine(lbl, r) +
      ` | fill=${ed.fillRatePct}% canc=${ed.ordersCancelledUnfilled} missW=${ed.missedWinnersCount} advSL=${ed.immediateAdverseStopRatePct}%`
    );
  }

  // Cost & Slippage sensitivity (5, 10, 15, 25 bps across 3 verified/configured fee schedules)
  const costGrid15m: any[] = [];
  const costGrid1h: any[] = [];
  const costGrid1hCond: any[] = [];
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
      const r1hC = runUnifiedReplay(ds1h365, {
        strategies: ALL_ACTIVE_STRATEGIES,
        settings,
        costModel: cm,
        experiment: {
          name: `1hCond_${schedKey}_${bps}bps`,
          regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
          executionMethod: 'CONDITIONAL_BREAKOUT',
          conditionalBreakoutTtlBars: 2,
        },
      });
      costGrid15m.push({ schedule: schedKey, bps, overall: r15.overall });
      costGrid1h.push({ schedule: schedKey, bps, overall: r1h.overall });
      costGrid1hCond.push({ schedule: schedKey, bps, overall: r1hC.overall });
    }
  }

  console.log('\n--- Cost Sensitivity (DMA Current Raw 0.015%, 0% GST) ---');
  for (const row of costGrid15m.filter(x => x.schedule === 'DMA_CURRENT_RAW_0.015')) {
    console.log(`15m PROD  ${row.bps}bps | N=${row.overall.trades} WR=${row.overall.winRatePct}% Net=${row.overall.netProfitR}R Exp=${row.overall.expectancyR}R PF=${row.overall.profitFactor}`);
  }
  for (const row of costGrid1h.filter(x => x.schedule === 'DMA_CURRENT_RAW_0.015')) {
    console.log(`1h  MKT   ${row.bps}bps | N=${row.overall.trades} WR=${row.overall.winRatePct}% Net=${row.overall.netProfitR}R Exp=${row.overall.expectancyR}R PF=${row.overall.profitFactor}`);
  }
  for (const row of costGrid1hCond.filter(x => x.schedule === 'DMA_CURRENT_RAW_0.015')) {
    console.log(`1h  COND  ${row.bps}bps | N=${row.overall.trades} WR=${row.overall.winRatePct}% Net=${row.overall.netProfitR}R Exp=${row.overall.expectancyR}R PF=${row.overall.profitFactor}`);
  }

  const out = {
    part1_parity: {
      m15_180d_prod: pickMetrics(p15Prod),
      m15_180d_rangeFix: pickMetrics(p15Fix),
      h1_365d_prod: pickMetrics(p1hProd),
      h1_365d_rangeFix: pickMetrics(p1hFix),
    },
    part2_timeframes: {
      cfgA_15m_180d_prod: pickMetrics(p15Prod),
      cfgB_1h_180d_prod: pickMetrics(cfgB_180_prod),
      cfgB_1h_180d_fix: pickMetrics(cfgB_180_fix),
      cfgC_15m_strict_180d: pickMetrics(cfgC_180),
      cfgD_1h_pullback_180d: pickMetrics(cfgD_180),
      cfgD_1h_pullback_365d: pickMetrics(cfgD_365),
      cfgD_1h_strictMacro_365d: pickMetrics(cfgD_365_macro),
    },
    part3_execution: {
      m15_market: pickMetrics(p15Fix),
      m15_limitRetestEstimate: pickMetrics(exec15mLimit),
      m15_conditionalBreakout: pickMetrics(exec15mCond),
      h1_market: pickMetrics(p1hFix),
      h1_limitRetestEstimate: pickMetrics(exec1hLimit),
      h1_conditionalBreakout: pickMetrics(exec1hCond),
      costGrid15m,
      costGrid1h,
      costGrid1hCond,
    },
  };

  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_part1to3.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nSaved Part 1-3 to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
