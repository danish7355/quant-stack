/**
 * Phase 3C: Independent Shadow Performance Analytics & Prospective Forward-Validation Evaluator
 *
 * Strictly computes separate performance reports for C6_SHADOW, C8_SHADOW, BASELINE_1H_PROD,
 * OBS_REGIME_COIL_COMP, and OBS_REGIME_RANGE_V1 without combining candidate ledgers.
 * Includes Wilson 95% WR CI, cluster-adjusted Expectancy 95% CI, cost sensitivity (10/15/25 bps + V2),
 * chronological period splits, regime/direction breakdowns, order-book telemetry coverage,
 * and cross-candidate overlap diagnostics.
 */

import { type PerformanceMetrics, type ReplayTrade, summarizeTrades } from '../backtest/replayEngine';
import { type StatisticalSummary, computeStatisticalSummary } from '../backtest/statistics';
import {
  type HistoricalBacktestReference,
  SHADOW_PORTFOLIO_CONFIGS,
  type ShadowPortfolioId,
  type ShadowPortfolioRole,
} from './shadowConfigs';
import type {
  ShadowOpenPosition,
  ShadowPendingEntry,
  ShadowPortfolioPersistedState,
  ShadowSignalRecord,
  ShadowTradeRecord,
} from './shadowEngine';

export interface ShadowCostSensitivityRow {
  scenarioLabel: string;
  feeSchedule: string;
  assumedSlippageBpsPerSide: number;
  trades: number;
  winRatePct: number;
  netProfitR: number;
  expectancyR: number;
  profitFactor: number;
}

export interface ShadowTelemetryCoverage {
  signalsTotal: number;
  signalsWithOrderBook: number;
  signalOrderBookCoveragePct: number;
  tradesTotal: number;
  tradesWithEntryOrderBook: number;
  tradesWithExitOrderBook: number;
  avgObservedSpreadBps: number | null;
  avgObservedTop20DepthUsd: number | null;
  avgEstimatedImpactBpsAtNotional: number | null;
  avgObservedFundingRate8hPct: number | null;
  verifiedFeeSchedule: string;
  assumedSlippageNote: string;
}

export interface ShadowForwardValidationStatus {
  status: 'INSUFFICIENT_SAMPLE_COLLECTING' | 'PASSING_INITIAL_CRITERIA' | 'INVESTIGATE_DETERIORATION';
  closedTrades: number;
  minTradesRequired: number;
  targetTrades: number;
  observationDaysElapsed: number;
  minObservationDays: number;
  targetObservationDays: number;
  sampleReadyForInitialReview: boolean;
  sampleReadyForFullReview: boolean;
  checks: {
    winRateAbove50: { met: boolean; actual: number; target: string };
    positiveExpectancy: { met: boolean; actual: number; target: string };
    profitFactorAbove135: { met: boolean; actual: number; target: string };
    positiveAt15Bps: { met: boolean; actual: number; target: string };
    positiveAt25Bps: { met: boolean; actual: number; target: string };
    bothDirectionsPositive: { met: boolean; longExpR: number; shortExpR: number; target: string };
  };
  deteriorationAlert: string | null;
}

export interface ShadowPortfolioReport {
  configId: ShadowPortfolioId;
  label: string;
  role: ShadowPortfolioRole;
  executionMode: 'SHADOW_PAPER_ONLY';
  prospectiveStartIso: string;
  lastScanIso: string | null;
  observationDaysElapsed: number;
  counters: ShadowPortfolioPersistedState['counters'];
  rejectReasonCounts: Record<string, number>;
  pendingOrders: ShadowPendingEntry[];
  openPositions: ShadowOpenPosition[];
  overall: PerformanceMetrics;
  statistics: StatisticalSummary;
  byDirection: {
    LONG: PerformanceMetrics;
    SHORT: PerformanceMetrics;
  };
  byRegime: Record<string, PerformanceMetrics>;
  byMacroBucket: Record<string, PerformanceMetrics>;
  byStrategy: Record<string, PerformanceMetrics>;
  byExitReason: Record<string, PerformanceMetrics>;
  byChronologicalPeriod: Array<{
    periodLabel: string;
    trades: number;
    winRatePct: number;
    netProfitR: number;
    expectancyR: number;
    profitFactor: number;
  }>;
  costSensitivity: ShadowCostSensitivityRow[];
  telemetryCoverage: ShadowTelemetryCoverage;
  forwardValidation: ShadowForwardValidationStatus;
  historicalComparison: {
    reference: HistoricalBacktestReference | null;
    deltaWinRatePct: number | null;
    deltaExpectancyR: number | null;
    deltaProfitFactor: number | null;
  };
  recentSignals: ShadowSignalRecord[];
  recentTrades: ShadowTradeRecord[];
}

