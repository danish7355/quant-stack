/**
 * Unified Historical Replay Engine (Phase 3A / 3B)
 *
 * Guarantees:
 * 1. Strictly closed candles only: decisions at bar i see ONLY exec[0..i] and HTF/BTC bars
 *    whose closeTime <= exec[i].closeTime.
 * 2. Realistic execution simulation:
 *    - MARKET_NEXT_OPEN (default): bar i+1 open + adverse slippage + gap-through-SL invalidation.
 *    - LIMIT_RETEST (OHLCV estimate — clearly flagged): passive limit order with TTL expiry,
 *      partial fills on touch-only vs strict pierce, missed-winner tracking, adverse-selection tracking,
 *      maker entry fee + taker SL fee.
 *    - CONDITIONAL_BREAKOUT: confirmation break beyond signal candle extreme with adverse stop-order
 *      slippage, TTL expiry, and pre-fill SL invalidation.
 * 3. Conservative intrabar execution: when SL and TP/Fib both touch inside the same bar,
 *    SL is ALWAYS executed first; gap-through stops fill conservatively at bar OPEN.
 * 4. Reuses production exit logic (resolveTakeProfitTargets, fibExtensionScaler) alongside
 *    isolated Phase 3B exit management profiles.
 */

import { Candle } from '../utils/strategies/liquiditySweepReversal';
import { AppSettings } from '../types';
import { parseTimeframeToMs } from '../utils/candles';
import {
  buildFibScalingPlan,
  evaluateFibScalingTrigger,
  evaluateProgressiveRunnerStop,
  extractFibSwingAnchors,
  FibScaleTierConfig,
  FibScaleTierState,
} from '../shared/fibExtensionScaler';
import { resolveTakeProfitTargets } from '../shared/takeProfitResolver';
import { calcEma } from '../utils/regimeEngine';
import {
  CostModelConfig,
  TradeExitLeg,
  applyAdverseSlippage,
  calcRoundTripFeePctFromModel,
  computeTradeCostBreakdownR,
  resolveCostModel,
} from './costModel';
import {
  ActiveStrategyId,
  ExecutionMethod,
  ExitProfileMode,
  ExperimentOverlayConfig,
  MacroColor,
  RegimeParityMode,
  RegimeSnapshot,
  UnifiedSignalCandidate,
  computeCausalRegimeSnapshot,
  evaluateStrategyAdapter,
  sliceClosedCandles,
  toMs,
  toSec,
} from './adapters';

export interface ReplayDataset {
  symbol: string;
  timeframe: string; // '15m' or '1h'
  directionTimeframe?: string; // '1h' for 15m, '4h' for 1h
  macroTimeframe?: string; // '4h' for 15m, '1d' for 1h
  execCandles: Candle[];
  /** Direction HTF candles (1H for 15m exec, 4H for 1H exec) */
  htf1hCandles: Candle[];
  /** Macro HTF candles (4H for 15m exec, 1D for 1H exec) */
  htf4hCandles?: Candle[];
  btcExecCandles?: Candle[];
  /** BTC Direction HTF candles (1H for 15m exec, 4H for 1H exec) */
  btc1hCandles?: Candle[];
  /** BTC Macro HTF candles (4H for 15m exec, 1D for 1H exec) */
  btc4hCandles?: Candle[];
}

export interface ReplayTrade {
  id: string;
  symbol: string;
  strategy: ActiveStrategyId;
  direction: 'LONG' | 'SHORT';
  executionMethod: ExecutionMethod;
  fillFraction: number;
  signalBar: number;
  signalTimeSec: number;
  signalPrice: number;
  entryBar: number;
  entryTimeSec: number;
  rawEntryPrice: number;
  fillEntryPrice: number;
  initialStopPrice: number;
  stopDistancePct: number;
  finalStopPrice: number;
  exitBar: number;
  exitTimeSec: number;
  finalExitPrice: number;
  exitReason: string;
  coinRegimeAtEntry: string;
  macroRegimeAtEntry: string;
  macroColorAtEntry: MacroColor;
  tradeQuality: 'High' | 'Medium' | 'Low';
  qualityScore: number;
  structuralRR: number;
  barsHeld: number;
  holdMinutes: number;
  partialCount: number;
  legs: TradeExitLeg[];
  grossPnlR: number;
  slippedGrossPnlR: number;
  slippageCostR: number;
  feeCostR: number;
  fundingCostR: number;
  totalCostR: number;
  netPnlR: number;
  feeShareOf1R: number;
  mfeR: number;
  maeR: number;
  captureEfficiency: number | null;
}

export interface PerformanceMetrics {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  grossProfitR: number;
  totalCostR: number;
  feeCostR: number;
  slippageCostR: number;
  fundingCostR: number;
  netProfitR: number;
  expectancyR: number;
  profitFactor: number;
  avgWinR: number;
  avgLossR: number;
  payoffRatio: number;
  maxDrawdownR: number;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  avgHoldMinutes: number;
  avgStopDistancePct: number;
  avgCostShareOf1RPct: number;
  avgMfeR: number;
  avgMaeR: number;
  avgCaptureEfficiency: number | null;
}

export interface ExecutionDiagnostics {
  executionMethod: ExecutionMethod;
  /** True for OHLCV limit-order approximations lacking L2/tick order-book queue data */
  isEstimateWithoutOrderBook: boolean;
  signalsApproved: number;
  ordersFilledFull: number;
  ordersFilledPartial: number;
  ordersCancelledUnfilled: number;
  ordersInvalidatedBeforeFill: number;
  fillRatePct: number;
  /** Diagnostic count of unfilled cancelled orders that subsequently hit >= 1.5R before SL within 24 bars */
  missedWinnersCount: number;
  missedWinnersRatePct: number;
  /** Diagnostic % of filled trades that hit SL on the entry bar or next bar (adverse selection indicator) */
  immediateAdverseStopCount: number;
  immediateAdverseStopRatePct: number;
}

export interface ReplayRunConfig {
  strategies: ActiveStrategyId[];
  settings: Partial<AppSettings>;
  costModel?: Partial<CostModelConfig>;
  experiment?: ExperimentOverlayConfig;
  enforceRegimeMatrix?: boolean;
  warmupBars?: number;
  postLossCooldownBars?: number;
  startBarIdx?: number;
  endBarIdx?: number;
}

export interface ReplayResult {
  configLabel: string;
  timeframe: string;
  regimeParityMode: RegimeParityMode;
  costModel: CostModelConfig;
  trades: ReplayTrade[];
  overall: PerformanceMetrics;
  byStrategy: Record<string, PerformanceMetrics>;
  byDirection: Record<string, PerformanceMetrics>;
  byRegime: Record<string, PerformanceMetrics>;
  byStrategyAndRegime: Record<string, Record<string, PerformanceMetrics>>;
  byMacroColor: Record<string, PerformanceMetrics>;
  byExitReason: Record<string, PerformanceMetrics>;
  byTradeQuality: Record<string, PerformanceMetrics>;
  rejectCounts: Record<string, number>;
  gapInvalidatedCount: number;
  executionDiagnostics: ExecutionDiagnostics;
}

