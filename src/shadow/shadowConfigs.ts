/**
 * Phase 3C: Strictly Isolated Shadow Validation Configurations
 *
 * ISOLATION GUARANTEE:
 * - Zero imports of OMS, ExecutionAdapter, AutoTrader, PositionMonitor, RiskManager, or Firebase.
 * - Zero exchange order placement capability.
 * - Uses frozen Phase 3B parameter snapshots so prospective shadow runs cannot drift
 *   even if production data/settings.json is changed.
 */

import type { AppSettings } from '../types';
import type { ActiveStrategyId, ExperimentOverlayConfig } from '../backtest/adapters';
import type { CostModelConfig } from '../backtest/costModel';
import { COST_SCENARIOS } from '../backtest/costModel';

export type ShadowPortfolioId =
  | 'C6_SHADOW'
  | 'C8_SHADOW'
  | 'BASELINE_1H_PROD'
  | 'OBS_REGIME_COIL_COMP'
  | 'OBS_REGIME_RANGE_V1';

export type ShadowPortfolioRole =
  | 'CANDIDATE'
  | 'REFERENCE_BASELINE'
  | 'EXPERIMENTAL_OBSERVATION';

export interface HistoricalBacktestReference {
  sourceLabel: string;
  periodLabel: string;
  oosTrades: number;
  effectiveClusters: number;
  winRatePct: number;
  winRateCI95Pct: [number, number];
  netProfitR: number;
  expectancyR: number;
  clusterExpectancyCI95R: [number, number];
  profitFactor: number;
  maxDrawdownR: number;
  profitableFoldsPct: number;
  oosLongExpectancyR: number;
  oosShortExpectancyR: number;
  oosExpectancyAt15BpsR: number;
  oosExpectancyAt25BpsR: number;
  oosExpectancyAtConfigV2R: number;
}

export interface ShadowPortfolioConfig {
  id: ShadowPortfolioId;
  label: string;
  description: string;
  role: ShadowPortfolioRole;
  /** Strictly paper-only flag — immutable */
  readonly executionMode: 'SHADOW_PAPER_ONLY';
  /** Fixed research-unit notional in USD used ONLY for orderbook impact & cost telemetry */
  researchNotionalUsd: number;
  /** Research unit definition (always 1.0R per simulated trade) */
  researchRiskUnitR: 1.0;
  timeframe: '1h';
  directionTimeframe: '4h';
  macroTimeframe: '1d';
  symbols: string[];
  macroAnchorSymbol: 'BTCUSDT';
  strategies: ActiveStrategyId[];
  enforceRegimeMatrix: boolean;
  /** Optional strict coin regime filter used ONLY for experimental regime observation portfolios */
  requiredCoinRegimes?: string[];
  experiment: ExperimentOverlayConfig;
  /** Verified primary cost model for headline shadow reporting */
  primaryCostModel: CostModelConfig;
  /** Post-loss cooldown in 1H bars (matches Phase 3B replay default = 2) */
  postLossCooldownBars: number;
  /** Forward validation review targets (Section 8) */
  validationTargets: {
    minClosedTradesInitial: number;
    targetClosedTrades: number;
    minObservationDays: number;
    targetObservationDays: number;
    minWinRatePct: number;
    minExpectancyR: number;
    minProfitFactor: number;
  };
  historicalReference: HistoricalBacktestReference | null;
}

/**
 * Exact 8 liquid perpetuals validated in Phase 3B + BTCUSDT macro anchor.
 */
export const SHADOW_UNIVERSE_SYMBOLS: string[] = [
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'ADAUSDT',
];

/**
 * Frozen snapshot of the exact non-secret strategy parameters from data/settings.json
 * used during Phase 3B walk-forward validation.
 * Locked here so Phase 3C prospective runs remain 100% invariant and never mutate or depend on live settings.
 */