export interface CrossCandidateOverlapReport {
  c6ClosedTrades: number;
  c8ClosedTrades: number;
  overlappingTradeWindows: number;
  overlappingSameSymbolDirection: number;
  overlappingSignalBars: number;
  note: string;
}

function toReplayTradeAdapter(t: ShadowTradeRecord, overrideNetR?: number): ReplayTrade {
  const net = overrideNetR !== undefined ? overrideNetR : t.netPnlR;
  return {
    id: t.id,
    symbol: t.symbol,
    strategy: t.strategy,
    direction: t.direction,
    executionMethod: t.executionMethod,
    fillFraction: 1,
    signalBar: t.signalBarTimeSec,
    signalTimeSec: t.signalBarTimeSec,
    signalPrice: t.signalPrice,
    entryBar: t.entryBarTimeSec,
    entryTimeSec: t.entryBarTimeSec,
    rawEntryPrice: t.rawEntryPrice,
    fillEntryPrice: t.fillEntryPrice,
    initialStopPrice: t.initialStopPrice,
    stopDistancePct: t.stopDistancePct,
    finalStopPrice: t.finalStopPrice,
    exitBar: t.exitBarTimeSec,
    exitTimeSec: t.exitBarTimeSec,
    finalExitPrice: t.fillExitPrice,
    exitReason: t.exitReason,
    coinRegimeAtEntry: t.coinRegimeAtEntry,
    macroRegimeAtEntry: t.macroRegimeAtEntry,
    macroColorAtEntry: t.macroColorAtEntry,
    tradeQuality: t.tradeQuality,
    qualityScore: t.qualityScore,
    structuralRR: t.structuralRR,
    barsHeld: t.barsHeld,
    holdMinutes: t.holdMinutes,
    partialCount: t.partialCount,
    legs: t.legs,
    grossPnlR: t.grossPnlR,
    slippedGrossPnlR: t.slippedGrossPnlR,
    slippageCostR: t.slippageCostR,
    feeCostR: t.feeCostR,
    fundingCostR: t.fundingCostR,
    totalCostR: t.totalCostR,
    netPnlR: net,
    feeShareOf1R: t.feeShareOf1R,
    mfeR: t.mfeR,
    maeR: t.maeR,
    captureEfficiency: t.captureEfficiency,
  };
}

function mapRegimeToMacroBucket(regime: string): string {
  if (regime === 'TRENDING_UP' || regime === 'BREAKOUT_UP') return 'BULLISH';
  if (regime === 'TRENDING_DOWN' || regime === 'BREAKOUT_DOWN') return 'BEARISH';
  if (regime === 'RANGING' || regime === 'COMPRESSION') return 'RANGING_COMPRESSION';
  if (regime === 'EXHAUSTION_UP' || regime === 'EXHAUSTION_DOWN') return 'EXHAUSTION';
  return 'TRANSITIONAL_OTHER';
}

function groupMetrics(trades: ReplayTrade[], keyFn: (t: ReplayTrade) => string): Record<string, PerformanceMetrics> {
  const map = new Map<string, ReplayTrade[]>();
  for (const t of trades) {
    const k = keyFn(t);
    const arr = map.get(k) || [];
    arr.push(t);
    map.set(k, arr);
  }
  const out: Record<string, PerformanceMetrics> = {};
  for (const [k, list] of map.entries()) {
    out[k] = summarizeTrades(list);
  }
  return out;
}

