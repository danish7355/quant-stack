/**
 * Statistical Confidence, Cluster-Adjusted Sample Size, Outlier Dependence,
 * and Acceptance Gate Evaluation (Phase 3B)
 */

import { PerformanceMetrics, ReplayTrade } from './replayEngine';

export interface ConfidenceInterval {
  point: number;
  lower95: number;
  upper95: number;
}

export interface OutlierDependenceReport {
  bestTradeR: number;
  secondBestTradeR: number;
  netProfitR: number;
  netExcludingBest1R: number;
  netExcludingBest2R: number;
  profitFactorExcludingBest1: number;
  topTradeShareOfGrossWinPct: number;
  dependentOnSingleTrade: boolean;
}

export interface StatisticalSummary {
  trades: number;
  /** Number of non-overlapping time clusters across symbols (effective independent observations) */
  effectiveIndependentClusters: number;
  avgClusterSize: number;
  winRateCI95Pct: ConfidenceInterval;
  expectancyCI95R: ConfidenceInterval;
  bootstrapExpectancyCI95R: ConfidenceInterval;
  /** Cluster-adjusted SE 95% CI for expectancy (conservative for correlated crypto coins) */
  clusterAdjustedExpectancyCI95R: ConfidenceInterval;
  outliers: OutlierDependenceReport;
}

export interface AcceptanceGateReport {
  passedAll: boolean;
  criteria: {
    winRateAbove50: { pass: boolean; actual: number; target: string };
    positiveNetExpectancy: { pass: boolean; actual: number; target: string };
    profitFactorAbove135: { pass: boolean; actual: number; target: string };
    walkForwardFolds70Pct: { pass: boolean; actual: number; target: string };
    notSingleTradeDependent: { pass: boolean; actual: number; target: string };
    stableAtHigherSlippage15Bps: { pass: boolean; actual: number; target: string };
    sufficientOosSample: { pass: boolean; actual: number; effectiveN: number; target: string };
  };
}

/**
 * Wilson score 95% confidence interval for a binomial proportion (returned in % [0..100]).
 */
export function wilsonWinRateCI95Pct(wins: number, n: number): ConfidenceInterval {
  if (n <= 0) return { point: 0, lower95: 0, upper95: 0 };
  const z = 1.959963984540054;
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    point: Number((p * 100).toFixed(2)),
    lower95: Number((Math.max(0, center - half) * 100).toFixed(2)),
    upper95: Number((Math.min(1, center + half) * 100).toFixed(2)),
  };
}

/**
 * Groups trades into overlapping chronological clusters across symbols to estimate
 * effective independent sample size under cross-coin crypto correlation.
 */
export function buildOverlappingTimeClusters(trades: ReplayTrade[]): ReplayTrade[][] {
  if (trades.length === 0) return [];
  const sorted = [...trades].sort((a, b) => a.entryTimeSec - b.entryTimeSec);
  const clusters: ReplayTrade[][] = [];
  let current: ReplayTrade[] = [sorted[0]];
  let currentMaxExit = sorted[0].exitTimeSec;

  for (let i = 1; i < sorted.length; i++) {
    const t = sorted[i];
    if (t.entryTimeSec <= currentMaxExit) {
      current.push(t);
      if (t.exitTimeSec > currentMaxExit) currentMaxExit = t.exitTimeSec;
    } else {
      clusters.push(current);
      current = [t];
      currentMaxExit = t.exitTimeSec;
    }
  }
  clusters.push(current);
  return clusters;
}

