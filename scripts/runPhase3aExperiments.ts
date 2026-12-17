/**
 * Phase 3A Deliverable 6: Full Historical Multi-Month Replay,
 * All 11 Isolated Experimental Comparisons, Slippage Sensitivity (5/10/15/25 bps),
 * and Chronological Walk-Forward Out-of-Sample Validation.
 *
 * Strictly READ-ONLY against data/settings.json and data/trade_logs.jsonl.
 * Writes results ONLY to .backtest_cache/phase3a_results.json.
 */

import fs from 'fs';
import path from 'path';
import { buildReplayDatasets } from '../src/backtest/historicalDataFetcher';
import {
  ALL_ACTIVE_STRATEGIES,
  ActiveStrategyId,
  ExperimentOverlayConfig,
} from '../src/backtest/adapters';
import {
  COST_SCENARIOS,
  SLIPPAGE_SENSITIVITY_BPS,
  withSlippageBps,
} from '../src/backtest/costModel';
import {
  PerformanceMetrics,
  ReplayResult,
  ReplayRunConfig,
  runUnifiedReplay,
} from '../src/backtest/replayEngine';
import {
  runSlippageSensitivityGrid,
  runWalkForwardValidation,
} from '../src/backtest/walkForward';
import { analyzeTradeLogAccuracy } from '../src/shared/tradeLogUtils';

const SYMBOLS = [
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'SUIUSDT',
];

const DAYS_BACK = 60;

function fmtMetrics(label: string, m: PerformanceMetrics): string {
  return (
    `${label.padEnd(44)} | N=${String(m.trades).padStart(4)} | WR=${m.winRatePct.toFixed(1).padStart(5)}%` +
    ` | Net=${(m.netProfitR >= 0 ? '+' : '') + m.netProfitR.toFixed(2).padStart(7)}R` +
    ` | Exp=${(m.expectancyR >= 0 ? '+' : '') + m.expectancyR.toFixed(3).padStart(6)}R` +
    ` | PF=${m.profitFactor.toFixed(2).padStart(5)}` +
    ` | DD=${m.maxDrawdownR.toFixed(2).padStart(6)}R` +
    ` | Cost=${m.totalCostR.toFixed(2).padStart(6)}R`
  );
}

