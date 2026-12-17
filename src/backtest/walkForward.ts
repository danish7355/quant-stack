/**
 * Chronological Train/Test, Rolling Walk-Forward Validation, and Slippage Sensitivity Runner (Phase 3A)
 */

import {
  CostModelConfig,
  SLIPPAGE_SENSITIVITY_BPS,
  resolveCostModel,
  withSlippageBps,
} from './costModel';
import {
  PerformanceMetrics,
  ReplayDataset,
  ReplayResult,
  ReplayRunConfig,
  ReplayTrade,
  runUnifiedReplay,
  summarizeTrades,
} from './replayEngine';

export interface WalkForwardFoldResult {
  foldIndex: number;
  trainStartBar: number;
  trainEndBar: number;
  testStartBar: number;
  testEndBar: number;
  trainMetrics: PerformanceMetrics;
  testMetrics: PerformanceMetrics;
  testTrades: ReplayTrade[];
}

export interface WalkForwardReport {
  label: string;
  costModel: CostModelConfig;
  foldCount: number;
  folds: WalkForwardFoldResult[];
  /** Strictly out-of-sample trades stitched across all test folds */
  oosTrades: ReplayTrade[];
  oosOverall: PerformanceMetrics;
  profitableFoldsPct: number;
  inSampleOverall: PerformanceMetrics;
}

export interface SlippageSensitivityPoint {
  slippageBps: number;
  costLabel: string;
  overall: PerformanceMetrics;
}

/**
 * Runs chronological rolling walk-forward validation across aligned datasets.
 * Ensures zero temporal overlap between training folds and out-of-sample test folds.
 */
export function runWalkForwardValidation(
  datasets: ReplayDataset[],
  baseConfig: ReplayRunConfig,
  options: {
    warmupBars?: number;
    trainRatio?: number;
    numFolds?: number;
  } = {}
): WalkForwardReport {
  const warmup = Math.max(60, options.warmupBars ?? baseConfig.warmupBars ?? 60);
  const numFolds = Math.max(2, options.numFolds ?? 4);
  const minLen = datasets.reduce((min, d) => Math.min(min, d.execCandles.length), Infinity);
  const usableBars = Math.max(0, minLen - warmup);

  const folds: WalkForwardFoldResult[] = [];
  const allOosTrades: ReplayTrade[] = [];
  const allIsTrades: ReplayTrade[] = [];
  const costModel = resolveCostModel(baseConfig.costModel);

  if (!Number.isFinite(usableBars) || usableBars < numFolds * 40) {
    return {
      label: baseConfig.experiment?.name || 'BASELINE',
      costModel,
      foldCount: 0,
      folds: [],
      oosTrades: [],
      oosOverall: summarizeTrades([]),
      profitableFoldsPct: 0,
      inSampleOverall: summarizeTrades([]),
    };
  }

  // Rolling anchored/sliding split: divide usable history into (numFolds + 2) equal blocks;
  // fold k trains on 2 blocks and tests strictly out-of-sample on the immediately following 1 block.
  const totalBlocks = numFolds + 2;
  const blockSize = Math.floor(usableBars / totalBlocks);

  for (let f = 0; f < numFolds; f++) {
    const trainStartBar = warmup + f * blockSize;
    const trainEndBar = trainStartBar + 2 * blockSize - 1;
    const testStartBar = trainEndBar + 1;
    const testEndBar = f === numFolds - 1 ? minLen - 1 : Math.min(minLen - 1, testStartBar + blockSize - 1);

    if (testEndBar <= testStartBar + 10) continue;

    const trainRes = runUnifiedReplay(datasets, {
      ...baseConfig,
      warmupBars: warmup,
      startBarIdx: trainStartBar,
      endBarIdx: trainEndBar,
    });

    const testRes = runUnifiedReplay(datasets, {
      ...baseConfig,
      warmupBars: warmup,
      startBarIdx: testStartBar,
      endBarIdx: testEndBar,
    });

    folds.push({
      foldIndex: f + 1,
      trainStartBar,
      trainEndBar,
      testStartBar,
      testEndBar,
      trainMetrics: trainRes.overall,
      testMetrics: testRes.overall,
      testTrades: testRes.trades,
    });

    allIsTrades.push(...trainRes.trades);
    allOosTrades.push(...testRes.trades);
  }

  const activeFolds = folds.filter(f => f.testMetrics.trades > 0);
  const profitableFolds = activeFolds.filter(f => f.testMetrics.netProfitR > 0).length;
  const profitableFoldsPct = activeFolds.length > 0 ? Number(((profitableFolds / activeFolds.length) * 100).toFixed(1)) : 0;

  return {
    label: baseConfig.experiment?.name || 'BASELINE',
    costModel,
    foldCount: folds.length,
    folds,
    oosTrades: allOosTrades,
    oosOverall: summarizeTrades(allOosTrades),
    profitableFoldsPct,
    inSampleOverall: summarizeTrades(allIsTrades),
  };
}

/**
 * Runs slippage sensitivity analysis across 5, 10, 15, and 25 bps (or custom grid).
 */
export function runSlippageSensitivityGrid(
  datasets: ReplayDataset[],
  baseConfig: ReplayRunConfig,
  bpsList: readonly number[] = SLIPPAGE_SENSITIVITY_BPS
): SlippageSensitivityPoint[] {
  const baseCost = resolveCostModel(baseConfig.costModel);
  return bpsList.map(bps => {
    const cm = withSlippageBps(baseCost, bps);
    const res: ReplayResult = runUnifiedReplay(datasets, {
      ...baseConfig,
      costModel: cm,
    });
    return {
      slippageBps: bps,
      costLabel: cm.label,
      overall: res.overall,
    };
  });
}