export function summarizeTrades(trades: ReplayTrade[]): PerformanceMetrics {
  const n = trades.length;
  if (n === 0) {
    return {
      trades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      grossProfitR: 0,
      totalCostR: 0,
      feeCostR: 0,
      slippageCostR: 0,
      fundingCostR: 0,
      netProfitR: 0,
      expectancyR: 0,
      profitFactor: 0,
      avgWinR: 0,
      avgLossR: 0,
      payoffRatio: 0,
      maxDrawdownR: 0,
      maxConsecutiveWins: 0,
      maxConsecutiveLosses: 0,
      avgHoldMinutes: 0,
      avgStopDistancePct: 0,
      avgCostShareOf1RPct: 0,
      avgMfeR: 0,
      avgMaeR: 0,
      avgCaptureEfficiency: null,
    };
  }

  let wins = 0;
  let losses = 0;
  let grossProfitR = 0;
  let totalCostR = 0;
  let feeCostR = 0;
  let slippageCostR = 0;
  let fundingCostR = 0;
  let netProfitR = 0;
  let sumWinsR = 0;
  let sumLossesAbsR = 0;
  let peak = 0;
  let equity = 0;
  let maxDd = 0;
  let curW = 0;
  let curL = 0;
  let maxW = 0;
  let maxL = 0;
  let sumHold = 0;
  let sumStopPct = 0;
  let sumMfe = 0;
  let sumMae = 0;
  let capSum = 0;
  let capCount = 0;

  const ordered = [...trades].sort((a, b) => a.exitTimeSec - b.exitTimeSec);
  for (const t of ordered) {
    grossProfitR += t.grossPnlR;
    totalCostR += t.totalCostR;
    feeCostR += t.feeCostR;
    slippageCostR += t.slippageCostR;
    fundingCostR += t.fundingCostR;
    netProfitR += t.netPnlR;
    sumHold += t.holdMinutes;
    sumStopPct += t.stopDistancePct || 0;
    sumMfe += t.mfeR;
    sumMae += t.maeR;
    if (t.captureEfficiency !== null) {
      capSum += t.captureEfficiency;
      capCount++;
    }

    if (t.netPnlR > 0) {
      wins++;
      sumWinsR += t.netPnlR;
      curW++;
      curL = 0;
      if (curW > maxW) maxW = curW;
    } else {
      losses++;
      sumLossesAbsR += Math.abs(t.netPnlR);
      curL++;
      curW = 0;
      if (curL > maxL) maxL = curL;
    }

    equity += t.netPnlR;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  }

  const avgWinR = wins > 0 ? sumWinsR / wins : 0;
  const avgLossR = losses > 0 ? -(sumLossesAbsR / losses) : 0;
  const payoffRatio = sumLossesAbsR > 0 && wins > 0 ? avgWinR / Math.abs(avgLossR) : 0;
  const profitFactor = sumLossesAbsR > 0 ? sumWinsR / sumLossesAbsR : sumWinsR > 0 ? 99 : 0;

  return {
    trades: n,
    wins,
    losses,
    winRatePct: Number(((wins / n) * 100).toFixed(2)),
    grossProfitR: Number(grossProfitR.toFixed(4)),
    totalCostR: Number(totalCostR.toFixed(4)),
    feeCostR: Number(feeCostR.toFixed(4)),
    slippageCostR: Number(slippageCostR.toFixed(4)),
    fundingCostR: Number(fundingCostR.toFixed(4)),
    netProfitR: Number(netProfitR.toFixed(4)),
    expectancyR: Number((netProfitR / n).toFixed(4)),
    profitFactor: Number(profitFactor.toFixed(3)),
    avgWinR: Number(avgWinR.toFixed(4)),
    avgLossR: Number(avgLossR.toFixed(4)),
    payoffRatio: Number(payoffRatio.toFixed(3)),
    maxDrawdownR: Number(maxDd.toFixed(4)),
    maxConsecutiveWins: maxW,
    maxConsecutiveLosses: maxL,
    avgHoldMinutes: Number((sumHold / n).toFixed(1)),
    avgStopDistancePct: Number((sumStopPct / n).toFixed(3)),
    avgCostShareOf1RPct: Number(((totalCostR / n) * 100).toFixed(2)),
    avgMfeR: Number((sumMfe / n).toFixed(3)),
    avgMaeR: Number((sumMae / n).toFixed(3)),
    avgCaptureEfficiency: capCount > 0 ? Number((capSum / capCount).toFixed(3)) : null,
  };
}

interface ActiveReplayPosition {
  id: string;
  symbol: string;
  strategy: ActiveStrategyId;
  direction: 'LONG' | 'SHORT';
  executionMethod: ExecutionMethod;
  fillFraction: number;
  entryOrderType: 'TAKER' | 'MAKER';
  signalBar: number;
  signalTimeSec: number;
  signalPrice: number;
  entryBar: number;
  entryTimeSec: number;
  rawEntryPrice: number;
  fillEntryPrice: number;
  initialStopPrice: number;
  sl: number;
  tp1: number;
  tp2: number;
  tp3: number;
  atr: number;
  remainingFraction: number;
  extremeSinceEntry: number;
  initialTpHit: boolean;
  tp1Hit: boolean;
  earlyBeMoved: boolean;
  trailingStopActive: boolean;
  fibScalingEnabled: boolean;
  fibScaleTiers: FibScaleTierState[];
  fibAutoLockStopLoss: boolean;
  fibSlLockBufferPct: number;
  coinRegimeAtEntry: string;
  macroRegimeAtEntry: string;
  macroColorAtEntry: MacroColor;
  tradeQuality: 'High' | 'Medium' | 'Low';
  qualityScore: number;
  structuralRR: number;
  barsHeld: number;
  mfeR: number;
  maeR: number;
  bestClosedProgressR: number;
  legs: TradeExitLeg[];
}

interface PendingReplayEntry {
  candidate: UnifiedSignalCandidate;
  signalBar: number;
  expiresAtBar: number;
  limitPrice?: number;
  breakoutTriggerPrice?: number;
  coinRegime: RegimeSnapshot;
  macroRegime: RegimeSnapshot;
  swingHigh?: number;
  swingLow?: number;
}

