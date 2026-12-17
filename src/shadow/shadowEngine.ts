/**
 * Phase 3C: Isolated Shadow Paper-Only Execution Engine
 *
 * ISOLATION GUARANTEE:
 * - Zero imports of OMS, ExecutionAdapter, AutoTrader, PositionMonitor, RiskManager, CoinDcxSimulator, or Firebase.
 * - Pure deterministic state machine operating on closed 1H/4H/1D candles + optional read-only telemetry.
 * - Reproduces Phase 3B C6_1h_DELTA_COND_FREE, C8_1h_DELTA_STRICT_FREE_STRATFIB, and C1_1h_PROD_BASELINE
 *   bit-for-bit without modifying any production strategy or regime module.
 * - Every portfolio instance owns strictly private state (pendingOrders, openPositions, cooldowns, signals, trades).
 */

import type { Candle } from '../utils/strategies/liquiditySweepReversal';
import {
  buildFibScalingPlan,
  evaluateFibScalingTrigger,
  evaluateProgressiveRunnerStop,
  extractFibSwingAnchors,
  type FibScaleTierConfig,
  type FibScaleTierState,
} from '../shared/fibExtensionScaler';
import { resolveTakeProfitTargets } from '../shared/takeProfitResolver';
import {
  type ActiveStrategyId,
  type ExecutionMethod,
  type ExitProfileMode,
  type MacroColor,
  type RegimeSnapshot,
  type UnifiedSignalCandidate,
  computeCausalRegimeSnapshot,
  evaluateStrategyAdapter,
  sliceClosedCandles,
  toMs,
  toSec,
} from '../backtest/adapters';
import {
  COST_SCENARIOS,
  type CostModelConfig,
  type TradeExitLeg,
  applyAdverseSlippage,
  calcRoundTripFeePctFromModel,
  computeTradeCostBreakdownR,
  withSlippageBps,
} from '../backtest/costModel';
import {
  FROZEN_PHASE3B_STRATEGY_SETTINGS,
  type ShadowPortfolioConfig,
  type ShadowPortfolioId,
} from './shadowConfigs';
import {
  type MultiTimeframeContextSnapshot,
  type OrderBookDepthSnapshot,
  buildTimeframeContext,
} from './marketDataTelemetry';

export interface ShadowSignalRecord {
  id: string;
  configId: ShadowPortfolioId;
  signalTimestampIso: string;
  signalBarTimeSec: number;
  symbol: string;
  strategy: ActiveStrategyId | 'PORTFOLIO_GATE';
  decision: 'ACCEPTED' | 'REJECTED';
  rejectReason: string | null;
  direction: 'LONG' | 'SHORT' | null;
  score: number | null;
  tradeQuality: 'High' | 'Medium' | 'Low' | null;
  qualityScore: number | null;
  coinRegime: string;
  macroRegime: string;
  macroColor: MacroColor;
  mtfContext: MultiTimeframeContextSnapshot;
  signalPrice: number;
  signalBarHigh: number;
  signalBarLow: number;
  hypotheticalNextBarEntryPrice: number | null;
  conditionalBreakoutTriggerPrice: number | null;
  sl: number | null;
  tp1: number | null;
  tp2: number | null;
  tp3: number | null;
  stopDistancePct: number | null;
  structuralRR: number | null;
  orderBookAtSignal: OrderBookDepthSnapshot | null;
  estimatedEntryCostUsdAtResearchNotional: number | null;
  /** Always SIMULATED_SHADOW_ONLY — never real exchange execution */
  executionProvenance: 'SIMULATED_SHADOW_ONLY';
}

export interface ShadowPendingEntry {
  signalId: string;
  configId: ShadowPortfolioId;
  candidate: UnifiedSignalCandidate;
  signalTimestampIso: string;
  signalBarTimeSec: number;
  expiresAtBarTimeSec: number;
  breakoutTriggerPrice?: number;
  coinRegime: RegimeSnapshot;
  macroRegime: RegimeSnapshot;
  mtfContext: MultiTimeframeContextSnapshot;
  swingHigh?: number;
  swingLow?: number;
  orderBookAtSignal: OrderBookDepthSnapshot | null;
  hypotheticalNextBarEntryPrice: number | null;
}

export interface ShadowOpenPosition {
  id: string;
  signalId: string;
  configId: ShadowPortfolioId;
  symbol: string;
  strategy: ActiveStrategyId;
  direction: 'LONG' | 'SHORT';
  executionMethod: ExecutionMethod;
  signalTimestampIso: string;
  signalBarTimeSec: number;
  signalPrice: number;
  entryTimestampIso: string;
  entryBarTimeSec: number;
  hypotheticalNextBarEntryPrice: number | null;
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
  mtfContextAtSignal: MultiTimeframeContextSnapshot;
  tradeQuality: 'High' | 'Medium' | 'Low';
  qualityScore: number;
  structuralRR: number;
  barsHeld: number;
  mfeR: number;
  maeR: number;
  bestClosedProgressR: number;
  liveLastPrice: number | null;
  liveUnrealizedR: number | null;
  liveUpdatedAtIso: string | null;
  legs: TradeExitLeg[];
  orderBookAtSignal: OrderBookDepthSnapshot | null;
  orderBookAtEntry: OrderBookDepthSnapshot | null;
}

export interface ShadowCostProvenanceBreakdown {
  researchNotionalUsd: number;
  verifiedExchangeFeeSchedule: string;
  verifiedFeeProvenance: 'VERIFIED_COINSWITCH_DMA_LEDGER_RATE';
  assumedSlippageBpsPerSide: number;
  assumedSlippageProvenance: 'ASSUMED_SLIPPAGE_MODEL_NOT_MEASURED';
  estimatedFundingProvenance: 'ESTIMATED_8H_FUNDING_MODEL';
  observedOrderBookImpactBpsAtEntry: number | null;
  observedOrderBookImpactBpsAtExit: number | null;
  observedSpreadBpsAtSignal: number | null;
  observedSpreadBpsAtEntry: number | null;
  observedSpreadBpsAtExit: number | null;
  feeCostR: number;
  feeCostUsdAtResearchNotional: number;
  slippageCostR: number;
  slippageCostUsdAtResearchNotional: number;
  fundingCostR: number;
  fundingCostUsdAtResearchNotional: number;
  fundingSettlements: number;
  totalEstimatedCostR: number;
  totalEstimatedCostUsdAtResearchNotional: number;
  fillVerification: 'SIMULATED_SHADOW_ONLY';
  actualExchangeFillPrice: null;
  actualExchangeOrderId: null;
}

