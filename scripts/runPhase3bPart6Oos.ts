/**
 * Phase 3B Part 6: Strict Out-of-Sample Chronological Walk-Forward Validation,
 * OOS Cost Sensitivity (5/10/15/25 bps across all 3 fee schedules),
 * Statistical Confidence Intervals, Outlier Checks, Per-Coin & Direction Stability,
 * Look-Ahead Invariance Proof, and Formal 7-Criteria Acceptance Gate.
 */
import fs from 'fs';
import path from 'path';
import { buildMultiTimeframeReplayDatasets } from '../src/backtest/historicalDataFetcher';
import { ALL_ACTIVE_STRATEGIES, ActiveStrategyId, ExperimentOverlayConfig } from '../src/backtest/adapters';
import { COST_SCENARIOS, SLIPPAGE_SENSITIVITY_BPS, withSlippageBps } from '../src/backtest/costModel';
import { ReplayDataset, runUnifiedReplay, summarizeTrades } from '../src/backtest/replayEngine';
import { runWalkForwardValidation } from '../src/backtest/walkForward';
import { computeStatisticalSummary, evaluateAcceptanceCriteria } from '../src/backtest/statistics';

const SYMBOLS = ['ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'AVAXUSDT', 'LINKUSDT', 'ADAUSDT'];

interface CandidateSpec {
  id: string;
  label: string;
  timeframe: '15m' | '1h';
  strategies: ActiveStrategyId[];
  enforceRegimeMatrix: boolean;
  experiment: ExperimentOverlayConfig;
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
  const costDmaHistAvg = COST_SCENARIOS.COINSWITCH_DMA_HISTORICAL_AVG;
  const costConfigV2 = COST_SCENARIOS.COINSWITCH_CONFIGURED_V2;

  const candidates: CandidateSpec[] = [
    {
      id: 'C0_15m_PROD_BASELINE',
      label: '15m 180d Production Baseline (All 6, Market, Prod Fib)',
      timeframe: '15m',
      strategies: ALL_ACTIVE_STRATEGIES,
      enforceRegimeMatrix: true,
      experiment: { name: 'C0_15m_PROD_BASELINE', regimeParityMode: 'PRODUCTION_EXACT' },
    },
    {
      id: 'C1_1h_PROD_BASELINE',
      label: '1h 365d Production Baseline (All 6, Market, Prod Fib)',
      timeframe: '1h',
      strategies: ALL_ACTIVE_STRATEGIES,
      enforceRegimeMatrix: true,
      experiment: { name: 'C1_1h_PROD_BASELINE', regimeParityMode: 'PRODUCTION_EXACT' },
    },
    {
      id: 'C2_1h_ALL6_COND_STRATFIB',
      label: '1h 365d All-6 + Conditional Breakout + Strategy-Specific Fib',
      timeframe: '1h',
      strategies: ALL_ACTIVE_STRATEGIES,
      enforceRegimeMatrix: true,
      experiment: {
        name: 'C2_1h_ALL6_COND_STRATFIB',
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        executionMethod: 'CONDITIONAL_BREAKOUT',
        conditionalBreakoutTtlBars: 2,
        exitProfileMode: 'STRATEGY_SPECIFIC_FIB',
      },
    },
    {
      id: 'C3_1h_SELECTIVE_PORTFOLIO_MAT',
      label: '1h 365d Selective (DELTA Strict + RANGE + COIL, Matrix, StratFib)',
      timeframe: '1h',
      strategies: ['DELTA_CLIMAX', 'RANGE_REGIME_V1', 'COIL_BREAKOUT'],
      enforceRegimeMatrix: true,
      experiment: {
        name: 'C3_1h_SELECTIVE_PORTFOLIO_MAT',
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        deltaClimaxStrictConfirmation: true,
        exitProfileMode: 'STRATEGY_SPECIFIC_FIB',
      },
    },
    {
      id: 'C4_1h_DELTA_STRICT_MAT',
      label: '1h 365d DELTA_CLIMAX Strict 2-Bar (Matrix, Market Next-Open)',
      timeframe: '1h',
      strategies: ['DELTA_CLIMAX'],
      enforceRegimeMatrix: true,
      experiment: {
        name: 'C4_1h_DELTA_STRICT_MAT',
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        deltaClimaxStrictConfirmation: true,
      },
    },
    {
      id: 'C5_1h_DELTA_STRICT_FREE',
      label: '1h 365d DELTA_CLIMAX Strict 2-Bar (Standalone, Market Next-Open)',
      timeframe: '1h',
      strategies: ['DELTA_CLIMAX'],
      enforceRegimeMatrix: false,
      experiment: {
        name: 'C5_1h_DELTA_STRICT_FREE',
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        deltaClimaxStrictConfirmation: true,
      },
    },
    {
      id: 'C6_1h_DELTA_COND_FREE',
      label: '1h 365d DELTA_CLIMAX Conditional Breakout (Standalone, 2-Bar TTL)',
      timeframe: '1h',
      strategies: ['DELTA_CLIMAX'],
      enforceRegimeMatrix: false,
      experiment: {
        name: 'C6_1h_DELTA_COND_FREE',
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        executionMethod: 'CONDITIONAL_BREAKOUT',
        conditionalBreakoutTtlBars: 2,
      },
    },
    {
      id: 'C7_1h_DELTA_STRICT_PLUS_RANGE_FREE',
      label: '1h 365d DELTA Strict + RANGE_REGIME_V1 (Standalone, StratFib)',
      timeframe: '1h',
      strategies: ['DELTA_CLIMAX', 'RANGE_REGIME_V1'],
      enforceRegimeMatrix: false,
      experiment: {
        name: 'C7_1h_DELTA_STRICT_PLUS_RANGE_FREE',
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        deltaClimaxStrictConfirmation: true,
        exitProfileMode: 'STRATEGY_SPECIFIC_FIB',
      },
    },
    {
      id: 'C8_1h_DELTA_STRICT_FREE_STRATFIB',
      label: '1h 365d DELTA Strict 2-Bar (Standalone, Strategy-Specific Fib)',
      timeframe: '1h',
      strategies: ['DELTA_CLIMAX'],
      enforceRegimeMatrix: false,
      experiment: {
        name: 'C8_1h_DELTA_STRICT_FREE_STRATFIB',
        regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
        deltaClimaxStrictConfirmation: true,
        exitProfileMode: 'STRATEGY_SPECIFIC_FIB',
      },
    },
  ];

  // Causality / Look-Ahead Invariance Verification on C5 and C6
  console.log('=== CAUSALITY / LOOK-AHEAD INVARIANCE PROOF (C5 & C6) ===');
  const cutoffBar = 4000;
  const trunc1h: ReplayDataset[] = ds1h365.slice(0, 2).map(d => ({
    ...d,
    execCandles: d.execCandles.slice(0, cutoffBar + 1),
  }));
  const full1hSub = ds1h365.slice(0, 2);
  const causalityChecks: Record<string, boolean> = {};
  for (const cid of ['C5_1h_DELTA_STRICT_FREE', 'C6_1h_DELTA_COND_FREE']) {
    const spec = candidates.find(c => c.id === cid)!;
    const rTrunc = runUnifiedReplay(trunc1h, {
      strategies: spec.strategies,
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: spec.enforceRegimeMatrix,
      experiment: spec.experiment,
    });
    const rFull = runUnifiedReplay(full1hSub, {
      strategies: spec.strategies,
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: spec.enforceRegimeMatrix,
      experiment: spec.experiment,
    });
    const tTrunc = rTrunc.trades.filter(t => t.exitBar < cutoffBar - 5);
    const tFull = rFull.trades.filter(t => t.exitBar < cutoffBar - 5);
    const identical =
      tTrunc.length === tFull.length &&
      tTrunc.every((t, i) => t.id === tFull[i].id && t.netPnlR === tFull[i].netPnlR && t.entryBar === tFull[i].entryBar);
    causalityChecks[cid] = identical;
    console.log(`  ${cid}: truncatedN=${tTrunc.length} fullN=${tFull.length} exactBitForBitMatch=${identical}`);
  }

  console.log('\n=== PART 6: 6-FOLD CHRONOLOGICAL WALK-FORWARD OOS VALIDATION ===');
  const wfResults: Record<string, any> = {};

  for (const spec of candidates) {
    const ds = spec.timeframe === '15m' ? ds15m180 : ds1h365;
    const baseCfg = {
      strategies: spec.strategies,
      settings,
      costModel: costDmaCurrent,
      enforceRegimeMatrix: spec.enforceRegimeMatrix,
      experiment: spec.experiment,
    };

    const wf10 = runWalkForwardValidation(ds, baseCfg, { numFolds: 6 });

    // OOS slippage sensitivity (5, 10, 15, 25 bps under DMA Current Raw, plus 10bps under DMA Hist Avg & Configured V2)
    const oosSlipGrid: Array<{ schedule: string; bps: number; oos: any; profitableFoldsPct: number }> = [];
    for (const bps of SLIPPAGE_SENSITIVITY_BPS) {
      const wfBps =
        bps === 10
          ? wf10
          : runWalkForwardValidation(ds, { ...baseCfg, costModel: withSlippageBps(costDmaCurrent, bps) }, { numFolds: 6 });
      oosSlipGrid.push({
        schedule: 'DMA_CURRENT_RAW_0.015',
        bps,
        oos: wfBps.oosOverall,
        profitableFoldsPct: wfBps.profitableFoldsPct,
      });
    }
    for (const [sName, sModel] of [
      ['DMA_HIST_AVG_0.0247', costDmaHistAvg],
      ['CONFIGURED_V2_0.05_GST', costConfigV2],
    ] as const) {
      const wfS = runWalkForwardValidation(ds, { ...baseCfg, costModel: sModel }, { numFolds: 6 });
      oosSlipGrid.push({
        schedule: sName,
        bps: 10,
        oos: wfS.oosOverall,
        profitableFoldsPct: wfS.profitableFoldsPct,
      });
    }

    const oos15 = oosSlipGrid.find(x => x.schedule === 'DMA_CURRENT_RAW_0.015' && x.bps === 15)!;
    const oosStats = computeStatisticalSummary(wf10.oosTrades, 1000);
    const gate = evaluateAcceptanceCriteria({
      oosOverall: wf10.oosOverall,
      oosTrades: wf10.oosTrades,
      profitableFoldsPct: wf10.profitableFoldsPct,
      oosNetExpectancyAt15Bps: oos15.oos.expectancyR,
      minOosTrades: 40,
      minEffectiveClusters: 25,
    });

    // OOS Direction & Per-Coin Breakdown
    const oosLong = summarizeTrades(wf10.oosTrades.filter(t => t.direction === 'LONG'));
    const oosShort = summarizeTrades(wf10.oosTrades.filter(t => t.direction === 'SHORT'));
    const oosBySymbol: Record<string, any> = {};
    for (const sym of SYMBOLS) {
      oosBySymbol[sym] = summarizeTrades(wf10.oosTrades.filter(t => t.symbol === sym));
    }
    const oosByRegime: Record<string, any> = {};
    const regKeys = Array.from(new Set(wf10.oosTrades.map(t => t.coinRegimeAtEntry)));
    for (const reg of regKeys) {
      oosByRegime[reg] = summarizeTrades(wf10.oosTrades.filter(t => t.coinRegimeAtEntry === reg));
    }

    const foldSummaries = wf10.folds.map(f => {
      const startIso = ds[0].execCandles[f.testStartBar]?.time
        ? new Date(ds[0].execCandles[f.testStartBar].time * 1000).toISOString().slice(0, 10)
        : '';
      const endIso = ds[0].execCandles[f.testEndBar]?.time
        ? new Date(ds[0].execCandles[f.testEndBar].time * 1000).toISOString().slice(0, 10)
        : '';
      return {
        fold: f.foldIndex,
        testPeriod: `${startIso}..${endIso}`,
        trainTrades: f.trainMetrics.trades,
        trainNetR: f.trainMetrics.netProfitR,
        trainPF: f.trainMetrics.profitFactor,
        testTrades: f.testMetrics.trades,
        testWR: f.testMetrics.winRatePct,
        testNetR: f.testMetrics.netProfitR,
        testExpR: f.testMetrics.expectancyR,
        testPF: f.testMetrics.profitFactor,
      };
    });

    wfResults[spec.id] = {
      id: spec.id,
      label: spec.label,
      timeframe: spec.timeframe,
      inSampleOverall: wf10.inSampleOverall,
      oosOverall: wf10.oosOverall,
      profitableFoldsPct: wf10.profitableFoldsPct,
      folds: foldSummaries,
      oosStats,
      oosLong,
      oosShort,
      oosBySymbol,
      oosByRegime,
      oosSlipGrid,
      acceptanceGate: gate,
    };

    const o = wf10.oosOverall;
    const is = wf10.inSampleOverall;
    console.log(
      `\n[${spec.id}] ${spec.label}\n` +
      `  IS : N=${is.trades} WR=${is.winRatePct}% Net=${is.netProfitR}R Exp=${is.expectancyR}R PF=${is.profitFactor}\n` +
      `  OOS: N=${o.trades} (effClusters=${oosStats.effectiveIndependentClusters}) WR=${o.winRatePct}% [${oosStats.winRateCI95Pct.lower95}%..${oosStats.winRateCI95Pct.upper95}%] ` +
      `Net=${o.netProfitR}R Exp=${o.expectancyR}R (clusterCI=[${oosStats.clusterAdjustedExpectancyCI95R.lower95}..${oosStats.clusterAdjustedExpectancyCI95R.upper95}]) ` +
      `PF=${o.profitFactor} Folds+=${wf10.profitableFoldsPct}% MaxDD=${o.maxDrawdownR}R\n` +
      `  OOS Long: N=${oosLong.trades} WR=${oosLong.winRatePct}% Net=${oosLong.netProfitR}R PF=${oosLong.profitFactor} | ` +
      `Short: N=${oosShort.trades} WR=${oosShort.winRatePct}% Net=${oosShort.netProfitR}R PF=${oosShort.profitFactor}\n` +
      `  Outliers: best1=${oosStats.outliers.bestTradeR}R netExBest1=${oosStats.outliers.netExcludingBest1R}R PFex1=${oosStats.outliers.profitFactorExcludingBest1} topShare=${oosStats.outliers.topTradeShareOfGrossWinPct}%\n` +
      `  OOS Slip: 5bps=${oosSlipGrid[0].oos.expectancyR}R | 10bps=${oosSlipGrid[1].oos.expectancyR}R | 15bps=${oosSlipGrid[2].oos.expectancyR}R (PF ${oosSlipGrid[2].oos.profitFactor}) | 25bps=${oosSlipGrid[3].oos.expectancyR}R (PF ${oosSlipGrid[3].oos.profitFactor}) | V2_10bps=${oosSlipGrid[5].oos.expectancyR}R (PF ${oosSlipGrid[5].oos.profitFactor})\n` +
      `  ACCEPTANCE GATE: ${gate.passedAll ? 'PASS ALL 7' : 'FAIL'} -> ` +
      Object.entries(gate.criteria)
        .map(([k, v]) => `${k}=${v.pass ? 'PASS' : 'FAIL'}`)
        .join(', ')
    );
  }

  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_part6_oos.json');
  fs.writeFileSync(outPath, JSON.stringify({ causalityChecks, wfResults }, null, 2));
  console.log(`\nSaved Part 6 OOS Walk-Forward results to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