function buildChronologicalPeriods(trades: ShadowTradeRecord[]) {
  if (trades.length === 0) return [];
  const byWeek = new Map<string, ReplayTrade[]>();
  for (const t of trades) {
    const d = new Date(t.exitBarTimeSec * 1000);
    const year = d.getUTCFullYear();
    const startOfYear = Date.UTC(year, 0, 1);
    const weekNum = Math.ceil(((d.getTime() - startOfYear) / 86_400_000 + 1) / 7);
    const key = `${year}-W${String(weekNum).padStart(2, '0')}`;
    const arr = byWeek.get(key) || [];
    arr.push(toReplayTradeAdapter(t));
    byWeek.set(key, arr);
  }
  return Array.from(byWeek.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([periodLabel, list]) => {
      const m = summarizeTrades(list);
      return {
        periodLabel,
        trades: m.trades,
        winRatePct: m.winRatePct,
        netProfitR: m.netProfitR,
        expectancyR: m.expectancyR,
        profitFactor: m.profitFactor,
      };
    });
}

function meanOrNull(values: Array<number | null | undefined>, digits = 3): number | null {
  const valid = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  return Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(digits));
}

export function buildShadowPortfolioReport(params: {
  configId: ShadowPortfolioId;
  state: ShadowPortfolioPersistedState;
  signals: ShadowSignalRecord[];
  trades: ShadowTradeRecord[];
  nowMs?: number;
}): ShadowPortfolioReport {
  const { configId, state, signals, trades, nowMs = Date.now() } = params;
  const cfg = SHADOW_PORTFOLIO_CONFIGS[configId];
  const replayTrades = trades.map(t => toReplayTradeAdapter(t));

  const overall = summarizeTrades(replayTrades);
  const statistics = computeStatisticalSummary(replayTrades, 500);
  const longMetrics = summarizeTrades(replayTrades.filter(t => t.direction === 'LONG'));
  const shortMetrics = summarizeTrades(replayTrades.filter(t => t.direction === 'SHORT'));

  const sens10 = summarizeTrades(trades.map(t => toReplayTradeAdapter(t, t.sensitivityNetPnlR.dmaCurrent10Bps)));
  const sens15 = summarizeTrades(trades.map(t => toReplayTradeAdapter(t, t.sensitivityNetPnlR.dmaCurrent15Bps)));
  const sens25 = summarizeTrades(trades.map(t => toReplayTradeAdapter(t, t.sensitivityNetPnlR.dmaCurrent25Bps)));
  const sensV2 = summarizeTrades(trades.map(t => toReplayTradeAdapter(t, t.sensitivityNetPnlR.configuredV2_10Bps)));

  const costSensitivity: ShadowCostSensitivityRow[] = [
    {
      scenarioLabel: 'DMA Current Raw (10 bps assumed slip)',
      feeSchedule: 'Verified 0.015%/side, 0% GST',
      assumedSlippageBpsPerSide: 10,
      trades: sens10.trades,
      winRatePct: sens10.winRatePct,
      netProfitR: sens10.netProfitR,
      expectancyR: sens10.expectancyR,
      profitFactor: sens10.profitFactor,
    },
    {
      scenarioLabel: 'DMA Current Raw (15 bps stress)',
      feeSchedule: 'Verified 0.015%/side, 0% GST',
      assumedSlippageBpsPerSide: 15,
      trades: sens15.trades,
      winRatePct: sens15.winRatePct,
      netProfitR: sens15.netProfitR,
      expectancyR: sens15.expectancyR,
      profitFactor: sens15.profitFactor,
    },
    {
      scenarioLabel: 'DMA Current Raw (25 bps severe stress)',
      feeSchedule: 'Verified 0.015%/side, 0% GST',
      assumedSlippageBpsPerSide: 25,
      trades: sens25.trades,
      winRatePct: sens25.winRatePct,
      netProfitR: sens25.netProfitR,
      expectancyR: sens25.expectancyR,
      profitFactor: sens25.profitFactor,
    },
    {
      scenarioLabel: 'Configured V2 (0.05% + 18% GST, 10 bps slip)',
      feeSchedule: 'Configured 0.118% RT',
      assumedSlippageBpsPerSide: 10,
      trades: sensV2.trades,
      winRatePct: sensV2.winRatePct,
      netProfitR: sensV2.netProfitR,
      expectancyR: sensV2.expectancyR,
      profitFactor: sensV2.profitFactor,
    },
  ];

  const sigBooks = signals.map(s => s.orderBookAtSignal).filter(b => b && b.isAvailable);
  const entryBooks = trades.map(t => t.orderBookAtEntry).filter(b => b && b.isAvailable);
  const exitBooks = trades.map(t => t.orderBookAtExit).filter(b => b && b.isAvailable);
  const allBooks = [...sigBooks, ...entryBooks, ...exitBooks];

  const telemetryCoverage: ShadowTelemetryCoverage = {
    signalsTotal: signals.length,
    signalsWithOrderBook: sigBooks.length,
    signalOrderBookCoveragePct: signals.length > 0 ? Number(((sigBooks.length / signals.length) * 100).toFixed(1)) : 0,
    tradesTotal: trades.length,
    tradesWithEntryOrderBook: entryBooks.length,
    tradesWithExitOrderBook: exitBooks.length,
    avgObservedSpreadBps: meanOrNull(allBooks.map(b => b?.spreadBps), 3),
    avgObservedTop20DepthUsd: meanOrNull(
      allBooks.map(b =>
        b?.bidDepthTop20Usd != null && b?.askDepthTop20Usd != null
          ? (b.bidDepthTop20Usd + b.askDepthTop20Usd) / 2
          : null
      ),
      2
    ),
    avgEstimatedImpactBpsAtNotional: meanOrNull(allBooks.map(b => b?.estimatedMarketImpactBps), 3),
    avgObservedFundingRate8hPct: meanOrNull(allBooks.map(b => b?.observedFundingRate8hPct), 5),
    verifiedFeeSchedule: cfg.primaryCostModel.label,
    assumedSlippageNote:
      'Paper/shadow trading does NOT measure actual CoinSwitch execution slippage. Spread & depth are observed from public Binance L2 feeds; slippage (10/15/25 bps) is explicitly assumed.',
  };

  const startMs = new Date(state.prospectiveStartIso).getTime();
  const observationDaysElapsed = Number(Math.max(0, (nowMs - startMs) / 86_400_000).toFixed(2));
  const sampleReadyInitial = overall.trades >= cfg.validationTargets.minClosedTradesInitial;
  const sampleReadyFull =
    overall.trades >= cfg.validationTargets.targetClosedTrades &&
    observationDaysElapsed >= cfg.validationTargets.minObservationDays;

  const checks = {
    winRateAbove50: { met: overall.winRatePct > 50, actual: overall.winRatePct, target: '> 50.0%' },
    positiveExpectancy: { met: overall.expectancyR > 0, actual: overall.expectancyR, target: '> 0.000R' },
    profitFactorAbove135: { met: overall.profitFactor >= 1.35, actual: overall.profitFactor, target: '>= 1.35' },
    positiveAt15Bps: { met: sens15.expectancyR > 0, actual: sens15.expectancyR, target: '> 0.000R @ 15bps' },
    positiveAt25Bps: { met: sens25.expectancyR > 0, actual: sens25.expectancyR, target: '> 0.000R @ 25bps' },
    bothDirectionsPositive: {
      met: longMetrics.expectancyR > 0 && shortMetrics.expectancyR > 0,
      longExpR: longMetrics.expectancyR,
      shortExpR: shortMetrics.expectancyR,
      target: 'Long & Short > 0R',
    },
  };

  let status: ShadowForwardValidationStatus['status'] = 'INSUFFICIENT_SAMPLE_COLLECTING';
  let deteriorationAlert: string | null = null;
  if (sampleReadyInitial) {
    const coreMet =
      checks.winRateAbove50.met &&
      checks.positiveExpectancy.met &&
      checks.profitFactorAbove135.met &&
      checks.positiveAt15Bps.met;
    if (coreMet) {
      status = 'PASSING_INITIAL_CRITERIA';
    } else {
      status = 'INVESTIGATE_DETERIORATION';
      deteriorationAlert =
        'Prospective performance is below target criteria with >= 30 closed trades. Investigate regime/execution causes rather than optimizing parameters.';
    }
  }

  const ref = cfg.historicalReference;
  const historicalComparison = {
    reference: ref,
    deltaWinRatePct: ref && overall.trades > 0 ? Number((overall.winRatePct - ref.winRatePct).toFixed(2)) : null,
    deltaExpectancyR: ref && overall.trades > 0 ? Number((overall.expectancyR - ref.expectancyR).toFixed(4)) : null,
    deltaProfitFactor: ref && overall.trades > 0 ? Number((overall.profitFactor - ref.profitFactor).toFixed(3)) : null,
  };

  return {
    configId,
    label: cfg.label,
    role: cfg.role,
    executionMode: 'SHADOW_PAPER_ONLY',
    prospectiveStartIso: state.prospectiveStartIso,
    lastScanIso: state.lastScanIso,
    observationDaysElapsed,
    counters: state.counters,
    rejectReasonCounts: state.rejectReasonCounts,
    pendingOrders: Object.values(state.pendingBySymbol),
    openPositions: Object.values(state.openPositionBySymbol),
    overall,
    statistics,
    byDirection: { LONG: longMetrics, SHORT: shortMetrics },
    byRegime: groupMetrics(replayTrades, t => t.coinRegimeAtEntry),
    byMacroBucket: groupMetrics(replayTrades, t => mapRegimeToMacroBucket(t.coinRegimeAtEntry)),
    byStrategy: groupMetrics(replayTrades, t => t.strategy),
    byExitReason: groupMetrics(replayTrades, t => t.exitReason),
    byChronologicalPeriod: buildChronologicalPeriods(trades),
    costSensitivity,
    telemetryCoverage,
    forwardValidation: {
      status,
      closedTrades: overall.trades,
      minTradesRequired: cfg.validationTargets.minClosedTradesInitial,
      targetTrades: cfg.validationTargets.targetClosedTrades,
      observationDaysElapsed,
      minObservationDays: cfg.validationTargets.minObservationDays,
      targetObservationDays: cfg.validationTargets.targetObservationDays,
      sampleReadyForInitialReview: sampleReadyInitial,
      sampleReadyForFullReview: sampleReadyFull,
      checks,
      deteriorationAlert,
    },
    historicalComparison,
    recentSignals: signals.slice(-50).reverse(),
    recentTrades: trades.slice(-50).reverse(),
  };
}