function getExperimentalFibTiers(
  strategy: ActiveStrategyId,
  mode: ExitProfileMode | undefined,
  defaultTiers?: FibScaleTierConfig[]
): { enabled: boolean; tiers?: FibScaleTierConfig[] } {
  if (!mode || mode === 'PRODUCTION_FIB' || mode === 'TIGHT_PROFIT_LOCK' || mode === 'EARLY_PROGRESSIVE_LOCK' || mode === 'EARLIER_STAGNATION') {
    return { enabled: true, tiers: defaultTiers };
  }
  const isMeanRev =
    strategy === 'RANGE_REGIME_V1' ||
    strategy === 'LIQUIDITY_SWEEP_REVERSAL' ||
    strategy === 'DELTA_CLIMAX';

  if (mode === 'PARTIAL_50_AT_1_5R') {
    return {
      enabled: true,
      tiers: [
        { id: 'p50_15', ratio: 1.5, closePct: 50, slAction: 'MOVE_TO_BE', enabled: true },
        { id: 'p50_35', ratio: 3.5, closePct: 50, slAction: 'FULL_EXIT', enabled: true },
      ],
    };
  }
  if (mode === 'PARTIAL_35_AT_1_2R') {
    return {
      enabled: true,
      tiers: [
        { id: 'p35_12', ratio: 1.2, closePct: 35, slAction: 'MOVE_TO_BE', enabled: true },
        { id: 'p35_22', ratio: 2.2, closePct: 35, slAction: 'LOCK_PREV_FIB', enabled: true },
        { id: 'p30_36', ratio: 3.6, closePct: 30, slAction: 'FULL_EXIT', enabled: true },
      ],
    };
  }
  if (mode === 'RANGE_STRUCTURAL_EXITS') {
    // Mean-reversion uses structural TP1/TP2 instead of universal 4.0R Fib ladder
    if (isMeanRev) return { enabled: false, tiers: [] };
    return { enabled: true, tiers: defaultTiers };
  }
  if (mode === 'TREND_RUNNER_EXITS') {
    // Trend/breakout takes 30% at 1.5R + BE, then lets 70% run on wider Chandelier ATR trail (no 4.0R cap)
    if (!isMeanRev) {
      return {
        enabled: true,
        tiers: [{ id: 'tr_15', ratio: 1.5, closePct: 30, slAction: 'MOVE_TO_BE', enabled: true }],
      };
    }
    return { enabled: false, tiers: [] };
  }
  if (mode === 'STRATEGY_SPECIFIC_FIB') {
    if (isMeanRev) {
      return {
        enabled: true,
        tiers: [
          { id: 'fib_1272', ratio: 1.272, closePct: 45, slAction: 'MOVE_TO_BE', enabled: true },
          { id: 'fib_1800', ratio: 1.8, closePct: 35, slAction: 'LOCK_PREV_FIB', enabled: true },
          { id: 'fib_2500', ratio: 2.5, closePct: 20, slAction: 'FULL_EXIT', enabled: true },
        ],
      };
    }
    return {
      enabled: true,
      tiers: [
        { id: 'fib_1618', ratio: 1.618, closePct: 20, slAction: 'MOVE_TO_BE', enabled: true },
        { id: 'fib_2618', ratio: 2.618, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
        { id: 'fib_3618', ratio: 3.618, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
        { id: 'fib_4500', ratio: 4.5, closePct: 20, slAction: 'FULL_EXIT', enabled: true },
      ],
    };
  }
  return { enabled: true, tiers: defaultTiers };
}

/**
 * Pure diagnostic (never influences trading decisions): checks whether an unfilled cancelled
 * limit/conditional order would have achieved >= 1.5R before SL within the next 24 bars.
 */
function checkIfMissedWinnerDiagnostic(
  exec: Candle[],
  fromBar: number,
  cand: UnifiedSignalCandidate
): boolean {
  const isLong = cand.direction === 'LONG';
  const risk = Math.abs(cand.signalPrice - cand.sl);
  if (risk <= 0) return false;
  const target15R = isLong ? cand.signalPrice + risk * 1.5 : cand.signalPrice - risk * 1.5;
  const maxBar = Math.min(exec.length - 1, fromBar + 24);
  for (let i = fromBar; i <= maxBar; i++) {
    const b = exec[i];
    if (isLong) {
      if (b.low <= cand.sl) return false;
      if (b.high >= target15R) return true;
    } else {
      if (b.high >= cand.sl) return false;
      if (b.low <= target15R) return true;
    }
  }
  return false;
}

const DEFAULT_REGIME_MATRIX: Record<string, string[]> = {
  TRENDING_UP: ['TREND_PULLBACK'],
  TRENDING_DOWN: ['TREND_PULLBACK'],
  RANGING: ['RANGE_REGIME_V1', 'LIQUIDITY_SWEEP_REVERSAL'],
  COMPRESSION: ['COIL_BREAKOUT', 'VCB', 'RANGE_REGIME_V1'],
  BREAKOUT_UP: ['COIL_BREAKOUT', 'VCB'],
  BREAKOUT_DOWN: ['COIL_BREAKOUT', 'VCB'],
  EXHAUSTION_UP: ['LIQUIDITY_SWEEP_REVERSAL', 'DELTA_CLIMAX'],
  EXHAUSTION_DOWN: ['LIQUIDITY_SWEEP_REVERSAL', 'DELTA_CLIMAX'],
  TRANSITION: ['RANGE_REGIME_V1', 'LIQUIDITY_SWEEP_REVERSAL'],
  UNCLEAR: [],
  PANIC: [],
  DEAD_VOLUME: [],
};

const COIN_REGIME_MEMO = new Map<string, WeakMap<Candle[], Map<number, RegimeSnapshot>>>();
const STRATEGY_EVAL_MEMO = new Map<
  string,
  WeakMap<Candle[], Map<number, { candidate: UnifiedSignalCandidate | null; rejectReason?: string | null }>>
>();

export function runUnifiedReplay(
  datasets: ReplayDataset[],
  config: ReplayRunConfig
): ReplayResult {
  const costModel = resolveCostModel(config.costModel);
  const roundTripFeePct = calcRoundTripFeePctFromModel(costModel);
  const enforceRegimeMatrix = config.enforceRegimeMatrix !== false;
  const warmupBars = Math.max(55, config.warmupBars ?? 60);
  const postLossCooldownBars = config.postLossCooldownBars ?? 2;
  const experiment = config.experiment;
  const regimeParityMode: RegimeParityMode = experiment?.regimeParityMode ?? 'PRODUCTION_EXACT';
  const executionMethod: ExecutionMethod = experiment?.executionMethod ?? 'MARKET_NEXT_OPEN';
  const limitRetestOffsetR = experiment?.limitRetestOffsetR ?? 0.25;
  const limitRetestTtlBars = experiment?.limitRetestTtlBars ?? 3;
  const limitTouchOnlyFillRatio = experiment?.limitTouchOnlyFillRatio ?? 0.5;
  const conditionalBreakoutTtlBars = experiment?.conditionalBreakoutTtlBars ?? 2;

  const allTrades: ReplayTrade[] = [];
  const rejectCounts: Record<string, number> = {};
  let gapInvalidatedCount = 0;

  let signalsApproved = 0;
  let ordersFilledFull = 0;
  let ordersFilledPartial = 0;
  let ordersCancelledUnfilled = 0;
  let ordersInvalidatedBeforeFill = 0;
  let missedWinnersCount = 0;
  let immediateAdverseStopCount = 0;

  const incReject = (key: string) => {
    rejectCounts[key] = (rejectCounts[key] || 0) + 1;
  };

  const primaryTf = datasets[0]?.timeframe || '15m';
  const macroRegimeCache = new Map<number, RegimeSnapshot>();
  const sAny = config.settings as any;
  const coinRegimeKey = [
    regimeParityMode,
    primaryTf,
    config.settings.adxTrendThreshold ?? '',
    sAny.adxRangeThreshold ?? '',
    config.settings.regimeBbwCompressionThreshold ?? sAny.bbwCompressionThreshold ?? '',
  ].join('|');

  let coinCacheByDataset = COIN_REGIME_MEMO.get(coinRegimeKey);
  if (!coinCacheByDataset) {
    coinCacheByDataset = new WeakMap<Candle[], Map<number, RegimeSnapshot>>();
    COIN_REGIME_MEMO.set(coinRegimeKey, coinCacheByDataset);
  }

  for (const ds of datasets) {
    const exec = ds.execCandles;
    if (!exec || exec.length <= warmupBars + 2) continue;

    const execTf = ds.timeframe || '15m';
    const dirTf = ds.directionTimeframe || (execTf === '1h' ? '4h' : '1h');
    const macroTf = ds.macroTimeframe || (execTf === '1h' ? '1d' : '4h');
    const tfMs = parseTimeframeToMs(execTf);
    const tfMin = tfMs / 60_000;
    const startIdx = Math.max(warmupBars, config.startBarIdx ?? warmupBars);
    const endIdx = Math.min(exec.length - 1, config.endBarIdx ?? exec.length - 1);

    let pending: PendingReplayEntry | null = null;
    let active: ActiveReplayPosition | null = null;
    let cooldownUntilBar = -1;

    const finalizeActive = (pos: ActiveReplayPosition, exitBar: number, exitTimeSec: number, finalReason: string) => {
      const effCostModel: CostModelConfig = {
        ...costModel,
        entryOrderType: pos.entryOrderType,
      };
      const breakdown = computeTradeCostBreakdownR({
        direction: pos.direction,
        rawEntryPrice: pos.rawEntryPrice,
        fillEntryPrice: pos.fillEntryPrice,
        initialStopPrice: pos.initialStopPrice,
        entryTimeMs: toMs(pos.entryTimeSec),
        legs: pos.legs,
        costModel: effCostModel,
      });

      // Scale R-impact honestly by fillFraction (e.g., 0.5x on touch-only partial limit fill)
      const f = pos.fillFraction;
      const lastLeg = pos.legs[pos.legs.length - 1];
      const netScaled = Number((breakdown.netPnlR * f).toFixed(6));
      const capEff = pos.mfeR >= 0.25 ? Number((breakdown.netPnlR / pos.mfeR).toFixed(3)) : null;
      const stopDistPct =
        pos.rawEntryPrice > 0
          ? Number(((Math.abs(pos.rawEntryPrice - pos.initialStopPrice) / pos.rawEntryPrice) * 100).toFixed(4))
          : 0;

      if (finalReason === 'SL' && pos.barsHeld <= 2) {
        immediateAdverseStopCount++;
      }

      allTrades.push({
        id: pos.id,
        symbol: pos.symbol,
        strategy: pos.strategy,
        direction: pos.direction,
        executionMethod: pos.executionMethod,
        fillFraction: f,
        signalBar: pos.signalBar,
        signalTimeSec: pos.signalTimeSec,
        signalPrice: pos.signalPrice,
        entryBar: pos.entryBar,
        entryTimeSec: pos.entryTimeSec,
        rawEntryPrice: pos.rawEntryPrice,
        fillEntryPrice: pos.fillEntryPrice,
        initialStopPrice: pos.initialStopPrice,
        stopDistancePct: stopDistPct,
        finalStopPrice: pos.sl,
        exitBar,
        exitTimeSec,
        finalExitPrice: lastLeg?.fillExitPrice ?? pos.fillEntryPrice,
        exitReason: finalReason,
        coinRegimeAtEntry: pos.coinRegimeAtEntry,
        macroRegimeAtEntry: pos.macroRegimeAtEntry,
        macroColorAtEntry: pos.macroColorAtEntry,
        tradeQuality: pos.tradeQuality,
        qualityScore: pos.qualityScore,
        structuralRR: pos.structuralRR,
        barsHeld: pos.barsHeld,
        holdMinutes: Number((pos.barsHeld * tfMin).toFixed(1)),
        partialCount: Math.max(0, pos.legs.length - 1),
        legs: pos.legs,
        grossPnlR: Number((breakdown.rawGrossPnlR * f).toFixed(6)),
        slippedGrossPnlR: Number((breakdown.slippedGrossPnlR * f).toFixed(6)),
        slippageCostR: Number((breakdown.slippageCostR * f).toFixed(6)),
        feeCostR: Number((breakdown.totalFeeR * f).toFixed(6)),
        fundingCostR: Number((breakdown.fundingCostR * f).toFixed(6)),
        totalCostR: Number((breakdown.totalCostR * f).toFixed(6)),
        netPnlR: netScaled,
        feeShareOf1R: breakdown.feeShareOf1R,
        mfeR: Number(pos.mfeR.toFixed(4)),
        maeR: Number(pos.maeR.toFixed(4)),
        captureEfficiency: capEff,
      });

      if (netScaled < 0) {
        cooldownUntilBar = exitBar + postLossCooldownBars;
      }
    };

    const openPositionFromPending = (
      p: PendingReplayEntry,
      barIdx: number,
      curBar: Candle,
      rawEntry: number,
      fillEntry: number,
      fillFraction: number,
      entryOrderType: 'TAKER' | 'MAKER'
    ) => {
      const cand = p.candidate;
      const resolvedTps = resolveTakeProfitTargets(
        rawEntry,
        cand.direction,
        cand.sl,
        cand.atr,
        { tp1: cand.tp1, tp2: cand.tp2, tp3: cand.tp3 },
        config.settings as any
      );
      const fibSpec = getExperimentalFibTiers(
        cand.strategy,
        experiment?.exitProfileMode,
        (config.settings as any)?.fibScaleTiers
      );
      const fibPlan = buildFibScalingPlan({
        entryPrice: rawEntry,
        direction: cand.direction,
        stopLossPrice: cand.sl,
        atr: cand.atr,
        swingHigh: p.swingHigh,
        swingLow: p.swingLow,
        settings: {
          ...(config.settings as any),
          ...(fibSpec.tiers ? { fibScaleTiers: fibSpec.tiers } : {}),
        },
      });

      active = {
        id: `${ds.symbol}_${cand.strategy}_${barIdx}`,
        symbol: ds.symbol,
        strategy: cand.strategy,
        direction: cand.direction,
        executionMethod,
        fillFraction,
        entryOrderType,
        signalBar: p.signalBar,
        signalTimeSec: cand.signalBarTimeSec,
        signalPrice: cand.signalPrice,
        entryBar: barIdx,
        entryTimeSec: toSec(curBar.time),
        rawEntryPrice: rawEntry,
        fillEntryPrice: fillEntry,
        initialStopPrice: cand.sl,
        sl: cand.sl,
        tp1: cand.tp1 > 0 ? cand.tp1 : resolvedTps.tp1,
        tp2: cand.tp2 > 0 ? cand.tp2 : resolvedTps.tp2,
        tp3: resolvedTps.tp3,
        atr: cand.atr,
        remainingFraction: 1.0,
        extremeSinceEntry: rawEntry,
        initialTpHit: false,
        tp1Hit: false,
        earlyBeMoved: false,
        trailingStopActive: false,
        fibScalingEnabled: fibSpec.enabled && fibPlan.enabled,
        fibScaleTiers: fibSpec.enabled ? fibPlan.tiers : [],
        fibAutoLockStopLoss: fibPlan.autoLockStopLoss,
        fibSlLockBufferPct: fibPlan.slLockBufferPct,
        coinRegimeAtEntry: p.coinRegime.regime,
        macroRegimeAtEntry: p.macroRegime.regime,
        macroColorAtEntry: p.macroRegime.macroColor,
        tradeQuality: cand.tradeQuality,
        qualityScore: cand.qualityScore,
        structuralRR: cand.structuralRR,
        barsHeld: 0,
        mfeR: 0,
        maeR: 0,
        bestClosedProgressR: -Infinity,
        legs: [],
      };
      if (fillFraction >= 0.99) ordersFilledFull++;
      else ordersFilledPartial++;
    };

    for (let barIdx = startIdx; barIdx <= endIdx; barIdx++) {
      const curBar = exec[barIdx];
      const curCloseMs = toMs(curBar.time) + tfMs;

      // STEP 1: Process pending entry according to executionMethod
      if (pending && !active) {
        const cand = pending.candidate;
        const isLong = cand.direction === 'LONG';
        const risk = Math.abs(cand.signalPrice - cand.sl);

        if (executionMethod === 'MARKET_NEXT_OPEN') {
          const rawOpen = curBar.open;
          const gappedSl = isLong ? rawOpen <= cand.sl : rawOpen >= cand.sl;
          const gappedTp = cand.tp1 > 0 && (isLong ? rawOpen >= cand.tp3 : rawOpen <= cand.tp3);

          if (!Number.isFinite(rawOpen) || rawOpen <= 0 || gappedSl || gappedTp) {
            gapInvalidatedCount++;
            ordersInvalidatedBeforeFill++;
            incReject('GAP_INVALIDATED');
            pending = null;
          } else {
            const fillEntry = applyAdverseSlippage(rawOpen, cand.direction, 'ENTRY', costModel.entrySlippageBps);
            openPositionFromPending(pending, barIdx, curBar, rawOpen, fillEntry, 1.0, costModel.entryOrderType);
            pending = null;
          }
        } else if (executionMethod === 'LIMIT_RETEST') {
          const limitPx = pending.limitPrice ?? cand.signalPrice;
          const ranAwayThreshold = isLong ? cand.signalPrice + risk * 1.25 : cand.signalPrice - risk * 1.25;

          // Check if bar gapped straight through SL before limit order makes sense
          const gappedThroughSl = isLong ? curBar.open <= cand.sl : curBar.open >= cand.sl;
          if (gappedThroughSl) {
            gapInvalidatedCount++;
            ordersInvalidatedBeforeFill++;
            incReject('LIMIT_GAP_THROUGH_SL');
            pending = null;
          } else {
            // Did bar touch or pierce limitPx?
            const touched = isLong ? curBar.low <= limitPx : curBar.high >= limitPx;
            const strictPierce = isLong
              ? curBar.low <= limitPx * (1 - 0.0005)
              : curBar.high >= limitPx * (1 + 0.0005);

            if (touched) {
              // Passive maker entry fills at limitPx (0 entry slippage, maker fee);
              // Step 2 immediately runs on this SAME bar so if bar crashes through SL, adverse selection is captured!
              const fillFrac = strictPierce ? 1.0 : Math.max(0.25, Math.min(1.0, limitTouchOnlyFillRatio));
              const rawEntry = isLong ? Math.min(curBar.open, limitPx) : Math.max(curBar.open, limitPx);
              openPositionFromPending(pending, barIdx, curBar, rawEntry, rawEntry, fillFrac, 'MAKER');
              pending = null;
            } else {
              // Price ran away without filling or TTL expired -> cancel order
              const ranAway = isLong ? curBar.high >= ranAwayThreshold : curBar.low <= ranAwayThreshold;
              if (ranAway || barIdx >= pending.expiresAtBar) {
                ordersCancelledUnfilled++;
                incReject(ranAway ? 'LIMIT_PRICE_RAN_AWAY' : 'LIMIT_EXPIRED_UNFILLED');
                if (checkIfMissedWinnerDiagnostic(exec, pending.signalBar + 1, cand)) {
                  missedWinnersCount++;
                }
                pending = null;
              }
            }
          }
        } else if (executionMethod === 'CONDITIONAL_BREAKOUT') {
          const trigPx = pending.breakoutTriggerPrice ?? cand.signalPrice;
          const hitSlFirst = isLong ? curBar.low <= cand.sl : curBar.high >= cand.sl;
          const brokeOut = isLong ? curBar.high >= trigPx : curBar.low <= trigPx;

          if (hitSlFirst && !brokeOut) {
            ordersInvalidatedBeforeFill++;
            incReject('COND_INVALIDATED_SL');
            pending = null;
          } else if (brokeOut) {
            // Stop-entry executes conservatively at max(open, trigPx) for LONG + adverse slippage + taker fee
            const rawTrig = isLong ? Math.max(curBar.open, trigPx) : Math.min(curBar.open, trigPx);
            const gappedTp = cand.tp3 > 0 && (isLong ? rawTrig >= cand.tp3 : rawTrig <= cand.tp3);
            if (gappedTp) {
              ordersInvalidatedBeforeFill++;
              incReject('COND_GAPPED_TP');
              pending = null;
            } else {
              const fillEntry = applyAdverseSlippage(rawTrig, cand.direction, 'ENTRY', costModel.entrySlippageBps);
              openPositionFromPending(pending, barIdx, curBar, rawTrig, fillEntry, 1.0, 'TAKER');
              pending = null;
            }
          } else if (barIdx >= pending.expiresAtBar) {
            ordersCancelledUnfilled++;
            incReject('COND_EXPIRED_NO_BREAK');
            if (checkIfMissedWinnerDiagnostic(exec, pending.signalBar + 1, cand)) {
              missedWinnersCount++;
            }
            pending = null;
          }
        }
      }

      // STEP 2: Manage Active Position using conservative intrabar ordering
      if (active) {
        active.barsHeld++;
        const isLong = active.direction === 'LONG';
        const initialRisk = Math.abs(active.rawEntryPrice - active.initialStopPrice) || 1;
        const exitMode = experiment?.exitProfileMode ?? 'PRODUCTION_FIB';

        const barFavR = Math.max(
          0,
          isLong
            ? (curBar.high - active.rawEntryPrice) / initialRisk
            : (active.rawEntryPrice - curBar.low) / initialRisk
        );
        const barAdvR = Math.max(
          0,
          isLong
            ? (active.rawEntryPrice - curBar.low) / initialRisk
            : (curBar.high - active.rawEntryPrice) / initialRisk
        );
        active.mfeR = Math.max(active.mfeR, barFavR);
        active.maeR = Math.max(active.maeR, barAdvR);

        // 2a. CONSERVATIVE STOP LOSS CHECK FIRST
        const slHit = isLong ? curBar.low <= active.sl : curBar.high >= active.sl;
        if (slHit) {
          const rawStopFill = isLong ? Math.min(curBar.open, active.sl) : Math.max(curBar.open, active.sl);
          const fillStop = applyAdverseSlippage(rawStopFill, active.direction, 'EXIT', costModel.exitSlippageBps);
          const reason = active.trailingStopActive || active.initialTpHit ? 'TRAIL_BE' : 'SL';
          active.legs.push({
            fraction: active.remainingFraction,
            rawExitPrice: rawStopFill,
            fillExitPrice: fillStop,
            exitTimeMs: curCloseMs,
            exitBar: barIdx,
            exitReason: reason,
          });
          finalizeActive(active, barIdx, toSec(curBar.time), reason);
          active = null;
          continue;
        }

        if (isLong && curBar.high > active.extremeSinceEntry) active.extremeSinceEntry = curBar.high;
        if (!isLong && curBar.low < active.extremeSinceEntry) active.extremeSinceEntry = curBar.low;

        const favorableBarPrice = isLong ? curBar.high : curBar.low;

        // 2b. Structural Range / Mean-Reversion Exits (when Fib disabled for mean-reversion)
        if (!active.fibScalingEnabled && active.remainingFraction > 0) {
          const hitTp1 = !active.tp1Hit && active.tp1 > 0 && (isLong ? favorableBarPrice >= active.tp1 : favorableBarPrice <= active.tp1);
          if (hitTp1) {
            const closeFrac = Math.min(active.remainingFraction, 0.5);
            const fillTp1 = applyAdverseSlippage(active.tp1, active.direction, 'EXIT', costModel.exitSlippageBps);
            active.legs.push({
              fraction: closeFrac,
              rawExitPrice: active.tp1,
              fillExitPrice: fillTp1,
              exitTimeMs: curCloseMs,
              exitBar: barIdx,
              exitReason: 'STRUCTURAL_TP1',
            });
            active.remainingFraction = Number(Math.max(0, active.remainingFraction - closeFrac).toFixed(6));
            active.tp1Hit = true;
            active.initialTpHit = true;
            const beBuf = active.rawEntryPrice * (Math.max(roundTripFeePct, 0.16) / 100);
            const beSl = isLong ? active.rawEntryPrice + beBuf : active.rawEntryPrice - beBuf;
            if (isLong ? beSl > active.sl : beSl < active.sl) {
              active.sl = beSl;
              active.trailingStopActive = true;
            }
          }
          const hitTp2 = active.remainingFraction > 0.01 && active.tp2 > 0 && (isLong ? favorableBarPrice >= active.tp2 : favorableBarPrice <= active.tp2);
          if (hitTp2) {
            const fillTp2 = applyAdverseSlippage(active.tp2, active.direction, 'EXIT', costModel.exitSlippageBps);
            active.legs.push({
              fraction: active.remainingFraction,
              rawExitPrice: active.tp2,
              fillExitPrice: fillTp2,
              exitTimeMs: curCloseMs,
              exitBar: barIdx,
              exitReason: 'STRUCTURAL_TP2',
            });
            finalizeActive(active, barIdx, toSec(curBar.time), 'STRUCTURAL_TP2');
            active = null;
            continue;
          }
        }

        // 2b-fib. Fibonacci Extension Scaling (reusing production evaluateFibScalingTrigger)
        if (active.fibScalingEnabled && active.fibScaleTiers.length > 0 && active.remainingFraction > 0) {
          const fibEval = evaluateFibScalingTrigger(
            {
              direction: active.direction,
              entry_price: active.rawEntryPrice,
              sl: active.sl,
              quantity: active.remainingFraction,
              original_quantity: 1.0,
              fibScalingEnabled: true,
              fibAutoLockStopLoss: active.fibAutoLockStopLoss,
              fibSlLockBufferPct: active.fibSlLockBufferPct,
              fibScaleTiers: active.fibScaleTiers,
            },
            favorableBarPrice,
            roundTripFeePct
          );

          if (fibEval) {
            active.fibScaleTiers = fibEval.updatedTiers;
            active.initialTpHit = true;

            const highestTier = fibEval.triggeredTiers[fibEval.triggeredTiers.length - 1];
            const rawTierExit = highestTier?.targetPrice || favorableBarPrice;
            const fillTierExit = applyAdverseSlippage(rawTierExit, active.direction, 'EXIT', costModel.exitSlippageBps);
            const legFrac = fibEval.shouldFullClose
              ? active.remainingFraction
              : Math.min(active.remainingFraction, fibEval.closeQty);

            if (legFrac > 0) {
              active.legs.push({
                fraction: legFrac,
                rawExitPrice: rawTierExit,
                fillExitPrice: fillTierExit,
                exitTimeMs: curCloseMs,
                exitBar: barIdx,
                exitReason: fibEval.exitReason,
              });
              active.remainingFraction = Number(Math.max(0, active.remainingFraction - legFrac).toFixed(6));
            }

            if (fibEval.proposedNewSl !== null) {
              const improves = isLong ? fibEval.proposedNewSl > active.sl : fibEval.proposedNewSl < active.sl;
              if (improves) {
                active.sl = fibEval.proposedNewSl;
                active.trailingStopActive = true;
              }
            }

            if (fibEval.shouldFullClose || active.remainingFraction <= 0.01) {
              finalizeActive(active, barIdx, toSec(curBar.time), fibEval.exitReason);
              active = null;
              continue;
            }
          }
        }

        // 2c. Early Breakeven Protection (reusing PositionMonitor.ts:736)
        const earlyBeR =
          exitMode === 'EARLY_PROGRESSIVE_LOCK'
            ? 1.0
            : Number((config.settings as any)?.earlyBreakevenAtR ?? 1.2);
        if (earlyBeR > 0 && !active.initialTpHit && !active.earlyBeMoved) {
          const favMove = isLong ? curBar.high - active.rawEntryPrice : active.rawEntryPrice - curBar.low;
          if (favMove >= initialRisk * earlyBeR) {
            const beBuf = active.rawEntryPrice * (Math.max(roundTripFeePct, 0.16) / 100);
            const candBe = isLong ? active.rawEntryPrice + beBuf : active.rawEntryPrice - beBuf;
            const improves = isLong ? candBe > active.sl : candBe < active.sl;
            if (improves) {
              active.sl = candBe;
              active.earlyBeMoved = true;
              active.trailingStopActive = true;
            }
          }
        }

        // 2d. Progressive Runner Profit-Lock / Chandelier Trail
        if (exitMode === 'TIGHT_PROFIT_LOCK' || exitMode === 'EARLY_PROGRESSIVE_LOCK') {
          const peakMove = isLong
            ? active.extremeSinceEntry - active.rawEntryPrice
            : active.rawEntryPrice - active.extremeSinceEntry;
          const peakR = peakMove / initialRisk;
          const minR = exitMode === 'EARLY_PROGRESSIVE_LOCK' ? 1.0 : 1.25;
          if (peakR >= minR) {
            const lockFrac =
              exitMode === 'EARLY_PROGRESSIVE_LOCK'
                ? peakR >= 3.5
                  ? 0.70
                  : peakR >= 2.5
                    ? 0.64
                    : peakR >= 1.75
                      ? 0.54
                      : peakR >= 1.25
                        ? 0.40
                        : 0.25
                : peakR >= 3.0
                  ? 0.68
                  : peakR >= 2.0
                    ? 0.55
                    : peakR >= 1.5
                      ? 0.45
                      : 0.35;
            const lockSl = isLong
              ? active.rawEntryPrice + peakMove * lockFrac
              : active.rawEntryPrice - peakMove * lockFrac;
            const safeLockSl = isLong
              ? Math.min(lockSl, curBar.close - active.atr * 0.25)
              : Math.max(lockSl, curBar.close + active.atr * 0.25);
            if (isLong ? safeLockSl > active.sl : safeLockSl < active.sl) {
              active.sl = safeLockSl;
              active.trailingStopActive = true;
            }
          }
        } else if (exitMode === 'TREND_RUNNER_EXITS' && active.initialTpHit) {
          // Wider 2.2x ATR Chandelier runner trail to preserve large trend tail winners
          const trailSl = isLong
            ? active.extremeSinceEntry - active.atr * 2.2
            : active.extremeSinceEntry + active.atr * 2.2;
          if (isLong ? trailSl > active.sl : trailSl < active.sl) {
            active.sl = trailSl;
            active.trailingStopActive = true;
          }
        } else {
          const progStop = evaluateProgressiveRunnerStop({
            direction: active.direction,
            entryPrice: active.rawEntryPrice,
            currentSl: active.sl,
            initialSl: active.initialStopPrice,
            extremePrice: active.extremeSinceEntry,
            exitPrice: curBar.close,
            entryAtr: active.atr,
            initialTpHit: active.initialTpHit,
            roundTripFeePct,
            useAtrTrailing: true,
          });
          if (progStop) {
            const improves = isLong ? progStop.proposedNewSl > active.sl : progStop.proposedNewSl < active.sl;
            if (improves) {
              active.sl = progStop.proposedNewSl;
              active.trailingStopActive = true;
            }
          }
        }

        // 2e. Time-Stop / Stagnation Exit (closed-bar progress check)
        const closedProgressR = isLong
          ? (curBar.close - active.rawEntryPrice) / initialRisk
          : (active.rawEntryPrice - curBar.close) / initialRisk;
        active.bestClosedProgressR = Math.max(active.bestClosedProgressR, closedProgressR);

        const prodTimeStopMinutes = Number((config.settings as any)?.timeStopMinutes ?? 240);
        // On 1H execution, scale default time stop proportionally (16 bars = 16h) so 1H positions aren't prematurely killed at 4 bars
        const defaultTimeStopBars = execTf === '1h' ? 16 : Math.max(4, Math.round(prodTimeStopMinutes / tfMin));
        const modeStagBars =
          exitMode === 'EARLIER_STAGNATION' ? (execTf === '1h' ? 6 : 10) : defaultTimeStopBars;
        const activeStagBars = experiment?.stagnationExitBars ?? modeStagBars;
        const activeStagMinR =
          experiment?.stagnationMinProgressR ?? (exitMode === 'EARLIER_STAGNATION' ? 0.5 : 0.35);

        if (
          activeStagBars > 0 &&
          active.barsHeld >= activeStagBars &&
          active.bestClosedProgressR < activeStagMinR &&
          !active.initialTpHit
        ) {
          const rawTimeExit = curBar.close;
          const fillTimeExit = applyAdverseSlippage(rawTimeExit, active.direction, 'EXIT', costModel.exitSlippageBps);
          active.legs.push({
            fraction: active.remainingFraction,
            rawExitPrice: rawTimeExit,
            fillExitPrice: fillTimeExit,
            exitTimeMs: curCloseMs,
            exitBar: barIdx,
            exitReason: 'TIME_STOP',
          });
          finalizeActive(active, barIdx, toSec(curBar.time), 'TIME_STOP');
          active = null;
          continue;
        }
      }

      // STEP 3: Evaluate New Signals ONLY on strictly closed slice [..barIdx] when flat & next bar exists
      if (!active && !pending && barIdx >= cooldownUntilBar && barIdx + 1 <= endIdx) {
        const execSlice = exec.slice(Math.max(0, barIdx - 299), barIdx + 1);
        const htfDirSlice = sliceClosedCandles(ds.htf1hCandles, curCloseMs, dirTf, 260);
        const htfMacroSlice = ds.htf4hCandles ? sliceClosedCandles(ds.htf4hCandles, curCloseMs, macroTf, 200) : [];
        const btcExecSlice = ds.btcExecCandles ? sliceClosedCandles(ds.btcExecCandles, curCloseMs, execTf, 260) : [];
        const btcDirSlice = ds.btc1hCandles ? sliceClosedCandles(ds.btc1hCandles, curCloseMs, dirTf, 260) : [];
        const btcMacroSlice = ds.btc4hCandles ? sliceClosedCandles(ds.btc4hCandles, curCloseMs, macroTf, 200) : [];

        // Causal local coin regime & BTC macro regime
        let dsCoinMap = coinCacheByDataset.get(exec);
        if (!dsCoinMap) {
          dsCoinMap = new Map<number, RegimeSnapshot>();
          coinCacheByDataset.set(exec, dsCoinMap);
        }
        let coinRegime = dsCoinMap.get(barIdx);
        if (!coinRegime) {
          coinRegime = computeCausalRegimeSnapshot(execSlice.slice(-120), config.settings, regimeParityMode);
          dsCoinMap.set(barIdx, coinRegime);
        }

        let macroRegime: RegimeSnapshot;
        if (btcDirSlice.length >= 35) {
          const macroKey = btcDirSlice[btcDirSlice.length - 1].time;
          const cachedMacro = macroRegimeCache.get(macroKey);
          if (cachedMacro) {
            macroRegime = cachedMacro;
          } else {
            macroRegime = computeCausalRegimeSnapshot(btcDirSlice.slice(-120), config.settings, regimeParityMode);
            macroRegimeCache.set(macroKey, macroRegime);
          }
        } else {
          macroRegime = computeCausalRegimeSnapshot(htfDirSlice.slice(-120), config.settings, regimeParityMode);
        }

        if (macroRegime.macroColor === 'RED') {
          incReject('MACRO_RED_STANDBY');
          continue;
        }

        const matrix: Record<string, string[]> =
          ((config.settings as any)?.regimeStrategyMatrix as Record<string, string[]>) || DEFAULT_REGIME_MATRIX;

        let bestCandidate: UnifiedSignalCandidate | null = null;

        for (const strat of config.strategies) {
          if (enforceRegimeMatrix) {
            const allowedInCoinRegime = matrix[coinRegime.regime] || [];
            const allowedInMacroRegime = matrix[macroRegime.regime] || [];
            const isPermitted =
              allowedInCoinRegime.includes(strat) || allowedInMacroRegime.includes(strat);
            if (!isPermitted) {
              incReject(`REGIME_MATRIX_BLOCK_${strat}`);
              continue;
            }
          }

          if (macroRegime.macroColor === 'AMBER') {
            if (experiment?.amberBlockedStrategies?.includes(strat)) {
              incReject(`EXP_AMBER_BLOCK_${strat}`);
              continue;
            }
            if (
              experiment?.amberMeanReversionOnly &&
              !['RANGE_REGIME_V1', 'LIQUIDITY_SWEEP_REVERSAL'].includes(strat)
            ) {
              incReject(`EXP_AMBER_MR_ONLY_${strat}`);
              continue;
            }
          }

          const stratMemoKey = [
            strat,
            execTf,
            dirTf,
            strat === 'RANGE_REGIME_V1' ? roundTripFeePct.toFixed(4) : '',
            strat === 'LIQUIDITY_SWEEP_REVERSAL'
              ? `${experiment?.lsrMinRewardRisk ?? ''}_${experiment?.lsrEdgeZonePct ?? ''}_${experiment?.lsrMode ?? ''}`
              : '',
            strat === 'COIL_BREAKOUT' ? `${experiment?.coilStrictConfirmation ? 1 : 0}` : '',
            strat === 'VCB' ? `${experiment?.vcbResearchRelaxed ? 1 : 0}` : '',
            strat === 'DELTA_CLIMAX' ? `${experiment?.deltaClimaxStrictConfirmation ? 1 : 0}` : '',
            experiment?.requireStructuralPullback ? 'PB1' : 'PB0',
            experiment?.maxStopDistancePctOverride ?? '',
            experiment?.tradeQualityScorerMode ?? 'PRODUCTION',
            coinRegimeKey,
          ].join('|');

          let dsStratWeak = STRATEGY_EVAL_MEMO.get(stratMemoKey);
          if (!dsStratWeak) {
            dsStratWeak = new WeakMap();
            STRATEGY_EVAL_MEMO.set(stratMemoKey, dsStratWeak);
          }
          let barEvalMap = dsStratWeak.get(exec);
          if (!barEvalMap) {
            barEvalMap = new Map();
            dsStratWeak.set(exec, barEvalMap);
          }

          let evalOut = barEvalMap.get(barIdx);
          if (!evalOut) {
            evalOut = evaluateStrategyAdapter({
              strategy: strat,
              symbol: ds.symbol,
              execCandles: execSlice,
              htf1hCandles: htfDirSlice,
              btcExecCandles: btcExecSlice,
              btc1hCandles: btcDirSlice,
              coinRegime,
              macroRegime,
              settings: config.settings,
              feeFloorPct: roundTripFeePct,
              experiment,
              execTimeframe: execTf,
              directionTimeframe: dirTf,
            });
            barEvalMap.set(barIdx, evalOut);
          }
          const { candidate, rejectReason } = evalOut;

          if (!candidate) {
            if (rejectReason) incReject(`${strat}:${rejectReason}`);
            continue;
          }

          const isMeanRev =
            strat === 'RANGE_REGIME_V1' ||
            strat === 'LIQUIDITY_SWEEP_REVERSAL' ||
            strat === 'DELTA_CLIMAX';

          // HTF Direction alignment filter (1H on 15m / 4H on 1H)
          if (experiment?.htfDirectionalAlignment && experiment.htfDirectionalAlignment !== 'OFF') {
            if (!isMeanRev && htfDirSlice.length >= 50) {
              const hCloses = htfDirSlice.map(c => c.close);
              const e20 = calcEma(hCloses, 20);
              const e50 = calcEma(hCloses, 50);
              const coinUp = e20[e20.length - 1] > e50[e50.length - 1];
              const coinDown = e20[e20.length - 1] < e50[e50.length - 1];
              const coinAligned =
                (candidate.direction === 'LONG' && coinUp) || (candidate.direction === 'SHORT' && coinDown);
              if (!coinAligned) {
                incReject(`EXP_HTF_COIN_ALIGN_${strat}`);
                continue;
              }
              if (experiment.htfDirectionalAlignment === 'COIN_AND_BTC_HTF' && btcDirSlice.length >= 50) {
                const bCloses = btcDirSlice.map(c => c.close);
                const be20 = calcEma(bCloses, 20);
                const be50 = calcEma(bCloses, 50);
                const btcUp = be20[be20.length - 1] >= be50[be50.length - 1];
                const btcDown = be20[be20.length - 1] <= be50[be50.length - 1];
                const btcAligned =
                  (candidate.direction === 'LONG' && btcUp) || (candidate.direction === 'SHORT' && btcDown);
                if (!btcAligned) {
                  incReject(`EXP_HTF_BTC_ALIGN_${strat}`);
                  continue;
                }
              }
            }
          }

          // Config C: Strict BOTH Direction TF AND Macro TF alignment (e.g., 1H + 4H on 15m, or 4H + 1D on 1H)
          if (experiment?.htfMacroAlignment === 'DIRECTION_AND_MACRO') {
            // Check coin direction TF (EMA20 vs EMA50)
            if (htfDirSlice.length >= 50) {
              const dCloses = htfDirSlice.map(c => c.close);
              const dE20 = calcEma(dCloses, 20);
              const dE50 = calcEma(dCloses, 50);
              const dAligned =
                candidate.direction === 'LONG'
                  ? dE20[dE20.length - 1] >= dE50[dE50.length - 1]
                  : dE20[dE20.length - 1] <= dE50[dE50.length - 1];
              if (!isMeanRev && !dAligned) {
                incReject(`EXP_STRICT_DIR_TF_${strat}`);
                continue;
              }
            }
            // Check coin macro TF (4H / 1D EMA20 vs EMA50) + BTC macro TF
            if (htfMacroSlice.length >= 50) {
              const mCloses = htfMacroSlice.map(c => c.close);
              const mE20 = calcEma(mCloses, 20);
              const mE50 = calcEma(mCloses, 50);
              const mAligned =
                candidate.direction === 'LONG'
                  ? mE20[mE20.length - 1] >= mE50[mE50.length - 1]
                  : mE20[mE20.length - 1] <= mE50[mE50.length - 1];
              if (!mAligned) {
                incReject(`EXP_STRICT_MACRO_TF_${strat}`);
                continue;
              }
            }
            if (btcMacroSlice.length >= 50) {
              const bmCloses = btcMacroSlice.map(c => c.close);
              const bmE20 = calcEma(bmCloses, 20);
              const bmE50 = calcEma(bmCloses, 50);
              const bmAligned =
                candidate.direction === 'LONG'
                  ? bmE20[bmE20.length - 1] >= bmE50[bmE50.length - 1]
                  : bmE20[bmE20.length - 1] <= bmE50[bmE50.length - 1];
              if (!bmAligned) {
                incReject(`EXP_STRICT_BTC_MACRO_${strat}`);
                continue;
              }
            }
          }

          if (experiment?.maxFeeTo1RRatio !== undefined && experiment.maxFeeTo1RRatio !== null) {
            const stopDistPct = (Math.abs(candidate.signalPrice - candidate.sl) / candidate.signalPrice) * 100;
            const feeTo1R = stopDistPct > 0 ? roundTripFeePct / stopDistPct : 99;
            if (feeTo1R > experiment.maxFeeTo1RRatio) {
              incReject(`EXP_FEE_TO_1R_${strat}`);
              continue;
            }
          }

          const shouldBlockLow =
            experiment?.blockLowQuality ?? Boolean((config.settings as any)?.blockLowQualityTrades);
          if (shouldBlockLow && candidate.tradeQuality === 'Low') {
            incReject(`LOW_QUALITY_${strat}`);
            continue;
          }

          if (!bestCandidate || candidate.score > bestCandidate.score) {
            bestCandidate = candidate;
          }
        }

        if (bestCandidate) {
          signalsApproved++;
          const swingAnchors = extractFibSwingAnchors(execSlice, Number((config.settings as any)?.fibLookback ?? 50));
          const candRisk = Math.abs(bestCandidate.signalPrice - bestCandidate.sl);
          const isLong = bestCandidate.direction === 'LONG';
          const limitPrice =
            executionMethod === 'LIMIT_RETEST'
              ? isLong
                ? bestCandidate.signalPrice - candRisk * limitRetestOffsetR
                : bestCandidate.signalPrice + candRisk * limitRetestOffsetR
              : undefined;
          const breakoutTriggerPrice =
            executionMethod === 'CONDITIONAL_BREAKOUT'
              ? isLong
                ? (bestCandidate.signalBarHigh ?? bestCandidate.signalPrice) * 1.0003
                : (bestCandidate.signalBarLow ?? bestCandidate.signalPrice) * 0.9997
              : undefined;
          const expiresAtBar =
            executionMethod === 'LIMIT_RETEST'
              ? barIdx + limitRetestTtlBars
              : executionMethod === 'CONDITIONAL_BREAKOUT'
                ? barIdx + conditionalBreakoutTtlBars
                : barIdx + 1;

          pending = {
            candidate: bestCandidate,
            signalBar: barIdx,
            expiresAtBar,
            limitPrice,
            breakoutTriggerPrice,
            coinRegime,
            macroRegime,
            swingHigh: swingAnchors?.swingHigh,
            swingLow: swingAnchors?.swingLow,
          };
        }
      }
    }

    if (active) {
      const lastBar = exec[endIdx];
      const lastCloseMs = toMs(lastBar.time) + tfMs;
      const fillExit = applyAdverseSlippage(lastBar.close, active.direction, 'EXIT', costModel.exitSlippageBps);
      active.legs.push({
        fraction: active.remainingFraction,
        rawExitPrice: lastBar.close,
        fillExitPrice: fillExit,
        exitTimeMs: lastCloseMs,
        exitBar: endIdx,
        exitReason: 'END_OF_DATA',
      });
      finalizeActive(active, endIdx, toSec(lastBar.time), 'END_OF_DATA');
    }
  }

  const groupBy = (keyFn: (t: ReplayTrade) => string): Record<string, PerformanceMetrics> => {
    const map = new Map<string, ReplayTrade[]>();
    for (const t of allTrades) {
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
  };

  const byStrategyAndRegime: Record<string, Record<string, PerformanceMetrics>> = {};
  for (const t of allTrades) {
    if (!byStrategyAndRegime[t.strategy]) byStrategyAndRegime[t.strategy] = {};
  }
  for (const strat of Object.keys(byStrategyAndRegime)) {
    const stratTrades = allTrades.filter(t => t.strategy === strat);
    const regSet = new Set(stratTrades.map(t => t.coinRegimeAtEntry));
    for (const reg of regSet) {
      byStrategyAndRegime[strat][reg] = summarizeTrades(stratTrades.filter(t => t.coinRegimeAtEntry === reg));
    }
  }

  const totalFilled = ordersFilledFull + ordersFilledPartial;
  const executionDiagnostics: ExecutionDiagnostics = {
    executionMethod,
    isEstimateWithoutOrderBook: executionMethod === 'LIMIT_RETEST',
    signalsApproved,
    ordersFilledFull,
    ordersFilledPartial,
    ordersCancelledUnfilled,
    ordersInvalidatedBeforeFill,
    fillRatePct: signalsApproved > 0 ? Number(((totalFilled / signalsApproved) * 100).toFixed(1)) : 0,
    missedWinnersCount,
    missedWinnersRatePct:
      ordersCancelledUnfilled > 0 ? Number(((missedWinnersCount / ordersCancelledUnfilled) * 100).toFixed(1)) : 0,
    immediateAdverseStopCount,
    immediateAdverseStopRatePct:
      totalFilled > 0 ? Number(((immediateAdverseStopCount / totalFilled) * 100).toFixed(1)) : 0,
  };

  return {
    configLabel: experiment?.name || 'BASELINE',
    timeframe: primaryTf,
    regimeParityMode,
    costModel,
    trades: allTrades,
    overall: summarizeTrades(allTrades),
    byStrategy: groupBy(t => t.strategy),
    byDirection: groupBy(t => t.direction),
    byRegime: groupBy(t => t.coinRegimeAtEntry),
    byStrategyAndRegime,
    byMacroColor: groupBy(t => t.macroColorAtEntry),
    byExitReason: groupBy(t => t.exitReason),
    byTradeQuality: groupBy(t => t.tradeQuality),
    rejectCounts,
    gapInvalidatedCount,
    executionDiagnostics,
  };
}