/**
 * Deterministic PRNG (Mulberry32) so bootstrap intervals are 100% reproducible.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeOutlierDependence(trades: ReplayTrade[]): OutlierDependenceReport {
  if (trades.length === 0) {
    return {
      bestTradeR: 0,
      secondBestTradeR: 0,
      netProfitR: 0,
      netExcludingBest1R: 0,
      netExcludingBest2R: 0,
      profitFactorExcludingBest1: 0,
      topTradeShareOfGrossWinPct: 0,
      dependentOnSingleTrade: false,
    };
  }
  const sortedDesc = [...trades].sort((a, b) => b.netPnlR - a.netPnlR);
  const best1 = sortedDesc[0].netPnlR;
  const best2 = sortedDesc.length > 1 ? sortedDesc[1].netPnlR : 0;
  const netProfitR = trades.reduce((acc, t) => acc + t.netPnlR, 0);
  const netEx1 = netProfitR - best1;
  const netEx2 = netProfitR - best1 - best2;

  const grossWinsAll = trades.filter(t => t.netPnlR > 0).reduce((acc, t) => acc + t.netPnlR, 0);
  const grossLossesAll = trades.filter(t => t.netPnlR <= 0).reduce((acc, t) => acc + Math.abs(t.netPnlR), 0);
  const grossWinsEx1 = Math.max(0, grossWinsAll - Math.max(0, best1));
  const pfEx1 = grossLossesAll > 0 ? grossWinsEx1 / grossLossesAll : grossWinsEx1 > 0 ? 99 : 0;
  const topShare = grossWinsAll > 0 && best1 > 0 ? (best1 / grossWinsAll) * 100 : 0;

  // Dependent if positive net profit turns <= 0 without the single best trade, OR best trade > 35% of gross wins
  const dependent = (netProfitR > 0 && netEx1 <= 0) || (netProfitR > 0 && topShare > 35);

  return {
    bestTradeR: Number(best1.toFixed(4)),
    secondBestTradeR: Number(best2.toFixed(4)),
    netProfitR: Number(netProfitR.toFixed(4)),
    netExcludingBest1R: Number(netEx1.toFixed(4)),
    netExcludingBest2R: Number(netEx2.toFixed(4)),
    profitFactorExcludingBest1: Number(pfEx1.toFixed(3)),
    topTradeShareOfGrossWinPct: Number(topShare.toFixed(1)),
    dependentOnSingleTrade: dependent,
  };
}

export function computeStatisticalSummary(
  trades: ReplayTrade[],
  bootstrapIterations: number = 1000
): StatisticalSummary {
  const n = trades.length;
  const wins = trades.filter(t => t.netPnlR > 0).length;
  const wrCI = wilsonWinRateCI95Pct(wins, n);
  const outliers = computeOutlierDependence(trades);

  if (n === 0) {
    const zero: ConfidenceInterval = { point: 0, lower95: 0, upper95: 0 };
    return {
      trades: 0,
      effectiveIndependentClusters: 0,
      avgClusterSize: 0,
      winRateCI95Pct: wrCI,
      expectancyCI95R: zero,
      bootstrapExpectancyCI95R: zero,
      clusterAdjustedExpectancyCI95R: zero,
      outliers,
    };
  }

  const rs = trades.map(t => t.netPnlR);
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? rs.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1) : 0;
  const se = Math.sqrt(variance / n);
  const z = 1.959963984540054;
  const expectancyCI95R: ConfidenceInterval = {
    point: Number(mean.toFixed(4)),
    lower95: Number((mean - z * se).toFixed(4)),
    upper95: Number((mean + z * se).toFixed(4)),
  };

  // Deterministic percentile bootstrap
  const rng = mulberry32(42 + n);
  const bootMeans: number[] = [];
  for (let b = 0; b < bootstrapIterations; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += rs[Math.floor(rng() * n)];
    }
    bootMeans.push(s / n);
  }
  bootMeans.sort((a, b) => a - b);
  const loIdx = Math.floor(0.025 * bootstrapIterations);
  const hiIdx = Math.min(bootstrapIterations - 1, Math.floor(0.975 * bootstrapIterations));
  const bootstrapExpectancyCI95R: ConfidenceInterval = {
    point: Number(mean.toFixed(4)),
    lower95: Number(bootMeans[loIdx].toFixed(4)),
    upper95: Number(bootMeans[hiIdx].toFixed(4)),
  };

  // Cluster-adjusted SE using overlapping trade time clusters
  const clusters = buildOverlappingTimeClusters(trades);
  const k = clusters.length;
  const clusterMeans = clusters.map(c => c.reduce((acc, t) => acc + t.netPnlR, 0) / c.length);
  const clusterMean = clusterMeans.reduce((a, b) => a + b, 0) / k;
  const clusterVar =
    k > 1 ? clusterMeans.reduce((acc, v) => acc + (v - clusterMean) ** 2, 0) / (k - 1) : variance;
  const clusterSe = Math.sqrt(clusterVar / Math.max(1, k));
  const clusterAdjustedExpectancyCI95R: ConfidenceInterval = {
    point: Number(mean.toFixed(4)),
    lower95: Number((mean - z * clusterSe).toFixed(4)),
    upper95: Number((mean + z * clusterSe).toFixed(4)),
  };

  return {
    trades: n,
    effectiveIndependentClusters: k,
    avgClusterSize: Number((n / k).toFixed(2)),
    winRateCI95Pct: wrCI,
    expectancyCI95R,
    bootstrapExpectancyCI95R,
    clusterAdjustedExpectancyCI95R,
    outliers,
  };
}

/**
 * Evaluates a candidate configuration strictly against the 7 Phase 3B Acceptance Criteria.
 */
export function evaluateAcceptanceCriteria(params: {
  oosOverall: PerformanceMetrics;
  oosTrades: ReplayTrade[];
  profitableFoldsPct: number;
  oosNetExpectancyAt15Bps: number;
  minOosTrades?: number;
  minEffectiveClusters?: number;
}): AcceptanceGateReport {
  const {
    oosOverall,
    oosTrades,
    profitableFoldsPct,
    oosNetExpectancyAt15Bps,
    minOosTrades = 40,
    minEffectiveClusters = 25,
  } = params;

  const stats = computeStatisticalSummary(oosTrades, 500);
  const criteria = {
    winRateAbove50: {
      pass: oosOverall.winRatePct > 50,
      actual: oosOverall.winRatePct,
      target: '> 50.0%',
    },
    positiveNetExpectancy: {
      pass: oosOverall.expectancyR > 0,
      actual: oosOverall.expectancyR,
      target: '> 0.000R',
    },
    profitFactorAbove135: {
      pass: oosOverall.profitFactor >= 1.35,
      actual: oosOverall.profitFactor,
      target: '>= 1.35',
    },
    walkForwardFolds70Pct: {
      pass: profitableFoldsPct >= 70,
      actual: profitableFoldsPct,
      target: '>= 70.0% of OOS folds',
    },
    notSingleTradeDependent: {
      pass: oosOverall.netProfitR > 0 && !stats.outliers.dependentOnSingleTrade && stats.outliers.netExcludingBest1R > 0,
      actual: stats.outliers.netExcludingBest1R,
      target: 'Net ex-best-1 > 0R & top trade <= 35% of gross wins',
    },
    stableAtHigherSlippage15Bps: {
      pass: oosNetExpectancyAt15Bps > 0,
      actual: oosNetExpectancyAt15Bps,
      target: 'OOS expectancy > 0R at 15 bps/side',
    },
    sufficientOosSample: {
      pass: oosOverall.trades >= minOosTrades && stats.effectiveIndependentClusters >= minEffectiveClusters,
      actual: oosOverall.trades,
      effectiveN: stats.effectiveIndependentClusters,
      target: `>= ${minOosTrades} OOS trades & >= ${minEffectiveClusters} independent clusters`,
    },
  };

  const passedAll = Object.values(criteria).every(c => c.pass);
  return { passedAll, criteria };
}