/**
 * Measures exposure overlap between C6_SHADOW and C8_SHADOW WITHOUT combining their ledgers.
 */
export function computeCrossCandidateOverlap(
  c6Trades: ShadowTradeRecord[],
  c8Trades: ShadowTradeRecord[],
  c6Signals: ShadowSignalRecord[],
  c8Signals: ShadowSignalRecord[]
): CrossCandidateOverlapReport {
  let overlappingTradeWindows = 0;
  let overlappingSameSymbolDirection = 0;

  for (const t6 of c6Trades) {
    const overlapAny = c8Trades.some(
      t8 => t6.entryBarTimeSec <= t8.exitBarTimeSec && t8.entryBarTimeSec <= t6.exitBarTimeSec
    );
    if (overlapAny) overlappingTradeWindows++;

    const overlapSame = c8Trades.some(
      t8 =>
        t6.symbol === t8.symbol &&
        t6.direction === t8.direction &&
        t6.entryBarTimeSec <= t8.exitBarTimeSec &&
        t8.entryBarTimeSec <= t6.exitBarTimeSec
    );
    if (overlapSame) overlappingSameSymbolDirection++;
  }

  const c6AcceptedKeys = new Set(
    c6Signals.filter(s => s.decision === 'ACCEPTED').map(s => `${s.symbol}_${s.signalBarTimeSec}`)
  );
  let overlappingSignalBars = 0;
  for (const s8 of c8Signals) {
    if (s8.decision !== 'ACCEPTED') continue;
    // C8 confirms 1 bar after raw climax bar, so check both same bar and t-3600s
    if (
      c6AcceptedKeys.has(`${s8.symbol}_${s8.signalBarTimeSec}`) ||
      c6AcceptedKeys.has(`${s8.symbol}_${s8.signalBarTimeSec - 3600}`)
    ) {
      overlappingSignalBars++;
    }
  }

  return {
    c6ClosedTrades: c6Trades.length,
    c8ClosedTrades: c8Trades.length,
    overlappingTradeWindows,
    overlappingSameSymbolDirection,
    overlappingSignalBars,
    note: 'C6_SHADOW and C8_SHADOW remain strictly independent ledgers; overlap metrics are diagnostic only.',
  };
}