async function main() {
  const settingsPath = path.join(process.cwd(), 'data', 'settings.json');
  const rawSettings = fs.existsSync(settingsPath)
    ? JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
    : {};

  // Strip sensitive/irrelevant fields; keep only strategy & exit config read-only
  const replaySettings = {
    ...rawSettings,
    activeStrategies: ALL_ACTIVE_STRATEGIES,
  };

  console.log(`\n[Phase 3A] Loading ${DAYS_BACK} days of 15m/1H/4H closed candles for BTC + ${SYMBOLS.length} symbols...`);
  const { datasets, btcMeta } = await buildReplayDatasets(SYMBOLS, DAYS_BACK, { useCache: true });
  console.log(
    `[Phase 3A] Loaded ${datasets.length} datasets | Window: ${btcMeta.startIso} -> ${btcMeta.endIso} (${btcMeta.bars15m} 15m bars, ${btcMeta.bars1h} 1H bars, ${btcMeta.bars4h} 4H bars)`
  );

  // Primary realistic cost model: verified CoinSwitch DMA observed taker rate (0.015%/side) + 10 bps slippage + 8h funding
  const primaryCost = COST_SCENARIOS.COINSWITCH_DMA_OBSERVED;
  const baseConfig: ReplayRunConfig = {
    strategies: ALL_ACTIVE_STRATEGIES,
    settings: replaySettings,
    costModel: primaryCost,
    enforceRegimeMatrix: true,
    warmupBars: 80,
    postLossCooldownBars: 2,
  };

  // =========================================================================
  // 1. BASELINE ACROSS ALL 6 STRATEGIES + COST SCENARIO COMPARISON
  // =========================================================================
  console.log('\n=== 1. BASELINE PERFORMANCE & COST SCENARIOS ===');
  const baselineObserved = runUnifiedReplay(datasets, baseConfig);
  console.log(fmtMetrics('BASELINE COMBINED (DMA Observed 0.015%+10bp)', baselineObserved.overall));
  const baselineRawDma = runUnifiedReplay(datasets, {
    ...baseConfig,
    costModel: COST_SCENARIOS.COINSWITCH_DMA_RAW,
  });
  console.log(fmtMetrics('BASELINE COMBINED (DMA Raw 0.015% 0%GST+10bp)', baselineRawDma.overall));
  const baselineV2 = runUnifiedReplay(datasets, {
    ...baseConfig,
    costModel: COST_SCENARIOS.COINSWITCH_CONFIGURED_V2,
  });
  console.log(fmtMetrics('BASELINE COMBINED (Config V2 0.059%+10bp)', baselineV2.overall));
  const baselineStress = runUnifiedReplay(datasets, {
    ...baseConfig,
    costModel: COST_SCENARIOS.COINSWITCH_CONSERVATIVE_STRESS,
  });
  console.log(fmtMetrics('BASELINE COMBINED (Stress 0.059%+20bp)', baselineStress.overall));

  console.log('\n--- Isolated Per-Strategy Baseline (DMA Observed, No Slot Contention) ---');
  const isolatedStrategies: Record<string, ReplayResult> = {};
  for (const strat of ALL_ACTIVE_STRATEGIES) {
    const res = runUnifiedReplay(datasets, { ...baseConfig, strategies: [strat] });
    isolatedStrategies[strat] = res;
    console.log(fmtMetrics(`SOLO ${strat}`, res.overall));
  }

  console.log('\n--- Combined Portfolio Strategy Breakdown (DMA Observed) ---');
  for (const strat of ALL_ACTIVE_STRATEGIES) {
    const sm = baselineObserved.byStrategy[strat] || {
      trades: 0, wins: 0, losses: 0, winRatePct: 0, grossProfitR: 0, totalCostR: 0,
      feeCostR: 0, slippageCostR: 0, fundingCostR: 0, netProfitR: 0, expectancyR: 0,
      profitFactor: 0, avgWinR: 0, avgLossR: 0, payoffRatio: 0, maxDrawdownR: 0,
      maxConsecutiveWins: 0, maxConsecutiveLosses: 0, avgHoldMinutes: 0, avgMfeR: 0, avgMaeR: 0, avgCaptureEfficiency: null,
    };
    console.log(fmtMetrics(`PORT ${strat}`, sm));
  }

  console.log('\n--- Baseline Market Regime Breakdown (DMA Observed) ---');
  for (const [reg, rm] of Object.entries(baselineObserved.byRegime)) {
    console.log(fmtMetrics(reg, rm));
  }

  // =========================================================================
  // 2. SLIPPAGE SENSITIVITY GRID (5, 10, 15, 25 bps)
  // =========================================================================
  console.log('\n=== 2. SLIPPAGE SENSITIVITY (5, 10, 15, 25 bps) ===');
  const slippageObserved = runSlippageSensitivityGrid(datasets, baseConfig, SLIPPAGE_SENSITIVITY_BPS);
  const slippageV2 = runSlippageSensitivityGrid(
    datasets,
    { ...baseConfig, costModel: COST_SCENARIOS.COINSWITCH_CONFIGURED_V2 },
    SLIPPAGE_SENSITIVITY_BPS
  );
  for (const pt of slippageObserved) {
    console.log(fmtMetrics(`DMA Observed @ ${pt.slippageBps} bps`, pt.overall));
  }
  for (const pt of slippageV2) {
    console.log(fmtMetrics(`Configured V2 @ ${pt.slippageBps} bps`, pt.overall));
  }

  // =========================================================================
  // 3. ALL 11 ISOLATED EXPERIMENTAL COMPARISONS
  // =========================================================================
  console.log('\n=== 3. ALL 11 ISOLATED EXPERIMENTAL COMPARISONS ===');
  const experiments: Record<string, { description: string; baseline: PerformanceMetrics; variants: Record<string, PerformanceMetrics>; extra?: any }> = {};

  const runExp = (
    name: string,
    overlay: ExperimentOverlayConfig,
    overrideConfig?: Partial<ReplayRunConfig>
  ): ReplayResult => {
    return runUnifiedReplay(datasets, {
      ...baseConfig,
      ...overrideConfig,
      experiment: { ...overlay, name },
    });
  };

  // EXP 1: AMBER regime restrictions
  const exp1a = runExp('EXP1A_AMBER_NO_BREAKOUTS', {
    name: 'EXP1A_AMBER_NO_BREAKOUTS',
    amberBlockedStrategies: ['COIL_BREAKOUT', 'VCB'],
  });
  const exp1b = runExp('EXP1B_AMBER_MR_ONLY', {
    name: 'EXP1B_AMBER_MR_ONLY',
    amberMeanReversionOnly: true,
  });
  experiments['1_AMBER_REGIME_RESTRICTIONS'] = {
    description: 'Restrict breakout strategies vs restrict all non-mean-reversion strategies in AMBER macro regime',
    baseline: baselineObserved.overall,
    variants: {
      blockBreakoutsInAmber: exp1a.overall,
      amberMeanReversionOnly: exp1b.overall,
    },
  };
  console.log(fmtMetrics('[Exp 1a] Block Breakouts in AMBER', exp1a.overall));
  console.log(fmtMetrics('[Exp 1b] AMBER Mean-Reversion Only', exp1b.overall));

  // EXP 2: Long-term directional alignment filters
  const exp2a = runExp('EXP2A_COIN_HTF_ONLY', {
    name: 'EXP2A_COIN_HTF_ONLY',
    htfDirectionalAlignment: 'COIN_HTF_ONLY',
  });
  const exp2b = runExp('EXP2B_COIN_AND_BTC_HTF', {
    name: 'EXP2B_COIN_AND_BTC_HTF',
    htfDirectionalAlignment: 'COIN_AND_BTC_HTF',
  });
  experiments['2_HTF_DIRECTIONAL_ALIGNMENT'] = {
    description: 'Require 4H/1H directional alignment on Coin only vs Coin + BTC',
    baseline: baselineObserved.overall,
    variants: {
      coinHtfOnly: exp2a.overall,
      coinAndBtcHtf: exp2b.overall,
    },
  };
  console.log(fmtMetrics('[Exp 2a] Coin HTF Alignment Only', exp2a.overall));
  console.log(fmtMetrics('[Exp 2b] Coin + BTC HTF Alignment', exp2b.overall));

  // EXP 3: Strategy-specific Fibonacci exits
  const exp3a = runExp('EXP3A_STRATEGY_SPECIFIC_FIB', {
    name: 'EXP3A_STRATEGY_SPECIFIC_FIB',
    exitProfileMode: 'STRATEGY_SPECIFIC_FIB',
  });
  const exp3b = runExp('EXP3B_TIGHT_PROFIT_LOCK', {
    name: 'EXP3B_TIGHT_PROFIT_LOCK',
    exitProfileMode: 'TIGHT_PROFIT_LOCK',
  });
  experiments['3_STRATEGY_SPECIFIC_FIB_EXITS'] = {
    description: 'Production Fib scaling vs strategy-specific Fib tiers vs tight profit-lock profile',
    baseline: baselineObserved.overall,
    variants: {
      strategySpecificFib: exp3a.overall,
      tightProfitLock: exp3b.overall,
    },
    extra: {
      byStrategySpecific: exp3a.byStrategy,
      byTightLock: exp3b.byStrategy,
    },
  };
  console.log(fmtMetrics('[Exp 3a] Strategy-Specific Fib Exits', exp3a.overall));
  console.log(fmtMetrics('[Exp 3b] Tight Profit-Lock Exits', exp3b.overall));

  // EXP 4: Earlier stagnation exits
  const exp4a = runExp('EXP4A_STAGNATION_12_BARS', {
    name: 'EXP4A_STAGNATION_12_BARS',
    stagnationExitBars: 12,
    stagnationMinProgressR: 0.5,
  });
  const exp4b = runExp('EXP4B_STAGNATION_8_BARS', {
    name: 'EXP4B_STAGNATION_8_BARS',
    stagnationExitBars: 8,
    stagnationMinProgressR: 0.4,
  });
  experiments['4_EARLIER_STAGNATION_EXITS'] = {
    description: 'Earlier time-stagnation exits (12 bars / 3h < 0.5R and 8 bars / 2h < 0.4R vs production 16 bars)',
    baseline: baselineObserved.overall,
    variants: {
      stagnation12Bars: exp4a.overall,
      stagnation8Bars: exp4b.overall,
    },
  };
  console.log(fmtMetrics('[Exp 4a] Stagnation 12 Bars (<0.5R)', exp4a.overall));
  console.log(fmtMetrics('[Exp 4b] Stagnation 8 Bars (<0.4R)', exp4b.overall));

  // EXP 5: Fee-to-1R entry filters (tested under both DMA Observed and V2 Configured fee)
  const exp5a = runExp('EXP5A_FEE_1R_15PCT_DMA', {
    name: 'EXP5A_FEE_1R_15PCT_DMA',
    maxFeeTo1RRatio: 0.15,
  });
  const exp5b = runExp('EXP5B_FEE_1R_12PCT_DMA', {
    name: 'EXP5B_FEE_1R_12PCT_DMA',
    maxFeeTo1RRatio: 0.12,
  });
  const exp5cV2 = runExp(
    'EXP5C_FEE_1R_15PCT_V2',
    { name: 'EXP5C_FEE_1R_15PCT_V2', maxFeeTo1RRatio: 0.15 },
    { costModel: COST_SCENARIOS.COINSWITCH_CONFIGURED_V2 }
  );
  const exp5dV2 = runExp(
    'EXP5D_FEE_1R_12PCT_V2',
    { name: 'EXP5D_FEE_1R_12PCT_V2', maxFeeTo1RRatio: 0.12 },
    { costModel: COST_SCENARIOS.COINSWITCH_CONFIGURED_V2 }
  );
  experiments['5_FEE_TO_1R_ENTRY_FILTERS'] = {
    description: 'Cap round-trip fee share of 1R at <=15% and <=12% under both DMA Observed and V2 Configured fee regimes',
    baseline: baselineObserved.overall,
    variants: {
      dmaMaxFee15Pct: exp5a.overall,
      dmaMaxFee12Pct: exp5b.overall,
      v2Baseline: baselineV2.overall,
      v2MaxFee15Pct: exp5cV2.overall,
      v2MaxFee12Pct: exp5dV2.overall,
    },
  };
  console.log(fmtMetrics('[Exp 5a] Fee/1R <=15% (DMA Observed)', exp5a.overall));
  console.log(fmtMetrics('[Exp 5b] Fee/1R <=12% (DMA Observed)', exp5b.overall));
  console.log(fmtMetrics('[Exp 5c] Fee/1R <=15% (V2 0.118% RT)', exp5cV2.overall));
  console.log(fmtMetrics('[Exp 5d] Fee/1R <=12% (V2 0.118% RT)', exp5dV2.overall));

  // EXP 6: LSR minRR 2.0 vs 3.0 (isolated on LIQUIDITY_SWEEP_REVERSAL)
  const lsrOnlyConfig: Partial<ReplayRunConfig> = { strategies: ['LIQUIDITY_SWEEP_REVERSAL'] };
  const lsrBase = runUnifiedReplay(datasets, { ...baseConfig, ...lsrOnlyConfig });
  const exp6_rr2 = runExp('EXP6_LSR_MINRR_2_0', { name: 'EXP6_LSR_MINRR_2_0', lsrMinRewardRisk: 2.0 }, lsrOnlyConfig);
  const exp6_rr25 = runExp('EXP6_LSR_MINRR_2_5', { name: 'EXP6_LSR_MINRR_2_5', lsrMinRewardRisk: 2.5 }, lsrOnlyConfig);
  const exp6_rr3 = runExp('EXP6_LSR_MINRR_3_0', { name: 'EXP6_LSR_MINRR_3_0', lsrMinRewardRisk: 3.0 }, lsrOnlyConfig);
  experiments['6_LSR_MINRR_2_VS_3'] = {
    description: 'Isolated LIQUIDITY_SWEEP_REVERSAL minRewardRisk: 2.0 vs 2.5 vs 3.0 (production)',
    baseline: lsrBase.overall,
    variants: {
      lsrMinRR_2_0: exp6_rr2.overall,
      lsrMinRR_2_5: exp6_rr25.overall,
      lsrMinRR_3_0: exp6_rr3.overall,
    },
  };
  console.log(fmtMetrics('[Exp 6] LSR Baseline (prod)', lsrBase.overall));
  console.log(fmtMetrics('[Exp 6] LSR minRR = 2.0', exp6_rr2.overall));
  console.log(fmtMetrics('[Exp 6] LSR minRR = 2.5', exp6_rr25.overall));
  console.log(fmtMetrics('[Exp 6] LSR minRR = 3.0', exp6_rr3.overall));

  // EXP 7: LSR location-filter variations (edgeZonePct: 15, 25, 35, 50)
  const exp7_15 = runExp('EXP7_LSR_EDGE_15', { name: 'EXP7_LSR_EDGE_15', lsrEdgeZonePct: 15 }, lsrOnlyConfig);
  const exp7_25 = runExp('EXP7_LSR_EDGE_25', { name: 'EXP7_LSR_EDGE_25', lsrEdgeZonePct: 25 }, lsrOnlyConfig);
  const exp7_35 = runExp('EXP7_LSR_EDGE_35', { name: 'EXP7_LSR_EDGE_35', lsrEdgeZonePct: 35 }, lsrOnlyConfig);
  const exp7_50 = runExp('EXP7_LSR_EDGE_50', { name: 'EXP7_LSR_EDGE_50', lsrEdgeZonePct: 50 }, lsrOnlyConfig);
  const exp7_25_rr2 = runExp(
    'EXP7_LSR_EDGE_25_RR2',
    { name: 'EXP7_LSR_EDGE_25_RR2', lsrEdgeZonePct: 25, lsrMinRewardRisk: 2.0 },
    lsrOnlyConfig
  );
  experiments['7_LSR_LOCATION_FILTER_VARIATIONS'] = {
    description: 'Isolated LSR location edgeZonePct: 15% vs 25% vs 35% (prod) vs 50% (plus 25% + minRR 2.0 interaction)',
    baseline: lsrBase.overall,
    variants: {
      edgeZone15Pct: exp7_15.overall,
      edgeZone25Pct: exp7_25.overall,
      edgeZone35Pct: exp7_35.overall,
      edgeZone50Pct: exp7_50.overall,
      edgeZone25Pct_minRR2: exp7_25_rr2.overall,
    },
  };
  console.log(fmtMetrics('[Exp 7] LSR edgeZonePct = 15%', exp7_15.overall));
  console.log(fmtMetrics('[Exp 7] LSR edgeZonePct = 25%', exp7_25.overall));
  console.log(fmtMetrics('[Exp 7] LSR edgeZonePct = 35% (prod)', exp7_35.overall));
  console.log(fmtMetrics('[Exp 7] LSR edgeZonePct = 50%', exp7_50.overall));
  console.log(fmtMetrics('[Exp 7] LSR edge=25% + minRR=2.0', exp7_25_rr2.overall));

  // EXP 8: COIL_BREAKOUT confirmation improvements
  const coilOnlyConfig: Partial<ReplayRunConfig> = { strategies: ['COIL_BREAKOUT'] };
  const coilBase = runUnifiedReplay(datasets, { ...baseConfig, ...coilOnlyConfig });
  const exp8_strict = runExp(
    'EXP8_COIL_STRICT_CONFIRM',
    { name: 'EXP8_COIL_STRICT_CONFIRM', coilStrictConfirmation: true },
    coilOnlyConfig
  );
  experiments['8_COIL_BREAKOUT_CONFIRMATION'] = {
    description: 'Isolated COIL_BREAKOUT baseline vs strict candle-body & breakout-close confirmation',
    baseline: coilBase.overall,
    variants: {
      coilStrictConfirmation: exp8_strict.overall,
    },
  };
  console.log(fmtMetrics('[Exp 8] COIL_BREAKOUT Baseline', coilBase.overall));
  console.log(fmtMetrics('[Exp 8] COIL_BREAKOUT Strict Confirm', exp8_strict.overall));

  // EXP 9: COIL_BREAKOUT vs VCB (head-to-head + overlap measurement)
  const vcbOnlyConfig: Partial<ReplayRunConfig> = { strategies: ['VCB'] };
  const vcbBase = runUnifiedReplay(datasets, { ...baseConfig, ...vcbOnlyConfig });
  const bothBreakouts = runUnifiedReplay(datasets, { ...baseConfig, strategies: ['COIL_BREAKOUT', 'VCB'] });
  // Measure temporal overlap: how many COIL and VCB trades occur on same symbol within 4 bars of each other
  let overlapCount = 0;
  for (const ct of coilBase.trades) {
    const matched = vcbBase.trades.some(
      vt => vt.symbol === ct.symbol && Math.abs(vt.entryBar - ct.entryBar) <= 4 && vt.direction === ct.direction
    );
    if (matched) overlapCount++;
  }
  experiments['9_COIL_BREAKOUT_VS_VCB'] = {
    description: 'Head-to-head COIL_BREAKOUT vs VCB on identical dataset and same-symbol signal overlap count',
    baseline: bothBreakouts.overall,
    variants: {
      coilBreakoutOnly: coilBase.overall,
      vcbOnly: vcbBase.overall,
      combinedCoilAndVcb: bothBreakouts.overall,
    },
    extra: {
      sameSymbolDirectionWithin4BarsOverlap: overlapCount,
      coilTradeCount: coilBase.trades.length,
      vcbTradeCount: vcbBase.trades.length,
    },
  };
  console.log(fmtMetrics('[Exp 9] COIL_BREAKOUT Only', coilBase.overall));
  console.log(fmtMetrics('[Exp 9] VCB Only', vcbBase.overall));
  console.log(fmtMetrics('[Exp 9] COIL + VCB Combined', bothBreakouts.overall));
  console.log(`  -> Overlap (same symbol & direction within 4 bars): ${overlapCount} / ${coilBase.trades.length} COIL trades`);

  // EXP 10: Trade-quality scorer variations
  const exp10_prodBlockLow = runExp('EXP10A_PROD_BLOCK_LOW', {
    name: 'EXP10A_PROD_BLOCK_LOW',
    tradeQualityScorerMode: 'PRODUCTION',
    blockLowQuality: true,
  });
  const exp10_structAll = runExp('EXP10B_STRUCTURAL_ALL', {
    name: 'EXP10B_STRUCTURAL_ALL',
    tradeQualityScorerMode: 'STRUCTURAL_CALIBRATED',
    blockLowQuality: false,
  });
  const exp10_structBlockLow = runExp('EXP10C_STRUCTURAL_BLOCK_LOW', {
    name: 'EXP10C_STRUCTURAL_BLOCK_LOW',
    tradeQualityScorerMode: 'STRUCTURAL_CALIBRATED',
    blockLowQuality: true,
  });
  // Compute quality-tier breakdown for both scorers
  const qualityTierBreakdown = (res: ReplayResult) => {
    const out: Record<string, { trades: number; winRatePct: number; netProfitR: number; expectancyR: number }> = {};
    for (const q of ['High', 'Medium', 'Low'] as const) {
      const sub = res.trades.filter(t => t.tradeQuality === q);
      const wins = sub.filter(t => t.netPnlR > 0).length;
      const net = sub.reduce((s, t) => s + t.netPnlR, 0);
      out[q] = {
        trades: sub.length,
        winRatePct: sub.length > 0 ? Number(((wins / sub.length) * 100).toFixed(1)) : 0,
        netProfitR: Number(net.toFixed(2)),
        expectancyR: sub.length > 0 ? Number((net / sub.length).toFixed(3)) : 0,
      };
    }
    return out;
  };
  experiments['10_TRADE_QUALITY_SCORER_VARIATIONS'] = {
    description: 'Production trade-quality scorer vs structural-calibrated scorer (with and without blocking Low tier)',
    baseline: baselineObserved.overall,
    variants: {
      productionBlockLow: exp10_prodBlockLow.overall,
      structuralCalibratedBlockLow: exp10_structBlockLow.overall,
    },
    extra: {
      productionTiers: qualityTierBreakdown(baselineObserved),
      structuralCalibratedTiers: qualityTierBreakdown(exp10_structAll),
    },
  };
  console.log(fmtMetrics('[Exp 10a] Prod Scorer Block Low', exp10_prodBlockLow.overall));
  console.log(fmtMetrics('[Exp 10c] Structural Scorer Block Low', exp10_structBlockLow.overall));
  console.log('  -> Prod Tiers:', JSON.stringify(qualityTierBreakdown(baselineObserved)));
  console.log('  -> Struct Tiers:', JSON.stringify(qualityTierBreakdown(exp10_structAll)));

  // EXP 11: DELTA_CLIMAX confirmation requirements
  const dcOnlyConfig: Partial<ReplayRunConfig> = { strategies: ['DELTA_CLIMAX'] };
  const dcBase = runUnifiedReplay(datasets, { ...baseConfig, ...dcOnlyConfig });
  const exp11_strict = runExp(
    'EXP11_DELTA_CLIMAX_STRICT',
    { name: 'EXP11_DELTA_CLIMAX_STRICT', deltaClimaxStrictConfirmation: true },
    dcOnlyConfig
  );
  experiments['11_DELTA_CLIMAX_CONFIRMATION'] = {
    description: 'Isolated DELTA_CLIMAX baseline (AutoTrader 1-bar logic) vs strict 2-bar reversal + HTF exhaustion confirmation',
    baseline: dcBase.overall,
    variants: {
      deltaClimaxStrictConfirmation: exp11_strict.overall,
    },
  };
  console.log(fmtMetrics('[Exp 11] DELTA_CLIMAX Baseline', dcBase.overall));
  console.log(fmtMetrics('[Exp 11] DELTA_CLIMAX Strict Confirm', exp11_strict.overall));

  // =========================================================================
  // 4. CHRONOLOGICAL WALK-FORWARD OUT-OF-SAMPLE VALIDATION (4 FOLDS)
  // =========================================================================
  console.log('\n=== 4. CHRONOLOGICAL WALK-FORWARD OUT-OF-SAMPLE VALIDATION (4 FOLDS) ===');
  const wfConfigs: Array<{ key: string; config: ReplayRunConfig }> = [
    { key: 'WF_BASELINE', config: baseConfig },
    {
      key: 'WF_EXP1B_AMBER_MR_ONLY',
      config: { ...baseConfig, experiment: { name: 'AMBER_MR_ONLY', amberMeanReversionOnly: true } },
    },
    {
      key: 'WF_EXP2A_COIN_HTF',
      config: { ...baseConfig, experiment: { name: 'COIN_HTF_ONLY', htfDirectionalAlignment: 'COIN_HTF_ONLY' } },
    },
    {
      key: 'WF_EXP3A_STRATEGY_FIB',
      config: { ...baseConfig, experiment: { name: 'STRATEGY_SPECIFIC_FIB', exitProfileMode: 'STRATEGY_SPECIFIC_FIB' } },
    },
    {
      key: 'WF_EXP4A_STAGNATION_12',
      config: { ...baseConfig, experiment: { name: 'STAGNATION_12', stagnationExitBars: 12, stagnationMinProgressR: 0.5 } },
    },
    {
      key: 'WF_EXP10C_STRUCT_BLOCK_LOW',
      config: {
        ...baseConfig,
        experiment: { name: 'STRUCT_BLOCK_LOW', tradeQualityScorerMode: 'STRUCTURAL_CALIBRATED', blockLowQuality: true },
      },
    },
  ];

  const walkForwardResults: Record<string, any> = {};
  for (const item of wfConfigs) {
    const wf = runWalkForwardValidation(datasets, item.config, { warmupBars: 80, numFolds: 4 });
    walkForwardResults[item.key] = {
      foldCount: wf.foldCount,
      profitableFoldsPct: wf.profitableFoldsPct,
      inSampleOverall: wf.inSampleOverall,
      oosOverall: wf.oosOverall,
      folds: wf.folds.map(f => ({
        foldIndex: f.foldIndex,
        trainRange: [f.trainStartBar, f.trainEndBar],
        testRange: [f.testStartBar, f.testEndBar],
        trainTrades: f.trainMetrics.trades,
        trainNetR: f.trainMetrics.netProfitR,
        testTrades: f.testMetrics.trades,
        testWinRatePct: f.testMetrics.winRatePct,
        testNetR: f.testMetrics.netProfitR,
        testExpectancyR: f.testMetrics.expectancyR,
        testPF: f.testMetrics.profitFactor,
      })),
    };
    console.log(
      fmtMetrics(`${item.key} (OOS ${wf.profitableFoldsPct}% folds+)`, wf.oosOverall)
    );
  }

  // =========================================================================
  // 5. READ-ONLY HISTORICAL TRADE LOG ACCURACY REPORT
  // =========================================================================
  let historicalAccuracy: any = null;
  const logPath = path.join(process.cwd(), 'data', 'trade_logs.jsonl');
  if (fs.existsSync(logPath)) {
    const rows = fs
      .readFileSync(logPath, 'utf-8')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => JSON.parse(l));
    const acc = analyzeTradeLogAccuracy(rows);
    historicalAccuracy = {
      rawRowCount: acc.rawRowCount,
      dedupedRowCount: acc.dedupedRowCount,
      closedPositionCount: acc.closedPositions.length,
      orphanPartialCount: acc.orphanPartials.length,
      legacyMfeMaeAnomalyCount: acc.legacyMfeMaeAnomalyCount,
      inferredReconciliationCount: acc.inferredReconciliationCount,
      actualFeeRecordCount: acc.actualFeeRecordCount,
      estimatedFeeRecordCount: acc.estimatedFeeRecordCount,
      segments: acc.segments,
    };
    console.log('\n=== 5. HISTORICAL TRADE LOG ACCURACY SNAPSHOT ===');
    console.log(JSON.stringify(historicalAccuracy, null, 2));
  }

  // Save full structured JSON output to .backtest_cache/phase3a_results.json
  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3a_results.json');
  const fullOutput = {
    generatedAt: new Date().toISOString(),
    symbols: SYMBOLS,
    daysBack: DAYS_BACK,
    btcMeta,
    baseline: {
      dmaObserved: {
        overall: baselineObserved.overall,
        byStrategy: baselineObserved.byStrategy,
        byRegime: baselineObserved.byRegime,
        byStrategyAndRegime: baselineObserved.byStrategyAndRegime,
        byExitReason: baselineObserved.byExitReason,
        isolatedPerStrategy: Object.fromEntries(
          Object.entries(isolatedStrategies).map(([k, v]) => [k, { overall: v.overall, byRegime: v.byRegime, byExitReason: v.byExitReason }])
        ),
      },
      dmaRaw: baselineRawDma.overall,
      configuredV2: baselineV2.overall,
      conservativeStress: baselineStress.overall,
    },
    slippageSensitivity: {
      dmaObserved: slippageObserved,
      configuredV2: slippageV2,
    },
    experiments,
    walkForward: walkForwardResults,
    historicalAccuracy,
  };
  fs.writeFileSync(outPath, JSON.stringify(fullOutput, null, 2));
  console.log(`\n[Phase 3A] Full results written to ${outPath}`);
}

main().catch(err => {
  console.error('[Phase 3A] Experiment runner failed:', err);
  process.exit(1);
});