export interface ShadowTradeRecord {
  id: string;
  signalId: string;
  configId: ShadowPortfolioId;
  symbol: string;
  strategy: ActiveStrategyId;
  direction: 'LONG' | 'SHORT';
  executionMethod: ExecutionMethod;
  signalTimestampIso: string;
  signalBarTimeSec: number;
  signalPrice: number;
  entryTimestampIso: string;
  entryBarTimeSec: number;
  hypotheticalNextBarEntryPrice: number | null;
  rawEntryPrice: number;
  fillEntryPrice: number;
  initialStopPrice: number;
  stopDistancePct: number;
  finalStopPrice: number;
  tp1: number;
  tp2: number;
  tp3: number;
  exitTimestampIso: string;
  exitBarTimeSec: number;
  rawExitPrice: number;
  fillExitPrice: number;
  exitReason: string;
  coinRegimeAtEntry: string;
  macroRegimeAtEntry: string;
  macroColorAtEntry: MacroColor;
  mtfContextAtSignal: MultiTimeframeContextSnapshot;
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
  /** Exact trade-level cost sensitivity across 10/15/25 bps (DMA verified fees) + V2 0.05%+GST */
  sensitivityNetPnlR: {
    dmaCurrent10Bps: number;
    dmaCurrent15Bps: number;
    dmaCurrent25Bps: number;
    configuredV2_10Bps: number;
  };
  orderBookAtSignal: OrderBookDepthSnapshot | null;
  orderBookAtEntry: OrderBookDepthSnapshot | null;
  orderBookAtExit: OrderBookDepthSnapshot | null;
  costBreakdown: ShadowCostProvenanceBreakdown;
  /** Hard provenance tag */
  executionProvenance: 'SIMULATED_SHADOW_ONLY';
}

export interface ShadowPortfolioPersistedState {
  configId: ShadowPortfolioId;
  executionMode: 'SHADOW_PAPER_ONLY';
  prospectiveStartIso: string;
  lastScanIso: string | null;
  lastProcessedBarTimeBySymbol: Record<string, number>;
  cooldownUntilBarTimeBySymbol: Record<string, number>;
  pendingBySymbol: Record<string, ShadowPendingEntry>;
  openPositionBySymbol: Record<string, ShadowOpenPosition>;
  counters: {
    barsEvaluated: number;
    totalSignalsEvaluated: number;
    acceptedSignals: number;
    rejectedSignals: number;
    ordersFilled: number;
    ordersExpiredUnfilled: number;
    ordersInvalidatedBeforeFill: number;
    closedTrades: number;
  };
  rejectReasonCounts: Record<string, number>;
}

export interface ShadowBarEventOutput {
  signals: ShadowSignalRecord[];
  closedTrades: ShadowTradeRecord[];
  openedPositions: ShadowOpenPosition[];
  cancelledPending: Array<{ symbol: string; signalId: string; reason: string }>;
}

const HOUR_SEC = 3600;
const HOUR_MS = 3_600_000;