export const FROZEN_PHASE3B_STRATEGY_SETTINGS: Partial<AppSettings> = Object.freeze({
  timeframe: '1h' as any,
  minRRRatio: 2,
  earlyBreakevenAtR: 1.2,
  timeStopMinutes: 240,
  fibScalingEnabled: true,
  fibLookback: 50,
  fibAutoLockStopLoss: true,
  fibSlLockBufferPct: 0.05,
  fibScaleTiers: [
    { id: 'fib_1272', ratio: 1.272, closePct: 25, slAction: 'MOVE_TO_BE', enabled: true },
    { id: 'fib_2000', ratio: 2, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
    { id: 'fib_3000', ratio: 3, closePct: 25, slAction: 'LOCK_PREV_FIB', enabled: true },
    { id: 'fib_4000', ratio: 4, closePct: 20, slAction: 'FULL_EXIT', enabled: true },
  ],
  blockLowQualityTrades: true,
  takerFeePct: 0.05,
  gstPct: 18,
  slippageBps: 2,
  lsrPreset: 'Balanced',
  lsrMinRewardRisk: 3,
  rangeRequireTwoCandle: true,
  regimeStrategyMatrix: {
    EXHAUSTION_DOWN: ['LIQUIDITY_SWEEP_REVERSAL', 'DELTA_CLIMAX'],
    BREAKOUT_DOWN: ['COIL_BREAKOUT'],
    DEAD_VOLUME: [],
    TRANSITION: [],
    TRENDING_UP: ['TREND_PULLBACK'],
    RANGING: ['RANGE_REGIME_V1', 'LIQUIDITY_SWEEP_REVERSAL'],
    BREAKOUT_UP: ['COIL_BREAKOUT'],
    UNCLEAR: [],
    TRENDING_DOWN: ['TREND_PULLBACK'],
    PANIC: [],
    COMPRESSION: ['COIL_BREAKOUT', 'VCB'],
    EXHAUSTION_UP: ['LIQUIDITY_SWEEP_REVERSAL', 'DELTA_CLIMAX'],
  },
} as Partial<AppSettings>);

const DEFAULT_VALIDATION_TARGETS = {
  minClosedTradesInitial: 30,
  targetClosedTrades: 50,
  minObservationDays: 60,
  targetObservationDays: 90,
  minWinRatePct: 50.0,
  minExpectancyR: 0.0,
  minProfitFactor: 1.35,
};

/**
 * Primary verified CoinSwitch DMA fee schedule + 10 bps assumed slippage per side.
 * Verified fee rate = 0.015%/side, 0% GST in DMA USDT ledger.
 * Slippage (10 bps/side) is EXPLICITLY AN ASSUMPTION (not measured live slippage).
 */
export const SHADOW_PRIMARY_COST_MODEL: CostModelConfig = {
  ...COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW,
};

export const SHADOW_PORTFOLIO_CONFIGS: Record<ShadowPortfolioId, ShadowPortfolioConfig> = {
  C6_SHADOW: {
    id: 'C6_SHADOW',
    label: 'C6 Shadow — 1H DELTA_CLIMAX Conditional Breakout',
    description:
      'Exact reproduction of Phase 3B C6_1h_DELTA_COND_FREE: 1H execution, 4H direction, 1D macro, raw DELTA_CLIMAX signal with 2-bar conditional breakout trigger (signal extreme +/- 3 bps) and production Fibonacci ladder (1.272/2.0/3.0/4.0).',
    role: 'CANDIDATE',
    executionMode: 'SHADOW_PAPER_ONLY',
    researchNotionalUsd: 1000,
    researchRiskUnitR: 1.0,
    timeframe: '1h',
    directionTimeframe: '4h',
    macroTimeframe: '1d',
    symbols: [...SHADOW_UNIVERSE_SYMBOLS],
    macroAnchorSymbol: 'BTCUSDT',
    strategies: ['DELTA_CLIMAX'],
    enforceRegimeMatrix: false,
    experiment: {
      name: 'C6_1h_DELTA_COND_FREE',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      executionMethod: 'CONDITIONAL_BREAKOUT',
      conditionalBreakoutTtlBars: 2,
      exitProfileMode: 'PRODUCTION_FIB',
    },
    primaryCostModel: SHADOW_PRIMARY_COST_MODEL,
    postLossCooldownBars: 2,
    validationTargets: { ...DEFAULT_VALIDATION_TARGETS },
    historicalReference: {
      sourceLabel: 'Phase 3B 6-Fold OOS Walk-Forward (C6_1h_DELTA_COND_FREE)',
      periodLabel: '2025-12-12 to 2026-12-12 (365d 1H, 8 coins)',
      oosTrades: 195,
      effectiveClusters: 101,
      winRatePct: 56.41,
      winRateCI95Pct: [49.39, 63.18],
      netProfitR: 60.72,
      expectancyR: 0.3114,
      clusterExpectancyCI95R: [0.0713, 0.5515],
      profitFactor: 1.724,
      maxDrawdownR: 18.06,
      profitableFoldsPct: 83.3,
      oosLongExpectancyR: 0.2239,
      oosShortExpectancyR: 0.42,
      oosExpectancyAt15BpsR: 0.2544,
      oosExpectancyAt25BpsR: 0.1406,
      oosExpectancyAtConfigV2R: 0.2613,
    },
  },

  C8_SHADOW: {
    id: 'C8_SHADOW',
    label: 'C8 Shadow — 1H DELTA_CLIMAX Strict 2-Bar + Strategy-Specific Fib',
    description:
      'Exact reproduction of Phase 3B C8_1h_DELTA_STRICT_FREE_STRATFIB: 1H execution, 4H direction, 1D macro, strict 2-bar follow-through confirmation (confirm close past climax mid, holds extreme, 4H ADX <= 38), MARKET_NEXT_OPEN fill, and mean-reversion Fibonacci ladder (1.272/1.8/2.5).',
    role: 'CANDIDATE',
    executionMode: 'SHADOW_PAPER_ONLY',
    researchNotionalUsd: 1000,
    researchRiskUnitR: 1.0,
    timeframe: '1h',
    directionTimeframe: '4h',
    macroTimeframe: '1d',
    symbols: [...SHADOW_UNIVERSE_SYMBOLS],
    macroAnchorSymbol: 'BTCUSDT',
    strategies: ['DELTA_CLIMAX'],
    enforceRegimeMatrix: false,
    experiment: {
      name: 'C8_1h_DELTA_STRICT_FREE_STRATFIB',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      deltaClimaxStrictConfirmation: true,
      executionMethod: 'MARKET_NEXT_OPEN',
      exitProfileMode: 'STRATEGY_SPECIFIC_FIB',
    },
    primaryCostModel: SHADOW_PRIMARY_COST_MODEL,
    postLossCooldownBars: 2,
    validationTargets: { ...DEFAULT_VALIDATION_TARGETS },
    historicalReference: {
      sourceLabel: 'Phase 3B 6-Fold OOS Walk-Forward (C8_1h_DELTA_STRICT_FREE_STRATFIB)',
      periodLabel: '2025-12-12 to 2026-12-12 (365d 1H, 8 coins)',
      oosTrades: 126,
      effectiveClusters: 71,
      winRatePct: 61.11,
      winRateCI95Pct: [52.39, 69.17],
      netProfitR: 43.55,
      expectancyR: 0.3456,
      clusterExpectancyCI95R: [0.1054, 0.5859],
      profitFactor: 2.0,
      maxDrawdownR: 9.28,
      profitableFoldsPct: 66.7,
      oosLongExpectancyR: 0.3183,
      oosShortExpectancyR: 0.3682,
      oosExpectancyAt15BpsR: 0.2888,
      oosExpectancyAt25BpsR: 0.1751,
      oosExpectancyAtConfigV2R: 0.2956,
    },
  },

  BASELINE_1H_PROD: {
    id: 'BASELINE_1H_PROD',
    label: '1H Production-Exact Reference Baseline (All 6 Strategies)',
    description:
      'Unchanged production-exact 1H reference baseline (Phase 3B C1_1h_PROD_BASELINE): all 6 active strategies, production regime matrix, PRODUCTION_EXACT regime tie-break, MARKET_NEXT_OPEN, and production Fibonacci exits.',
    role: 'REFERENCE_BASELINE',
    executionMode: 'SHADOW_PAPER_ONLY',
    researchNotionalUsd: 1000,
    researchRiskUnitR: 1.0,
    timeframe: '1h',
    directionTimeframe: '4h',
    macroTimeframe: '1d',
    symbols: [...SHADOW_UNIVERSE_SYMBOLS],
    macroAnchorSymbol: 'BTCUSDT',
    strategies: [
      'TREND_PULLBACK',
      'RANGE_REGIME_V1',
      'LIQUIDITY_SWEEP_REVERSAL',
      'COIL_BREAKOUT',
      'VCB',
      'DELTA_CLIMAX',
    ],
    enforceRegimeMatrix: true,
    experiment: {
      name: 'C1_1h_PROD_BASELINE',
      regimeParityMode: 'PRODUCTION_EXACT',
      executionMethod: 'MARKET_NEXT_OPEN',
      exitProfileMode: 'PRODUCTION_FIB',
    },
    primaryCostModel: SHADOW_PRIMARY_COST_MODEL,
    postLossCooldownBars: 2,
    validationTargets: { ...DEFAULT_VALIDATION_TARGETS },
    historicalReference: {
      sourceLabel: 'Phase 3B 6-Fold OOS Walk-Forward (C1_1h_PROD_BASELINE)',
      periodLabel: '2025-12-12 to 2026-12-12 (365d 1H, 8 coins)',
      oosTrades: 457,
      effectiveClusters: 185,
      winRatePct: 42.67,
      winRateCI95Pct: [38.21, 47.25],
      netProfitR: -43.84,
      expectancyR: -0.0959,
      clusterExpectancyCI95R: [-0.2498, 0.0579],
      profitFactor: 0.841,
      maxDrawdownR: 74.27,
      profitableFoldsPct: 50.0,
      oosLongExpectancyR: -0.0827,
      oosShortExpectancyR: -0.1119,
      oosExpectancyAt15BpsR: -0.1763,
      oosExpectancyAt25BpsR: -0.3371,
      oosExpectancyAtConfigV2R: -0.1667,
    },
  },

  OBS_REGIME_COIL_COMP: {
    id: 'OBS_REGIME_COIL_COMP',
    label: 'Observation Only — 1H COIL_BREAKOUT in Genuine COMPRESSION',
    description:
      'Experimental regime observation only (NOT an active candidate): records 1H COIL_BREAKOUT signals strictly when EXPERIMENTAL_RANGE_FIX classifies genuine COMPRESSION (BBW or ATR <= 35th pct). Filters untouched.',
    role: 'EXPERIMENTAL_OBSERVATION',
    executionMode: 'SHADOW_PAPER_ONLY',
    researchNotionalUsd: 1000,
    researchRiskUnitR: 1.0,
    timeframe: '1h',
    directionTimeframe: '4h',
    macroTimeframe: '1d',
    symbols: [...SHADOW_UNIVERSE_SYMBOLS],
    macroAnchorSymbol: 'BTCUSDT',
    strategies: ['COIL_BREAKOUT'],
    enforceRegimeMatrix: false,
    requiredCoinRegimes: ['COMPRESSION'],
    experiment: {
      name: 'OBS_REGIME_COIL_COMP',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      executionMethod: 'MARKET_NEXT_OPEN',
      exitProfileMode: 'PRODUCTION_FIB',
    },
    primaryCostModel: SHADOW_PRIMARY_COST_MODEL,
    postLossCooldownBars: 2,
    validationTargets: { ...DEFAULT_VALIDATION_TARGETS },
    historicalReference: null,
  },

  OBS_REGIME_RANGE_V1: {
    id: 'OBS_REGIME_RANGE_V1',
    label: 'Observation Only — 1H RANGE_REGIME_V1 in Established RANGING',
    description:
      'Experimental regime observation only (NOT an active candidate): records 1H RANGE_REGIME_V1 signals strictly when EXPERIMENTAL_RANGE_FIX classifies established RANGING. Filters untouched.',
    role: 'EXPERIMENTAL_OBSERVATION',
    executionMode: 'SHADOW_PAPER_ONLY',
    researchNotionalUsd: 1000,
    researchRiskUnitR: 1.0,
    timeframe: '1h',
    directionTimeframe: '4h',
    macroTimeframe: '1d',
    symbols: [...SHADOW_UNIVERSE_SYMBOLS],
    macroAnchorSymbol: 'BTCUSDT',
    strategies: ['RANGE_REGIME_V1'],
    enforceRegimeMatrix: false,
    requiredCoinRegimes: ['RANGING'],
    experiment: {
      name: 'OBS_REGIME_RANGE_V1',
      regimeParityMode: 'EXPERIMENTAL_RANGE_FIX',
      executionMethod: 'MARKET_NEXT_OPEN',
      exitProfileMode: 'PRODUCTION_FIB',
    },
    primaryCostModel: SHADOW_PRIMARY_COST_MODEL,
    postLossCooldownBars: 2,
    validationTargets: { ...DEFAULT_VALIDATION_TARGETS },
    historicalReference: null,
  },
};

export const ALL_SHADOW_PORTFOLIO_IDS: ShadowPortfolioId[] = [
  'C6_SHADOW',
  'C8_SHADOW',
  'BASELINE_1H_PROD',
  'OBS_REGIME_COIL_COMP',
  'OBS_REGIME_RANGE_V1',
];

export const CANDIDATE_PORTFOLIO_IDS: ShadowPortfolioId[] = ['C6_SHADOW', 'C8_SHADOW'];
export const OBSERVATION_PORTFOLIO_IDS: ShadowPortfolioId[] = ['OBS_REGIME_COIL_COMP', 'OBS_REGIME_RANGE_V1'];