function resolveShadowFibTiers(
  strategy: ActiveStrategyId,
  mode: ExitProfileMode | undefined,
  defaultTiers?: FibScaleTierConfig[]
): { enabled: boolean; tiers?: FibScaleTierConfig[] } {
  if (mode === 'STRATEGY_SPECIFIC_FIB') {
    const isMeanRev =
      strategy === 'RANGE_REGIME_V1' ||
      strategy === 'LIQUIDITY_SWEEP_REVERSAL' ||
      strategy === 'DELTA_CLIMAX';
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

export function createInitialShadowState(
  configId: ShadowPortfolioId,
  prospectiveStartIso: string = new Date().toISOString()
): ShadowPortfolioPersistedState {
  return {
    configId,
    executionMode: 'SHADOW_PAPER_ONLY',
    prospectiveStartIso,
    lastScanIso: null,
    lastProcessedBarTimeBySymbol: {},
    cooldownUntilBarTimeBySymbol: {},
    pendingBySymbol: {},
    openPositionBySymbol: {},
    counters: {
      barsEvaluated: 0,
      totalSignalsEvaluated: 0,
      acceptedSignals: 0,
      rejectedSignals: 0,
      ordersFilled: 0,
      ordersExpiredUnfilled: 0,
      ordersInvalidatedBeforeFill: 0,
      closedTrades: 0,
    },
    rejectReasonCounts: {},
  };
}

/**
 * Isolated stateful shadow execution engine for a single configuration (e.g. C6_SHADOW or C8_SHADOW).
 * Contains ZERO references to exchange adapters, OMS, or live account state.
 */
export class ShadowPortfolioEngine {
  public readonly config: ShadowPortfolioConfig;
  public state: ShadowPortfolioPersistedState;
  private readonly costModel: CostModelConfig;
  private readonly roundTripFeePct: number;

  constructor(config: ShadowPortfolioConfig, initialState?: ShadowPortfolioPersistedState) {
    if (config.executionMode !== 'SHADOW_PAPER_ONLY') {
      throw new Error(`ShadowPortfolioEngine refuses non-shadow executionMode: ${String(config.executionMode)}`);
    }
    this.config = config;
    this.state = initialState ? structuredClone(initialState) : createInitialShadowState(config.id);
    this.costModel = config.primaryCostModel;
    this.roundTripFeePct = calcRoundTripFeePctFromModel(this.costModel);
  }

  private incReject(reason: string): void {
    this.state.rejectReasonCounts[reason] = (this.state.rejectReasonCounts[reason] || 0) + 1;
  }

  private recomputeNetRForCostModel(pos: ShadowOpenPosition, model: CostModelConfig): number {
    const reslippedEntry = applyAdverseSlippage(pos.rawEntryPrice, pos.direction, 'ENTRY', model.entrySlippageBps);
    const reslippedLegs: TradeExitLeg[] = pos.legs.map(l => ({
      ...l,
      fillExitPrice: applyAdverseSlippage(l.rawExitPrice, pos.direction, 'EXIT', model.exitSlippageBps),
    }));
    const bd = computeTradeCostBreakdownR({
      direction: pos.direction,
      rawEntryPrice: pos.rawEntryPrice,
      fillEntryPrice: reslippedEntry,
      initialStopPrice: pos.initialStopPrice,
      entryTimeMs: toMs(pos.entryBarTimeSec),
      legs: reslippedLegs,
      costModel: model,
    });
    return bd.netPnlR;
  }

  private finalizePosition(
    pos: ShadowOpenPosition,
    exitBarTimeSec: number,
    finalReason: string,
    orderBookAtExit: OrderBookDepthSnapshot | null
  ): ShadowTradeRecord {
    const bd = computeTradeCostBreakdownR({
      direction: pos.direction,
      rawEntryPrice: pos.rawEntryPrice,
      fillEntryPrice: pos.fillEntryPrice,
      initialStopPrice: pos.initialStopPrice,
      entryTimeMs: toMs(pos.entryBarTimeSec),
      legs: pos.legs,
      costModel: this.costModel,
    });

    const lastLeg = pos.legs[pos.legs.length - 1];
    const stopDistPct =
      pos.rawEntryPrice > 0
        ? Number(((Math.abs(pos.rawEntryPrice - pos.initialStopPrice) / pos.rawEntryPrice) * 100).toFixed(4))
        : 0;
    const capEff = pos.mfeR >= 0.25 ? Number((bd.netPnlR / pos.mfeR).toFixed(3)) : null;

    // Dollar cost estimate strictly at configured research notional (1R risk unit in USD = notional * stopDistPct / 100)
    const notional = this.config.researchNotionalUsd;
    const oneRiskUsd = notional * (stopDistPct / 100);
    const feeCostUsd = Number((bd.totalFeeR * oneRiskUsd).toFixed(4));
    const slipCostUsd = Number((bd.slippageCostR * oneRiskUsd).toFixed(4));
    const fundCostUsd = Number((bd.fundingCostR * oneRiskUsd).toFixed(4));
    const totalCostUsd = Number((bd.totalCostR * oneRiskUsd).toFixed(4));

    const net10 = bd.netPnlR;
    const net15 = this.recomputeNetRForCostModel(pos, withSlippageBps(this.costModel, 15));
    const net25 = this.recomputeNetRForCostModel(pos, withSlippageBps(this.costModel, 25));
    const netV2 = this.recomputeNetRForCostModel(pos, COST_SCENARIOS.COINSWITCH_CONFIGURED_V2);

    const record: ShadowTradeRecord = {
      id: pos.id,
      signalId: pos.signalId,
      configId: this.config.id,
      symbol: pos.symbol,
      strategy: pos.strategy,
      direction: pos.direction,
      executionMethod: pos.executionMethod,
      signalTimestampIso: pos.signalTimestampIso,
      signalBarTimeSec: pos.signalBarTimeSec,
      signalPrice: pos.signalPrice,
      entryTimestampIso: pos.entryTimestampIso,
      entryBarTimeSec: pos.entryBarTimeSec,
      hypotheticalNextBarEntryPrice: pos.hypotheticalNextBarEntryPrice,
      rawEntryPrice: pos.rawEntryPrice,
      fillEntryPrice: pos.fillEntryPrice,
      initialStopPrice: pos.initialStopPrice,
      stopDistancePct: stopDistPct,
      finalStopPrice: pos.sl,
      tp1: pos.tp1,
      tp2: pos.tp2,
      tp3: pos.tp3,
      exitTimestampIso: new Date((exitBarTimeSec + HOUR_SEC) * 1000).toISOString(),
      exitBarTimeSec,
      rawExitPrice: lastLeg?.rawExitPrice ?? pos.rawEntryPrice,
      fillExitPrice: lastLeg?.fillExitPrice ?? pos.fillEntryPrice,
      exitReason: finalReason,
      coinRegimeAtEntry: pos.coinRegimeAtEntry,
      macroRegimeAtEntry: pos.macroRegimeAtEntry,
      macroColorAtEntry: pos.macroColorAtEntry,
      mtfContextAtSignal: pos.mtfContextAtSignal,
      tradeQuality: pos.tradeQuality,
      qualityScore: pos.qualityScore,
      structuralRR: pos.structuralRR,
      barsHeld: pos.barsHeld,
      holdMinutes: Number((pos.barsHeld * 60).toFixed(1)),
      partialCount: Math.max(0, pos.legs.length - 1),
      legs: pos.legs,
      grossPnlR: bd.rawGrossPnlR,
      slippedGrossPnlR: bd.slippedGrossPnlR,
      slippageCostR: bd.slippageCostR,
      feeCostR: bd.totalFeeR,
      fundingCostR: bd.fundingCostR,
      totalCostR: bd.totalCostR,
      netPnlR: bd.netPnlR,
      feeShareOf1R: bd.feeShareOf1R,
      mfeR: Number(pos.mfeR.toFixed(4)),
      maeR: Number(pos.maeR.toFixed(4)),
      captureEfficiency: capEff,
      sensitivityNetPnlR: {
        dmaCurrent10Bps: net10,
        dmaCurrent15Bps: net15,
        dmaCurrent25Bps: net25,
        configuredV2_10Bps: netV2,
      },
      orderBookAtSignal: pos.orderBookAtSignal,
      orderBookAtEntry: pos.orderBookAtEntry,
      orderBookAtExit: orderBookAtExit,
      costBreakdown: {
        researchNotionalUsd: notional,
        verifiedExchangeFeeSchedule: this.costModel.label,
        verifiedFeeProvenance: 'VERIFIED_COINSWITCH_DMA_LEDGER_RATE',
        assumedSlippageBpsPerSide: this.costModel.entrySlippageBps,
        assumedSlippageProvenance: 'ASSUMED_SLIPPAGE_MODEL_NOT_MEASURED',
        estimatedFundingProvenance: 'ESTIMATED_8H_FUNDING_MODEL',
        observedOrderBookImpactBpsAtEntry: pos.orderBookAtEntry?.estimatedMarketImpactBps ?? null,
        observedOrderBookImpactBpsAtExit: orderBookAtExit?.estimatedMarketImpactBps ?? null,
        observedSpreadBpsAtSignal: pos.orderBookAtSignal?.spreadBps ?? null,
        observedSpreadBpsAtEntry: pos.orderBookAtEntry?.spreadBps ?? null,
        observedSpreadBpsAtExit: orderBookAtExit?.spreadBps ?? null,
        feeCostR: bd.totalFeeR,
        feeCostUsdAtResearchNotional: feeCostUsd,
        slippageCostR: bd.slippageCostR,
        slippageCostUsdAtResearchNotional: slipCostUsd,
        fundingCostR: bd.fundingCostR,
        fundingCostUsdAtResearchNotional: fundCostUsd,
        fundingSettlements: bd.fundingSettlements,
        totalEstimatedCostR: bd.totalCostR,
        totalEstimatedCostUsdAtResearchNotional: totalCostUsd,
        fillVerification: 'SIMULATED_SHADOW_ONLY',
        actualExchangeFillPrice: null,
        actualExchangeOrderId: null,
      },
      executionProvenance: 'SIMULATED_SHADOW_ONLY',
    };

    delete this.state.openPositionBySymbol[pos.symbol];
    this.state.counters.closedTrades++;
    if (bd.netPnlR < 0) {
      this.state.cooldownUntilBarTimeBySymbol[pos.symbol] =
        exitBarTimeSec + this.config.postLossCooldownBars * HOUR_SEC;
    }
    return record;
  }

  private openPositionFromPending(
    pending: ShadowPendingEntry,
    curBar: Candle,
    rawEntry: number,
    fillEntry: number,
    orderBookAtEntry: OrderBookDepthSnapshot | null
  ): ShadowOpenPosition {
    const cand = pending.candidate;
    const settings = FROZEN_PHASE3B_STRATEGY_SETTINGS;
    const resolvedTps = resolveTakeProfitTargets(
      rawEntry,
      cand.direction,
      cand.sl,
      cand.atr,
      { tp1: cand.tp1, tp2: cand.tp2, tp3: cand.tp3 },
      settings as any
    );

    const fibSpec = resolveShadowFibTiers(
      cand.strategy,
      this.config.experiment.exitProfileMode,
      (settings as any)?.fibScaleTiers
    );
    const fibPlan = buildFibScalingPlan({
      entryPrice: rawEntry,
      direction: cand.direction,
      stopLossPrice: cand.sl,
      atr: cand.atr,
      swingHigh: pending.swingHigh,
      swingLow: pending.swingLow,
      settings: {
        ...(settings as any),
        ...(fibSpec.tiers ? { fibScaleTiers: fibSpec.tiers } : {}),
      },
    });

    const entryBarTimeSec = toSec(curBar.time);
    const pos: ShadowOpenPosition = {
      id: `${this.config.id}_${cand.symbol}_${cand.strategy}_${entryBarTimeSec}`,
      signalId: pending.signalId,
      configId: this.config.id,
      symbol: cand.symbol,
      strategy: cand.strategy,
      direction: cand.direction,
      executionMethod: this.config.experiment.executionMethod ?? 'MARKET_NEXT_OPEN',
      signalTimestampIso: pending.signalTimestampIso,
      signalBarTimeSec: pending.signalBarTimeSec,
      signalPrice: cand.signalPrice,
      entryTimestampIso: new Date(entryBarTimeSec * 1000).toISOString(),
      entryBarTimeSec,
      hypotheticalNextBarEntryPrice: pending.hypotheticalNextBarEntryPrice ?? curBar.open,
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
      coinRegimeAtEntry: pending.coinRegime.regime,
      macroRegimeAtEntry: pending.macroRegime.regime,
      macroColorAtEntry: pending.macroRegime.macroColor,
      mtfContextAtSignal: pending.mtfContext,
      tradeQuality: cand.tradeQuality,
      qualityScore: cand.qualityScore,
      structuralRR: cand.structuralRR,
      barsHeld: 0,
      mfeR: 0,
      maeR: 0,
      bestClosedProgressR: -Infinity,
      liveLastPrice: rawEntry,
      liveUnrealizedR: 0,
      liveUpdatedAtIso: new Date().toISOString(),
      legs: [],
      orderBookAtSignal: pending.orderBookAtSignal,
      orderBookAtEntry,
    };

    this.state.openPositionBySymbol[cand.symbol] = pos;
    this.state.counters.ordersFilled++;
    return pos;
  }

  /**
   * Processes a single newly closed 1H bar for one symbol strictly causally.
   *
   * Ordering matches src/backtest/replayEngine.ts identically:
   *   Step 1: Evaluate pending order fill / invalidation / TTL expiry on curBar.
   *   Step 2: Manage active position on curBar (conservative SL first, Fib scaling, early BE, runner trail, time stop).
   *           If closed on curBar, stop processing this bar (no re-entry on close bar).
   *   Step 3: If flat & no pending & past post-loss cooldown, evaluate new closed-bar signal.
   */
  public processClosedBar(params: {
    symbol: string;
    execCandlesUpToCur: Candle[];
    htf4hCandles: Candle[];
    htf1dCandles: Candle[];
    btcExecCandles: Candle[];
    btc4hCandles: Candle[];
    btc1dCandles: Candle[];
    /** Optional observed open price of the forming next 1H bar (for next-bar telemetry) */
    formingNextBarOpen?: number | null;
    /** Optional live L2 order-book snapshot captured at bar evaluation time */
    orderBookSnapshot?: OrderBookDepthSnapshot | null;
    /** When false, suppresses evaluating new entries (e.g. final bar of a finite historical slice) */
    allowNewSignals?: boolean;
  }): ShadowBarEventOutput {
    const {
      symbol,
      execCandlesUpToCur,
      htf4hCandles,
      htf1dCandles,
      btcExecCandles,
      btc4hCandles,
      formingNextBarOpen = null,
      orderBookSnapshot = null,
      allowNewSignals = true,
    } = params;

    const out: ShadowBarEventOutput = {
      signals: [],
      closedTrades: [],
      openedPositions: [],
      cancelledPending: [],
    };

    if (!execCandlesUpToCur || execCandlesUpToCur.length < 60) {
      return out;
    }

    const curBar = execCandlesUpToCur[execCandlesUpToCur.length - 1];
    const curBarTimeSec = toSec(curBar.time);
    const prevProcessed = this.state.lastProcessedBarTimeBySymbol[symbol] ?? 0;
    if (curBarTimeSec <= prevProcessed) {
      return out; // Idempotent guard: never double-process a closed 1H bar
    }
    this.state.lastProcessedBarTimeBySymbol[symbol] = curBarTimeSec;
    this.state.lastScanIso = new Date().toISOString();
    this.state.counters.barsEvaluated++;

    const curCloseMs = curBarTimeSec * 1000 + HOUR_MS;
    const executionMethod: ExecutionMethod = this.config.experiment.executionMethod ?? 'MARKET_NEXT_OPEN';
    const settings = FROZEN_PHASE3B_STRATEGY_SETTINGS;

    // ── STEP 1: Process Pending Order ───────────────────────────────────────
    const pending = this.state.pendingBySymbol[symbol];
    if (pending && !this.state.openPositionBySymbol[symbol]) {
      const cand = pending.candidate;
      const isLong = cand.direction === 'LONG';

      if (executionMethod === 'MARKET_NEXT_OPEN') {
        const rawOpen = curBar.open;
        const gappedSl = isLong ? rawOpen <= cand.sl : rawOpen >= cand.sl;
        const gappedTp = cand.tp1 > 0 && (isLong ? rawOpen >= cand.tp3 : rawOpen <= cand.tp3);

        if (!Number.isFinite(rawOpen) || rawOpen <= 0 || gappedSl || gappedTp) {
          this.state.counters.ordersInvalidatedBeforeFill++;
          this.incReject('GAP_INVALIDATED');
          out.cancelledPending.push({ symbol, signalId: pending.signalId, reason: 'GAP_INVALIDATED' });
          delete this.state.pendingBySymbol[symbol];
        } else {
          const fillEntry = applyAdverseSlippage(rawOpen, cand.direction, 'ENTRY', this.costModel.entrySlippageBps);
          const pos = this.openPositionFromPending(pending, curBar, rawOpen, fillEntry, orderBookSnapshot);
          out.openedPositions.push(pos);
          delete this.state.pendingBySymbol[symbol];
        }
      } else if (executionMethod === 'CONDITIONAL_BREAKOUT') {
        const trigPx = pending.breakoutTriggerPrice ?? cand.signalPrice;
        const hitSlFirst = isLong ? curBar.low <= cand.sl : curBar.high >= cand.sl;
        const brokeOut = isLong ? curBar.high >= trigPx : curBar.low <= trigPx;

        if (hitSlFirst && !brokeOut) {
          this.state.counters.ordersInvalidatedBeforeFill++;
          this.incReject('COND_INVALIDATED_SL');
          out.cancelledPending.push({ symbol, signalId: pending.signalId, reason: 'COND_INVALIDATED_SL' });
          delete this.state.pendingBySymbol[symbol];
        } else if (brokeOut) {
          const rawTrig = isLong ? Math.max(curBar.open, trigPx) : Math.min(curBar.open, trigPx);
          const gappedTp = cand.tp3 > 0 && (isLong ? rawTrig >= cand.tp3 : rawTrig <= cand.tp3);
          if (gappedTp) {
            this.state.counters.ordersInvalidatedBeforeFill++;
            this.incReject('COND_GAPPED_TP');
            out.cancelledPending.push({ symbol, signalId: pending.signalId, reason: 'COND_GAPPED_TP' });
            delete this.state.pendingBySymbol[symbol];
          } else {
            const fillEntry = applyAdverseSlippage(rawTrig, cand.direction, 'ENTRY', this.costModel.entrySlippageBps);
            const pos = this.openPositionFromPending(pending, curBar, rawTrig, fillEntry, orderBookSnapshot);
            out.openedPositions.push(pos);
            delete this.state.pendingBySymbol[symbol];
          }
        } else if (curBarTimeSec >= pending.expiresAtBarTimeSec) {
          this.state.counters.ordersExpiredUnfilled++;
          this.incReject('COND_EXPIRED_NO_BREAK');
          out.cancelledPending.push({ symbol, signalId: pending.signalId, reason: 'COND_EXPIRED_NO_BREAK' });
          delete this.state.pendingBySymbol[symbol];
        }
      }
    }

    // ── STEP 2: Manage Active Position (Conservative Intrabar Ordering) ─────
    const active = this.state.openPositionBySymbol[symbol];
    if (active) {
      active.barsHeld++;
      const isLong = active.direction === 'LONG';
      const initialRisk = Math.abs(active.rawEntryPrice - active.initialStopPrice) || 1;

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
      active.liveLastPrice = curBar.close;
      active.liveUnrealizedR = Number(
        (
          (isLong ? curBar.close - active.rawEntryPrice : active.rawEntryPrice - curBar.close) / initialRisk
        ).toFixed(3)
      );
      active.liveUpdatedAtIso = new Date().toISOString();

      // 2a. CONSERVATIVE STOP LOSS CHECK FIRST
      const slHit = isLong ? curBar.low <= active.sl : curBar.high >= active.sl;
      if (slHit) {
        const rawStopFill = isLong ? Math.min(curBar.open, active.sl) : Math.max(curBar.open, active.sl);
        const fillStop = applyAdverseSlippage(rawStopFill, active.direction, 'EXIT', this.costModel.exitSlippageBps);
        const reason = active.trailingStopActive || active.initialTpHit ? 'TRAIL_BE' : 'SL';
        active.legs.push({
          fraction: active.remainingFraction,
          rawExitPrice: rawStopFill,
          fillExitPrice: fillStop,
          exitTimeMs: curCloseMs,
          exitBar: active.barsHeld,
          exitReason: reason,
        });
        out.closedTrades.push(this.finalizePosition(active, curBarTimeSec, reason, orderBookSnapshot));
        return out;
      }

      if (isLong && curBar.high > active.extremeSinceEntry) active.extremeSinceEntry = curBar.high;
      if (!isLong && curBar.low < active.extremeSinceEntry) active.extremeSinceEntry = curBar.low;
      const favorableBarPrice = isLong ? curBar.high : curBar.low;

      // 2b. Fibonacci Extension Scaling (exact production evaluateFibScalingTrigger)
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
          this.roundTripFeePct
        );

        if (fibEval) {
          active.fibScaleTiers = fibEval.updatedTiers;
          active.initialTpHit = true;

          const highestTier = fibEval.triggeredTiers[fibEval.triggeredTiers.length - 1];
          const rawTierExit = highestTier?.targetPrice || favorableBarPrice;
          const fillTierExit = applyAdverseSlippage(
            rawTierExit,
            active.direction,
            'EXIT',
            this.costModel.exitSlippageBps
          );
          const legFrac = fibEval.shouldFullClose
            ? active.remainingFraction
            : Math.min(active.remainingFraction, fibEval.closeQty);

          if (legFrac > 0) {
            active.legs.push({
              fraction: legFrac,
              rawExitPrice: rawTierExit,
              fillExitPrice: fillTierExit,
              exitTimeMs: curCloseMs,
              exitBar: active.barsHeld,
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
            out.closedTrades.push(this.finalizePosition(active, curBarTimeSec, fibEval.exitReason, orderBookSnapshot));
            return out;
          }
        }
      }

      // 2c. Early Breakeven Protection
      const earlyBeR = Number((settings as any)?.earlyBreakevenAtR ?? 1.2);
      if (earlyBeR > 0 && !active.initialTpHit && !active.earlyBeMoved) {
        const favMove = isLong ? curBar.high - active.rawEntryPrice : active.rawEntryPrice - curBar.low;
        if (favMove >= initialRisk * earlyBeR) {
          const beBuf = active.rawEntryPrice * (Math.max(this.roundTripFeePct, 0.16) / 100);
          const candBe = isLong ? active.rawEntryPrice + beBuf : active.rawEntryPrice - beBuf;
          const improves = isLong ? candBe > active.sl : candBe < active.sl;
          if (improves) {
            active.sl = candBe;
            active.earlyBeMoved = true;
            active.trailingStopActive = true;
          }
        }
      }

      // 2d. Progressive Runner Profit-Lock / ATR Trail
      const progStop = evaluateProgressiveRunnerStop({
        direction: active.direction,
        entryPrice: active.rawEntryPrice,
        currentSl: active.sl,
        initialSl: active.initialStopPrice,
        extremePrice: active.extremeSinceEntry,
        exitPrice: curBar.close,
        entryAtr: active.atr,
        initialTpHit: active.initialTpHit,
        roundTripFeePct: this.roundTripFeePct,
        useAtrTrailing: true,
      });
      if (progStop) {
        const improves = isLong ? progStop.proposedNewSl > active.sl : progStop.proposedNewSl < active.sl;
        if (improves) {
          active.sl = progStop.proposedNewSl;
          active.trailingStopActive = true;
        }
      }

      // 2e. Time-Stop / Stagnation Exit (16 bars = 16h on 1H, matching replayEngine.ts:1056)
      const closedProgressR = isLong
        ? (curBar.close - active.rawEntryPrice) / initialRisk
        : (active.rawEntryPrice - curBar.close) / initialRisk;
      active.bestClosedProgressR = Math.max(active.bestClosedProgressR, closedProgressR);

      const activeStagBars = 16;
      const activeStagMinR = 0.35;
      if (
        active.barsHeld >= activeStagBars &&
        active.bestClosedProgressR < activeStagMinR &&
        !active.initialTpHit
      ) {
        const rawTimeExit = curBar.close;
        const fillTimeExit = applyAdverseSlippage(
          rawTimeExit,
          active.direction,
          'EXIT',
          this.costModel.exitSlippageBps
        );
        active.legs.push({
          fraction: active.remainingFraction,
          rawExitPrice: rawTimeExit,
          fillExitPrice: fillTimeExit,
          exitTimeMs: curCloseMs,
          exitBar: active.barsHeld,
          exitReason: 'TIME_STOP',
        });
        out.closedTrades.push(this.finalizePosition(active, curBarTimeSec, 'TIME_STOP', orderBookSnapshot));
        return out;
      }

      return out; // Still holding open position
    }

    // ── STEP 3: Evaluate New Closed-Bar Signal When Flat & Past Cooldown ────
    const cooldownUntil = this.state.cooldownUntilBarTimeBySymbol[symbol] ?? 0;
    if (!allowNewSignals || this.state.pendingBySymbol[symbol] || curBarTimeSec < cooldownUntil) {
      return out;
    }

    const execSlice = execCandlesUpToCur.slice(-300);
    const htfDirSlice = sliceClosedCandles(htf4hCandles, curCloseMs, '4h', 260);
    const htfMacroSlice = sliceClosedCandles(htf1dCandles, curCloseMs, '1d', 200);
    const btcExecSlice = sliceClosedCandles(btcExecCandles, curCloseMs, '1h', 260);
    const btcDirSlice = sliceClosedCandles(btc4hCandles, curCloseMs, '4h', 260);

    const parityMode = this.config.experiment.regimeParityMode ?? 'PRODUCTION_EXACT';
    const coinRegime = computeCausalRegimeSnapshot(execSlice.slice(-120), settings, parityMode);
    const macroRegime =
      btcDirSlice.length >= 35
        ? computeCausalRegimeSnapshot(btcDirSlice.slice(-120), settings, parityMode)
        : computeCausalRegimeSnapshot(htfDirSlice.slice(-120), settings, parityMode);

    const mtfContext: MultiTimeframeContextSnapshot = {
      tf1h: buildTimeframeContext('1h', execSlice),
      tf4h: buildTimeframeContext('4h', htfDirSlice),
      tf1d: buildTimeframeContext('1d', htfMacroSlice),
    };

    const signalTimestampIso = new Date(curCloseMs).toISOString();

    if (macroRegime.macroColor === 'RED') {
      this.incReject('MACRO_RED_STANDBY');
      this.state.counters.rejectedSignals++;
      this.state.counters.totalSignalsEvaluated++;
      out.signals.push({
        id: `${this.config.id}_${symbol}_RED_${curBarTimeSec}`,
        configId: this.config.id,
        signalTimestampIso,
        signalBarTimeSec: curBarTimeSec,
        symbol,
        strategy: 'PORTFOLIO_GATE',
        decision: 'REJECTED',
        rejectReason: 'MACRO_RED_STANDBY',
        direction: null,
        score: null,
        tradeQuality: null,
        qualityScore: null,
        coinRegime: coinRegime.regime,
        macroRegime: macroRegime.regime,
        macroColor: macroRegime.macroColor,
        mtfContext,
        signalPrice: curBar.close,
        signalBarHigh: curBar.high,
        signalBarLow: curBar.low,
        hypotheticalNextBarEntryPrice: formingNextBarOpen,
        conditionalBreakoutTriggerPrice: null,
        sl: null,
        tp1: null,
        tp2: null,
        tp3: null,
        stopDistancePct: null,
        structuralRR: null,
        orderBookAtSignal: orderBookSnapshot,
        estimatedEntryCostUsdAtResearchNotional: null,
        executionProvenance: 'SIMULATED_SHADOW_ONLY',
      });
      return out;
    }

    // Optional strict coin-regime filter for Section 7 experimental regime observers
    if (
      this.config.requiredCoinRegimes &&
      this.config.requiredCoinRegimes.length > 0 &&
      !this.config.requiredCoinRegimes.includes(coinRegime.regime)
    ) {
      this.incReject(`OBS_REGIME_WAIT_${coinRegime.regime}`);
      return out;
    }

    const matrix = (settings.regimeStrategyMatrix || {}) as Record<string, string[]>;
    let bestCandidate: UnifiedSignalCandidate | null = null;

    for (const strat of this.config.strategies) {
      if (this.config.enforceRegimeMatrix) {
        const allowedInCoin = matrix[coinRegime.regime] || [];
        const allowedInMacro = matrix[macroRegime.regime] || [];
        if (!allowedInCoin.includes(strat) && !allowedInMacro.includes(strat)) {
          this.incReject(`REGIME_MATRIX_BLOCK_${strat}`);
          continue;
        }
      }

      const { candidate, rejectReason } = evaluateStrategyAdapter({
        strategy: strat,
        symbol,
        execCandles: execSlice,
        htf1hCandles: htfDirSlice,
        btcExecCandles: btcExecSlice,
        btc1hCandles: btcDirSlice,
        coinRegime,
        macroRegime,
        settings,
        feeFloorPct: this.roundTripFeePct,
        experiment: this.config.experiment,
        execTimeframe: '1h',
        directionTimeframe: '4h',
      });

      if (!candidate) {
        if (rejectReason) {
          this.incReject(`${strat}:${rejectReason}`);
          // Record meaningful non-empty rejections (not routine NO_CLIMAX_SETUP / NO_SIGNAL bars to keep JSONL clean)
          if (
            rejectReason !== 'NO_CLIMAX_SETUP' &&
            rejectReason !== 'NO_SIGNAL' &&
            !rejectReason.startsWith('WAIT')
          ) {
            this.state.counters.totalSignalsEvaluated++;
            this.state.counters.rejectedSignals++;
            out.signals.push({
              id: `${this.config.id}_${symbol}_${strat}_REJ_${curBarTimeSec}`,
              configId: this.config.id,
              signalTimestampIso,
              signalBarTimeSec: curBarTimeSec,
              symbol,
              strategy: strat,
              decision: 'REJECTED',
              rejectReason: `${strat}:${rejectReason}`,
              direction: null,
              score: null,
              tradeQuality: null,
              qualityScore: null,
              coinRegime: coinRegime.regime,
              macroRegime: macroRegime.regime,
              macroColor: macroRegime.macroColor,
              mtfContext,
              signalPrice: curBar.close,
              signalBarHigh: curBar.high,
              signalBarLow: curBar.low,
              hypotheticalNextBarEntryPrice: formingNextBarOpen,
              conditionalBreakoutTriggerPrice: null,
              sl: null,
              tp1: null,
              tp2: null,
              tp3: null,
              stopDistancePct: null,
              structuralRR: null,
              orderBookAtSignal: orderBookSnapshot,
              estimatedEntryCostUsdAtResearchNotional: null,
              executionProvenance: 'SIMULATED_SHADOW_ONLY',
            });
          }
        }
        continue;
      }

      const shouldBlockLow =
        this.config.experiment.blockLowQuality ?? Boolean((settings as any)?.blockLowQualityTrades);
      if (shouldBlockLow && candidate.tradeQuality === 'Low') {
        this.incReject(`LOW_QUALITY_${strat}`);
        this.state.counters.totalSignalsEvaluated++;
        this.state.counters.rejectedSignals++;
        out.signals.push({
          id: `${this.config.id}_${symbol}_${strat}_LOWQ_${curBarTimeSec}`,
          configId: this.config.id,
          signalTimestampIso,
          signalBarTimeSec: curBarTimeSec,
          symbol,
          strategy: strat,
          decision: 'REJECTED',
          rejectReason: `LOW_QUALITY_${strat}`,
          direction: candidate.direction,
          score: candidate.score,
          tradeQuality: candidate.tradeQuality,
          qualityScore: candidate.qualityScore,
          coinRegime: coinRegime.regime,
          macroRegime: macroRegime.regime,
          macroColor: macroRegime.macroColor,
          mtfContext,
          signalPrice: candidate.signalPrice,
          signalBarHigh: curBar.high,
          signalBarLow: curBar.low,
          hypotheticalNextBarEntryPrice: formingNextBarOpen,
          conditionalBreakoutTriggerPrice: null,
          sl: candidate.sl,
          tp1: candidate.tp1,
          tp2: candidate.tp2,
          tp3: candidate.tp3,
          stopDistancePct: Number(((Math.abs(candidate.signalPrice - candidate.sl) / candidate.signalPrice) * 100).toFixed(3)),
          structuralRR: candidate.structuralRR,
          orderBookAtSignal: orderBookSnapshot,
          estimatedEntryCostUsdAtResearchNotional: null,
          executionProvenance: 'SIMULATED_SHADOW_ONLY',
        });
        continue;
      }

      if (!bestCandidate || candidate.score > bestCandidate.score) {
        bestCandidate = candidate;
      }
    }

    if (bestCandidate) {
      this.state.counters.totalSignalsEvaluated++;
      this.state.counters.acceptedSignals++;
      const swingAnchors = extractFibSwingAnchors(execSlice, Number((settings as any)?.fibLookback ?? 50));
      const isLong = bestCandidate.direction === 'LONG';
      const breakoutTriggerPrice =
        executionMethod === 'CONDITIONAL_BREAKOUT'
          ? isLong
            ? (bestCandidate.signalBarHigh ?? bestCandidate.signalPrice) * 1.0003
            : (bestCandidate.signalBarLow ?? bestCandidate.signalPrice) * 0.9997
          : undefined;
      const ttlBars =
        executionMethod === 'CONDITIONAL_BREAKOUT'
          ? (this.config.experiment.conditionalBreakoutTtlBars ?? 2)
          : 1;
      const expiresAtBarTimeSec = curBarTimeSec + ttlBars * HOUR_SEC;
      const signalId = `${this.config.id}_${symbol}_${bestCandidate.strategy}_${curBarTimeSec}`;
      const stopDistPct = Number(
        ((Math.abs(bestCandidate.signalPrice - bestCandidate.sl) / bestCandidate.signalPrice) * 100).toFixed(3)
      );
      const estOneSideFeeUsd =
        this.config.researchNotionalUsd *
        ((this.costModel.takerFeePct / 100) * (1 + this.costModel.gstPct / 100) +
          this.costModel.entrySlippageBps / 10_000);

      out.signals.push({
        id: signalId,
        configId: this.config.id,
        signalTimestampIso,
        signalBarTimeSec: curBarTimeSec,
        symbol,
        strategy: bestCandidate.strategy,
        decision: 'ACCEPTED',
        rejectReason: null,
        direction: bestCandidate.direction,
        score: bestCandidate.score,
        tradeQuality: bestCandidate.tradeQuality,
        qualityScore: bestCandidate.qualityScore,
        coinRegime: coinRegime.regime,
        macroRegime: macroRegime.regime,
        macroColor: macroRegime.macroColor,
        mtfContext,
        signalPrice: bestCandidate.signalPrice,
        signalBarHigh: curBar.high,
        signalBarLow: curBar.low,
        hypotheticalNextBarEntryPrice: formingNextBarOpen,
        conditionalBreakoutTriggerPrice: breakoutTriggerPrice ?? null,
        sl: bestCandidate.sl,
        tp1: bestCandidate.tp1,
        tp2: bestCandidate.tp2,
        tp3: bestCandidate.tp3,
        stopDistancePct: stopDistPct,
        structuralRR: bestCandidate.structuralRR,
        orderBookAtSignal: orderBookSnapshot,
        estimatedEntryCostUsdAtResearchNotional: Number(estOneSideFeeUsd.toFixed(4)),
        executionProvenance: 'SIMULATED_SHADOW_ONLY',
      });

      this.state.pendingBySymbol[symbol] = {
        signalId,
        configId: this.config.id,
        candidate: bestCandidate,
        signalTimestampIso,
        signalBarTimeSec: curBarTimeSec,
        expiresAtBarTimeSec,
        breakoutTriggerPrice,
        coinRegime,
        macroRegime,
        mtfContext,
        swingHigh: swingAnchors?.swingHigh,
        swingLow: swingAnchors?.swingLow,
        orderBookAtSignal: orderBookSnapshot,
        hypotheticalNextBarEntryPrice: formingNextBarOpen,
      };
    }

    return out;
  }

  /**
   * Read-only live tick monitor for open shadow positions (updates live unrealized R for dashboard visibility).
   * NEVER triggers entries or alters closed-bar causal evaluation rules.
   */
  public updateLiveMarkPrice(symbol: string, livePrice: number): void {
    const pos = this.state.openPositionBySymbol[symbol];
    if (!pos || !Number.isFinite(livePrice) || livePrice <= 0) return;
    const isLong = pos.direction === 'LONG';
    const initialRisk = Math.abs(pos.rawEntryPrice - pos.initialStopPrice) || 1;
    pos.liveLastPrice = livePrice;
    pos.liveUnrealizedR = Number(
      ((isLong ? livePrice - pos.rawEntryPrice : pos.rawEntryPrice - livePrice) / initialRisk).toFixed(3)
    );
    pos.liveUpdatedAtIso = new Date().toISOString();
  }
}
