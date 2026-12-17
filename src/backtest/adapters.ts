/**
 * Unified Backtesting Strategy & Regime Adapters (Phase 3A / 3B)
 *
 * Reuses production pure strategy & regime functions directly to eliminate drift:
 *  - TREND_PULLBACK           -> src/utils/strategies/trendPullback.ts (evaluateTrendPullback)
 *  - RANGE_REGIME_V1          -> src/utils/strategies/rangeRegimeStrategy.ts (evaluateRangeRegime)
 *  - LIQUIDITY_SWEEP_REVERSAL -> src/utils/strategies/liquiditySweepReversal.ts (evaluateLiquiditySweepReversal)
 *  - COIL_BREAKOUT            -> src/utils/strategies/coilBreakout.ts (evaluateCoilBreakout)
 *  - VCB                      -> src/utils/strategies/vcbStrategy.ts (evaluateVcbStrategy)
 *  - Regime Engine            -> src/utils/regimeEngine.ts (classifyRegimeVoteProbabilities, etc.)
 *
 * Production Parity & Documented Adapter Differences (Phase 3B Part 1.1):
 *  1. Regime Parity Variants:
 *     - 'PRODUCTION_EXACT' (default): preserves classifyRegimeVoteProbabilities() exact argmax tie-break
 *       where COMPRESSION beats RANGE when ADX/ER/EMA votes tie (even if BBW/ATR are not compressed).
 *     - 'EXPERIMENTAL_RANGE_FIX': isolated research variant requiring bbwPercentile <= 35 || atrPercentile <= 35
 *       to classify COMPRESSION, otherwise returning RANGING.
 *  2. DELTA_CLIMAX Adapter:
 *     - Production DELTA_CLIMAX is inline in server/services/AutoTrader.ts:5132-5211 and coupled to runtime
 *       state, Firestore, and ExecutionAnalyticsService. evaluateDeltaClimaxAdapter() mirrors the exact math
 *       (EMA20, ATR14, 20-bar volume SMA, wick ratio >= 0.45, volume spike >= 2.2x, overextension >= 1.5 ATR,
 *       SL = extreme +/- 0.2*ATR, TP1 = EMA20, TP3 = 2.5R) as a pure function.
 */

import { Candle } from '../utils/strategies/liquiditySweepReversal';
import { evaluateTrendPullback } from '../utils/strategies/trendPullback';
import { evaluateRangeRegime } from '../utils/strategies/rangeRegimeStrategy';
import { evaluateLiquiditySweepReversal } from '../utils/strategies/liquiditySweepReversal';
import { Habitat, Mode, REGIME_MAP } from '../utils/strategies/lsr.config';
import { evaluateCoilBreakout } from '../utils/strategies/coilBreakout';
import { evaluateVcbStrategy } from '../utils/strategies/vcbStrategy';
import { calculateATR, calculateEMA, calculateSMA } from '../utils/indicators';
import {
  calcAdx,
  calcAtr,
  calcBollingerBandwidthSeries,
  calcEma,
  calcEfficiencyRatio,
  calcPercentile,
  classifyRegimeVoteProbabilities,
  evaluateEmaAlignment,
} from '../utils/regimeEngine';
import { parseTimeframeToMs } from '../utils/candles';
import { AppSettings } from '../types';

export type ActiveStrategyId =
  | 'TREND_PULLBACK'
  | 'RANGE_REGIME_V1'
  | 'LIQUIDITY_SWEEP_REVERSAL'
  | 'COIL_BREAKOUT'
  | 'VCB'
  | 'DELTA_CLIMAX';

export const ALL_ACTIVE_STRATEGIES: ActiveStrategyId[] = [
  'TREND_PULLBACK',
  'RANGE_REGIME_V1',
  'LIQUIDITY_SWEEP_REVERSAL',
  'COIL_BREAKOUT',
  'VCB',
  'DELTA_CLIMAX',
];

export type MacroColor = 'GREEN' | 'AMBER' | 'RED';
export type RegimeParityMode = 'PRODUCTION_EXACT' | 'EXPERIMENTAL_RANGE_FIX';
export type ExecutionMethod = 'MARKET_NEXT_OPEN' | 'LIMIT_RETEST' | 'CONDITIONAL_BREAKOUT';
export type ExitProfileMode =
  | 'PRODUCTION_FIB'
  | 'STRATEGY_SPECIFIC_FIB'
  | 'TIGHT_PROFIT_LOCK'
  | 'EARLY_PROGRESSIVE_LOCK'
  | 'PARTIAL_50_AT_1_5R'
  | 'PARTIAL_35_AT_1_2R'
  | 'RANGE_STRUCTURAL_EXITS'
  | 'TREND_RUNNER_EXITS'
  | 'EARLIER_STAGNATION';

export interface RegimeSnapshot {
  regime: string;
  macroColor: MacroColor;
  confidence: number;
  directionBias: 'LONG' | 'SHORT' | 'NEUTRAL';
  adx14: number;
  er20: number;
  bbwPercentile: number;
  atrPct: number;
  isTradable: boolean;
}

export interface UnifiedSignalCandidate {
  strategy: ActiveStrategyId;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  score: number;
  atr: number;
  signalPrice: number;
  signalBarHigh?: number;
  signalBarLow?: number;
  sl: number;
  tp1: number;
  tp2: number;
  tp3: number;
  structuralRR: number;
  marketRegimeLabel: string;
  reason: string;
  signalBarTimeSec: number;
  tradeQuality: 'High' | 'Medium' | 'Low';
  qualityScore: number;
}

export interface ExperimentOverlayConfig {
  name: string;
  /** Part 1.1: Preserve production COMPRESSION/RANGE argmax tie-break vs isolated experimental fix */
  regimeParityMode?: RegimeParityMode;
  /** Restrict specific strategies when macroColor === 'AMBER' */
  amberBlockedStrategies?: ActiveStrategyId[];
  /** Block ALL strategies in AMBER except mean-reversion */
  amberMeanReversionOnly?: boolean;
  /** Require HTF direction TF + optional BTC directional alignment for directional strategies */
  htfDirectionalAlignment?: 'OFF' | 'COIN_HTF_ONLY' | 'COIN_AND_BTC_HTF';
  /** Part 2 Config C: Require strict BOTH direction TF (1H/4H) AND macro TF (4H/1D) EMA20/EMA50 alignment */
  htfMacroAlignment?: 'OFF' | 'DIRECTION_AND_MACRO';
  /** Part 2 Config D: Require non-chasing structural pullback / retest location at entry */
  requireStructuralPullback?: boolean;
  /** Part 3: Entry execution method */
  executionMethod?: ExecutionMethod;
  /** LIMIT_RETEST: retest offset into favorable entry in R multiples (default 0.25R) */
  limitRetestOffsetR?: number;
  /** LIMIT_RETEST: bars to wait before cancelling unfilled limit order (default 3) */
  limitRetestTtlBars?: number;
  /** LIMIT_RETEST: partial fill fraction when bar touches limit without strictly piercing it (default 0.5) */
  limitTouchOnlyFillRatio?: number;
  /** CONDITIONAL_BREAKOUT: bars to wait for break of signal candle extreme (default 2) */
  conditionalBreakoutTtlBars?: number;
  /** Enforce maximum round-trip fee as a fraction of 1R (e.g. 0.15 = 15%, 0.12 = 12%) */
  maxFeeTo1RRatio?: number | null;
  /** Override LSR minRR */
  lsrMinRewardRisk?: number;
  /** Override LSR location edge zone % */
  lsrEdgeZonePct?: number;
  /** Override LSR preset mode */
  lsrMode?: Mode;
  /** Enable stricter price-action confirmation overlay on COIL_BREAKOUT */
  coilStrictConfirmation?: boolean;
  /** Isolated VCB research relaxation to diagnose starvation on 15m/1h */
  vcbResearchRelaxed?: boolean;
  /** Override DELTA_CLIMAX confirmation requirements (HTF exhaustion + 2-candle confirmation) */
  deltaClimaxStrictConfirmation?: boolean;
  /** Trade quality scorer mode */
  tradeQualityScorerMode?: 'PRODUCTION' | 'STRUCTURAL_CALIBRATED';
  /** Block trades classified as Low quality */
  blockLowQuality?: boolean;
  /** Part 5: Exit management profile */
  exitProfileMode?: ExitProfileMode;
  /** Earlier stagnation exit settings */
  stagnationExitBars?: number | null;
  stagnationMinProgressR?: number;
  /** Optional max stop distance % override for 1H research (default uses settings.maxStopDistancePct) */
  maxStopDistancePctOverride?: number;
}

export function toMs(ts: number): number {
  return ts > 1e11 ? ts : ts * 1000;
}

export function toSec(ts: number): number {
  return ts > 1e11 ? Math.floor(ts / 1000) : Math.floor(ts);
}

/**
 * Strictly causal candle slice: returns only candles whose close time (`openMs + tfMs`)
 * is `<= asOfCloseMs`. Uses binary search for O(log N) speed across multi-month replays.
 */
export function sliceClosedCandles(
  candles: Candle[],
  asOfCloseMs: number,
  timeframe: string,
  maxLookback: number = 0
): Candle[] {
  if (!candles || candles.length === 0) return [];
  const tfMs = parseTimeframeToMs(timeframe);
  let lo = 0;
  let hi = candles.length - 1;
  let lastValid = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const closeMs = toMs(candles[mid].time) + tfMs;
    if (closeMs <= asOfCloseMs) {
      lastValid = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (lastValid < 0) return [];
  const start = maxLookback > 0 ? Math.max(0, lastValid + 1 - maxLookback) : 0;
  return candles.slice(start, lastValid + 1);
}

/**
 * Computes a causal RegimeSnapshot from strictly closed candles using production regimeEngine.ts math.
 *
 * parityMode:
 * - 'PRODUCTION_EXACT' (default): preserves classifyRegimeVoteProbabilities() exact argmax output
 *   where COMPRESSION wins ties against RANGE.
 * - 'EXPERIMENTAL_RANGE_FIX': isolated research variant that only labels COMPRESSION when
 *   bbwPercentile <= 35 || atrPercentile <= 35, otherwise RANGING.
 */
export function computeCausalRegimeSnapshot(
  candles: Candle[],
  settings?: Partial<AppSettings>,
  parityMode: RegimeParityMode = 'PRODUCTION_EXACT'
): RegimeSnapshot {
  if (!candles || candles.length < 35) {
    return {
      regime: 'UNCLEAR',
      macroColor: 'AMBER',
      confidence: 40,
      directionBias: 'NEUTRAL',
      adx14: 15,
      er20: 0.2,
      bbwPercentile: 50,
      atrPct: 0.5,
      isTradable: false,
    };
  }

  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const closes = candles.map(c => c.close);
  const lastClose = closes[closes.length - 1] || 1;

  const adxSeries = calcAdx(highs, lows, closes, 14);
  const atrSeries = calcAtr(highs, lows, closes, 14);
  const bbwSeries = calcBollingerBandwidthSeries(closes, 20, 2);

  const adx14 = adxSeries[adxSeries.length - 1] || 15;
  const atr14 = atrSeries[atrSeries.length - 1] || lastClose * 0.005;
  const atrPct = lastClose > 0 ? (atr14 / lastClose) * 100 : 0.5;
  const atrPctSeries = atrSeries.map((a, idx) => {
    const c = closes[idx] || lastClose || 1;
    return c > 0 ? (a / c) * 100 : 0.5;
  });
  const atrPercentile = calcPercentile(atrPct, atrPctSeries.slice(-100));
  const er20 = calcEfficiencyRatio(closes, 20);
  const curBbw = bbwSeries[bbwSeries.length - 1] || 0.03;
  const bbwPercentile = calcPercentile(curBbw, bbwSeries.slice(-100));

  const ema50 = calcEma(closes, 50);
  const alignmentRes = evaluateEmaAlignment(closes, lastClose);

  const vote = classifyRegimeVoteProbabilities(
    adx14,
    er20,
    bbwPercentile,
    atrPercentile,
    alignmentRes.alignment,
    settings
  );

  let regime: string = 'UNCLEAR';
  let directionBias: 'LONG' | 'SHORT' | 'NEUTRAL' = 'NEUTRAL';
  const lastEma50 = ema50[ema50.length - 1] || lastClose;

  if (alignmentRes.alignment === 'STACKED_BULLISH' || vote.extendedRegime === 'TREND_UP') directionBias = 'LONG';
  else if (alignmentRes.alignment === 'STACKED_BEARISH' || vote.extendedRegime === 'TREND_DOWN') directionBias = 'SHORT';
  else if (lastClose > lastEma50) directionBias = 'LONG';
  else if (lastClose < lastEma50) directionBias = 'SHORT';

  const distFromEma50Atr = atr14 > 0 ? (lastClose - lastEma50) / atr14 : 0;
  const isExhaustionUp = distFromEma50Atr >= 2.5 && adx14 >= 22;
  const isExhaustionDown = distFromEma50Atr <= -2.5 && adx14 >= 22;

  if (atrPct > 3.5) {
    regime = 'PANIC';
  } else if (atrPct < 0.08) {
    regime = 'DEAD_VOLUME';
  } else if (isExhaustionUp) {
    regime = 'EXHAUSTION_UP';
  } else if (isExhaustionDown) {
    regime = 'EXHAUSTION_DOWN';
  } else if (vote.primaryRegime === 'COMPRESSION') {
    if (parityMode === 'EXPERIMENTAL_RANGE_FIX') {
      const isTrulyCompressed = bbwPercentile <= 35 || atrPercentile <= 35;
      regime = isTrulyCompressed ? 'COMPRESSION' : 'RANGING';
    } else {
      // Exact production vote argmax behavior (src/utils/regimeEngine.ts:599-613)
      regime = 'COMPRESSION';
    }
  } else if (vote.primaryRegime === 'RANGE') {
    regime = 'RANGING';
  } else if (vote.primaryRegime === 'TREND') {
    regime = vote.extendedRegime === 'TREND_DOWN' || directionBias === 'SHORT' ? 'TRENDING_DOWN' : 'TRENDING_UP';
  } else if (vote.primaryRegime === 'EXPANSION') {
    regime = directionBias === 'SHORT' ? 'BREAKOUT_DOWN' : 'BREAKOUT_UP';
  } else {
    regime = 'TRANSITION';
  }

  const topProb = Number(vote.probabilities[vote.extendedRegime] ?? 0.4);
  const confidencePct = Math.round(Math.max(0, Math.min(100, topProb * 100)));

  let macroColor: MacroColor = 'AMBER';
  if (regime === 'PANIC' || regime === 'DEAD_VOLUME') {
    macroColor = 'RED';
  } else if (
    confidencePct >= 55 &&
    ['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT_UP', 'BREAKOUT_DOWN', 'COMPRESSION'].includes(regime)
  ) {
    macroColor = 'GREEN';
  }

  return {
    regime,
    macroColor,
    confidence: confidencePct,
    directionBias,
    adx14: Number(adx14.toFixed(2)),
    er20: Number(er20.toFixed(3)),
    bbwPercentile: Number(bbwPercentile.toFixed(1)),
    atrPct: Number(atrPct.toFixed(3)),
    isTradable: macroColor !== 'RED',
  };
}

/**
 * Pure adapter faithfully mirroring AutoTrader.ts:5132-5211 DELTA_CLIMAX logic.
 * Supports optional isolated experimental strictConfirmation (2-candle close confirm + HTF trend veto).
 */
export function evaluateDeltaClimaxAdapter(
  closedBars: Candle[],
  htfBars: Candle[],
  settings: Partial<AppSettings>,
  strictConfirmation: boolean = false
): {
  direction: 'LONG' | 'SHORT';
  score: number;
  atr: number;
  sl: number;
  tp1: number;
  tp2: number;
  tp3: number;
  reason: string;
  signalTime: number;
} | null {
  if (!closedBars || closedBars.length < 35) return null;

  const crAtrPeriod = settings.crAtrPeriod || 14;
  const crEmaPeriod = settings.crEmaBaseline || settings.crEmaFast || 20;
  const crVolSpikeMult = settings.crVolumeSpikeMultiplier || 2.2;
  const crMinWickRatio =
    settings.crMinRejectionWickRatio !== undefined && settings.crMinRejectionWickRatio <= 1
      ? settings.crMinRejectionWickRatio
      : settings.crMinRejectionWickRatio
        ? settings.crMinRejectionWickRatio / 100
        : 0.45;
  const crMinOverextension = settings.crMinOverextensionAtr || 1.5;
  const crStopDistanceAtr = settings.crMinStopDistanceAtr || 0.2;
  const crMinRR = settings.crMinRewardRisk || settings.minRRRatio || 2.5;

  const closes = closedBars.map(k => k.close);
  const highs = closedBars.map(k => k.high);
  const lows = closedBars.map(k => k.low);
  const volumes = closedBars.map(k => k.volume || 0);
  const atrs = calculateATR(highs, lows, closes, crAtrPeriod);
  const emaSeries = calculateEMA(closes, crEmaPeriod);
  const volSmas = calculateSMA(volumes, 20);

  const climaxIdx = strictConfirmation ? closedBars.length - 2 : closedBars.length - 1;
  if (climaxIdx < 20) return null;

  const climaxBar = closedBars[climaxIdx];
  const confirmBar = closedBars[closedBars.length - 1];
  const currentPrice = confirmBar.close;

  const curAtr = atrs[climaxIdx] || climaxBar.close * 0.01;
  const curEma = emaSeries[climaxIdx] || climaxBar.close;
  const curVolSma = volSmas[climaxIdx] || 1;
  const candleRange = climaxBar.high - climaxBar.low;
  if (candleRange <= 0 || curVolSma <= 0) return null;

  const isVolSpike = (climaxBar.volume || 0) >= curVolSma * crVolSpikeMult;
  if (!isVolSpike) return null;

  const lowerWick = Math.min(climaxBar.open, climaxBar.close) - climaxBar.low;
  const upperWick = climaxBar.high - Math.max(climaxBar.open, climaxBar.close);
  const lowerWickRatio = lowerWick / candleRange;
  const upperWickRatio = upperWick / candleRange;

  let htfAdx = 20;
  if (strictConfirmation && htfBars && htfBars.length >= 25) {
    const hAdx = calcAdx(
      htfBars.map(c => c.high),
      htfBars.map(c => c.low),
      htfBars.map(c => c.close),
      14
    );
    htfAdx = hAdx[hAdx.length - 1] || 20;
  }

  // LONG Climax
  if (climaxBar.close < curEma - curAtr * crMinOverextension && lowerWickRatio >= crMinWickRatio) {
    if (strictConfirmation) {
      const climaxMid = (climaxBar.open + climaxBar.close) / 2;
      const confirmed =
        confirmBar.close > confirmBar.open &&
        confirmBar.close > climaxMid &&
        confirmBar.low >= climaxBar.low &&
        htfAdx <= 38;
      if (!confirmed) return null;
    }
    const sl = climaxBar.low - curAtr * crStopDistanceAtr;
    if (sl >= currentPrice) return null;
    const tp1 = curEma > currentPrice ? curEma : currentPrice + Math.abs(currentPrice - sl) * 1.5;
    const tp3 = currentPrice + Math.abs(currentPrice - sl) * crMinRR;
    return {
      direction: 'LONG',
      score: strictConfirmation ? 84 : 82,
      atr: curAtr,
      sl,
      tp1,
      tp2: (tp1 + tp3) / 2,
      tp3,
      reason: `Delta Climax ${strictConfirmation ? '2-Bar Confirmed' : 'Raw'} Exhaustion Wick (${(lowerWickRatio * 100).toFixed(0)}%, ${((climaxBar.volume || 0) / curVolSma).toFixed(1)}x vol)`,
      signalTime: confirmBar.time,
    };
  }

  // SHORT Climax
  if (climaxBar.close > curEma + curAtr * crMinOverextension && upperWickRatio >= crMinWickRatio) {
    if (strictConfirmation) {
      const climaxMid = (climaxBar.open + climaxBar.close) / 2;
      const confirmed =
        confirmBar.close < confirmBar.open &&
        confirmBar.close < climaxMid &&
        confirmBar.high <= climaxBar.high &&
        htfAdx <= 38;
      if (!confirmed) return null;
    }
    const sl = climaxBar.high + curAtr * crStopDistanceAtr;
    if (sl <= currentPrice) return null;
    const tp1 = curEma < currentPrice ? curEma : currentPrice - Math.abs(currentPrice - sl) * 1.5;
    const tp3 = currentPrice - Math.abs(currentPrice - sl) * crMinRR;
    return {
      direction: 'SHORT',
      score: strictConfirmation ? 84 : 82,
      atr: curAtr,
      sl,
      tp1,
      tp2: (tp1 + tp3) / 2,
      tp3,
      reason: `Delta Climax ${strictConfirmation ? '2-Bar Confirmed' : 'Raw'} Exhaustion Wick (${(upperWickRatio * 100).toFixed(0)}%, ${((climaxBar.volume || 0) / curVolSma).toFixed(1)}x vol)`,
      signalTime: confirmBar.time,
    };
  }

  return null;
}

/**
 * Evaluates a single production strategy on strictly causal closed slices, returning a normalized
 * UnifiedSignalCandidate (or null if rejected/no setup).
 */
export function evaluateStrategyAdapter(params: {
  strategy: ActiveStrategyId;
  symbol: string;
  execCandles: Candle[];
  htf1hCandles: Candle[];
  btcExecCandles: Candle[];
  btc1hCandles: Candle[];
  coinRegime: RegimeSnapshot;
  macroRegime: RegimeSnapshot;
  settings: Partial<AppSettings>;
  feeFloorPct: number;
  experiment?: ExperimentOverlayConfig;
  execTimeframe?: string;
  directionTimeframe?: string;
}): { candidate: UnifiedSignalCandidate | null; rejectReason?: string } {
  const {
    strategy,
    symbol,
    execCandles,
    htf1hCandles,
    btcExecCandles,
    btc1hCandles,
    coinRegime,
    macroRegime,
    settings,
    feeFloorPct,
    experiment,
  } = params;

  const execTf = params.execTimeframe || (settings.timeframe as string) || '15m';
  const dirTf = params.directionTimeframe || (execTf === '1h' ? '4h' : '1h');

  if (!execCandles || execCandles.length < 40) {
    return { candidate: null, rejectReason: 'INSUFFICIENT_CANDLES' };
  }

  const lastBar = execCandles[execCandles.length - 1];
  const currentPrice = lastBar.close;

  const effectiveSettings: any = {
    ...settings,
    timeframe: execTf,
    symbol,
    ...(experiment?.lsrMinRewardRisk !== undefined ? { lsrMinRewardRisk: experiment.lsrMinRewardRisk } : {}),
    ...(experiment?.lsrMode !== undefined ? { lsrPreset: experiment.lsrMode } : {}),
  };

  let raw: {
    direction: 'LONG' | 'SHORT';
    score: number;
    atr: number;
    sl: number;
    tp1: number;
    tp2: number;
    tp3: number;
    marketRegimeLabel: string;
    reason: string;
  } | null = null;
  let rejectReason: string | undefined;

  if (strategy === 'TREND_PULLBACK') {
    const tpSig = evaluateTrendPullback(execCandles, htf1hCandles, currentPrice, {
      ...effectiveSettings,
      timeframe: execTf,
      quoteVolume24h: 100_000_000,
    });
    if (tpSig?.finalDecision === 'EXECUTE') {
      raw = {
        direction: tpSig.direction,
        score: tpSig.score * 10,
        atr: tpSig.atrValue,
        sl: tpSig.stopLossPrice,
        tp1: tpSig.targetPrice,
        tp2: tpSig.tp2 || tpSig.targetPrice,
        tp3: tpSig.tp3 || tpSig.tp2 || tpSig.targetPrice,
        marketRegimeLabel: `Regime: ${tpSig.marketRegime}`,
        reason: tpSig.priceActionPattern || 'TREND_PULLBACK',
      };
    } else {
      rejectReason = tpSig?.exactRejectionReason || tpSig?.status || 'NO_SIGNAL';
    }
  } else if (strategy === 'RANGE_REGIME_V1') {
    const rangeParams = {
      ...((effectiveSettings.rangeRegimeParams || {}) as any),
      executionTF: execTf,
      directionTF: dirTf,
      rangeRequireTwoCandle: effectiveSettings.rangeRequireTwoCandle ?? true,
      takerFeePct: effectiveSettings.takerFeePct ?? 0.05,
      gstPct: effectiveSettings.gstPct ?? 18,
      slippageBps: effectiveSettings.slippageBps ?? 10,
    };

    const barsPer24h = dirTf === '4h' ? 6 : 24;
    const recent24h = htf1hCandles.slice(-barsPer24h);
    const pdh = recent24h.length > 0 ? Math.max(...recent24h.map(c => c.high)) : undefined;
    const pdl = recent24h.length > 0 ? Math.min(...recent24h.map(c => c.low)) : undefined;
    const vwapBars = execTf === '1h' ? 24 : 96;
    let cumVol = 0;
    let cumVp = 0;
    for (const c of execCandles.slice(-vwapBars)) {
      const typ = (c.high + c.low + c.close) / 3;
      cumVol += c.volume || 0;
      cumVp += typ * (c.volume || 0);
    }
    const vwap = cumVol > 0 ? cumVp / cumVol : undefined;

    const rSig = evaluateRangeRegime(symbol, htf1hCandles, execCandles, rangeParams, { pdh, pdl, vwap });
    if (rSig?.finalDecision === 'EXECUTE' && (rSig.direction === 'LONG' || rSig.direction === 'SHORT')) {
      raw = {
        direction: rSig.direction,
        score: rSig.score,
        atr: Number((rSig as any).atrValue || rSig.atrExec || currentPrice * 0.008),
        sl: rSig.stopLossPrice,
        tp1: rSig.tp1 || rSig.targetPrice,
        tp2: rSig.tp2 || rSig.targetPrice,
        tp3: Number((rSig as any).tp3 || rSig.tp2 || rSig.targetPrice),
        marketRegimeLabel: `Range Regime V1 (${rSig.setupType || 'EDGE'})`,
        reason: rSig.reason || 'RANGE_REGIME_V1',
      };
    } else {
      rejectReason = rSig?.rejectCode || rSig?.reason || 'NO_SIGNAL';
    }
  } else if (strategy === 'COIL_BREAKOUT') {
    const cSig = evaluateCoilBreakout(
      execCandles,
      htf1hCandles,
      currentPrice,
      {
        ...effectiveSettings,
        ...((effectiveSettings.coilParams || {}) as any),
        ...((effectiveSettings.vcbParams || {}) as any),
        timeframe: execTf,
        symbol,
      },
      symbol !== 'BTCUSDT' ? btcExecCandles : []
    );
    if (cSig?.finalDecision === 'EXECUTE') {
      let passedStrictCoil = true;
      if (experiment?.coilStrictConfirmation) {
        const range = lastBar.high - lastBar.low;
        const closeLoc =
          range > 0
            ? cSig.direction === 'LONG'
              ? (lastBar.close - lastBar.low) / range
              : (lastBar.high - lastBar.close) / range
            : 0;
        const vols = execCandles.slice(-21, -1).map(c => c.volume || 0);
        const avgVol = vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : 1;
        const relVol = avgVol > 0 ? (lastBar.volume || 0) / avgVol : 1;
        const htfCloses = htf1hCandles.map(c => c.close);
        const htfEma20 = calcEma(htfCloses, 20);
        const htfEma50 = calcEma(htfCloses, 50);
        const htfBull =
          htfEma20.length > 0 && htfEma50.length > 0
            ? htfEma20[htfEma20.length - 1] >= htfEma50[htfEma50.length - 1]
            : true;
        const htfBear =
          htfEma20.length > 0 && htfEma50.length > 0
            ? htfEma20[htfEma20.length - 1] <= htfEma50[htfEma50.length - 1]
            : true;
        const htfOk = cSig.direction === 'LONG' ? htfBull : htfBear;
        if (closeLoc < 0.72 || relVol < 1.5 || !htfOk) {
          passedStrictCoil = false;
          rejectReason = !htfOk
            ? 'EXP_COIL_HTF_MISMATCH'
            : closeLoc < 0.72
              ? 'EXP_COIL_WEAK_CLOSE'
              : 'EXP_COIL_LOW_VOLUME';
        }
      }

      if (passedStrictCoil) {
        const totalReward = Math.abs(cSig.targetPrice - currentPrice);
        const tp1 = cSig.direction === 'LONG' ? currentPrice + totalReward * 0.4 : currentPrice - totalReward * 0.4;
        const tp2 = cSig.direction === 'LONG' ? currentPrice + totalReward * 0.7 : currentPrice - totalReward * 0.7;
        raw = {
          direction: cSig.direction,
          score: cSig.score,
          atr: cSig.atrValue,
          sl: cSig.stopLossPrice,
          tp1,
          tp2,
          tp3: cSig.targetPrice,
          marketRegimeLabel: `Coil Breakout (${cSig.coilRange?.length || 0}b)`,
          reason: cSig.reason || 'COIL_BREAKOUT',
        };
      }
    } else {
      rejectReason = cSig?.displayStatus || 'NO_SIGNAL';
    }
  } else if (strategy === 'VCB') {
    const vcbRelaxedOverrides = experiment?.vcbResearchRelaxed
      ? {
          directionPolicy: 'BOTH',
          allowedRegimes: ['COMPRESSION', 'TREND_PAUSE', 'RANGE_EDGE'],
          squeezePercentileMax: 50,
          baseMinBars: 6,
          baseWidthMinAtr: 0.7,
          baseWidthMaxAtr: 5.0,
          rangeDecayMax: 1.05,
          volumeDryUpMax: 1.05,
          boundaryTouchesMin: 1,
          triggerRangeMult: 1.0,
          triggerCloseLocation: 0.58,
          triggerVolumeMult: 1.1,
          minSetupScore: 50,
          executeMinScore: 55,
          minNetRrTp1: 1.2,
          minNetRrTp2: 2.0,
          minRoomToMajorLevelR: 1.0,
        }
      : {};

    const vcbOverrides: Record<string, any> = {
      ...((effectiveSettings.vcbParams || {}) as any),
      ...vcbRelaxedOverrides,
      executionTf: execTf,
      directionTf: dirTf,
      levelTf: dirTf,
      takerFeePct: effectiveSettings.takerFeePct ?? 0.05,
      gstOnFeePct: effectiveSettings.gstPct ?? 18,
      maxFeeToRiskRatio: Math.max(0.25, (effectiveSettings.maxFeeDragPctOf1R ?? 25) / 100),
      maxSpreadBps: effectiveSettings.layer3MaxSpreadBps ?? 15,
      minQuoteVolume24hUsd: effectiveSettings.min24hVolume ?? 20_000_000,
    };
    const vSig = evaluateVcbStrategy(
      symbol,
      execCandles,
      htf1hCandles,
      htf1hCandles,
      currentPrice,
      vcbOverrides,
      100_000_000,
      2.0,
      symbol !== 'BTCUSDT' ? btc1hCandles : []
    );
    if (vSig?.finalDecision === 'EXECUTE' && (vSig.direction === 'LONG' || vSig.direction === 'SHORT')) {
      raw = {
        direction: vSig.direction,
        score: vSig.score,
        atr: vSig.atrValue,
        sl: vSig.stopLossPrice,
        tp1: vSig.tp1 || vSig.targetPrice,
        tp2: vSig.tp2 || vSig.targetPrice,
        tp3: vSig.tp3 || vSig.tp2 || vSig.targetPrice,
        marketRegimeLabel: `VCB (${vSig.baseInfo?.bars || 8}b)`,
        reason: vSig.reason || 'VCB',
      };
    } else {
      rejectReason = vSig?.rejectCode || vSig?.rejectReason || vSig?.displayStatus || 'NO_SIGNAL';
    }
  } else if (strategy === 'LIQUIDITY_SWEEP_REVERSAL') {
    const mode: Mode = experiment?.lsrMode || (String(effectiveSettings.lsrPreset || 'balanced').toLowerCase() as Mode);
    const lsrV2Override: any = {
      ...((effectiveSettings.lsrV2Config || {}) as any),
      preset: mode === 'strict' ? 'Strict' : mode === 'aggressive' ? 'Aggressive' : 'Balanced',
      ...(experiment?.lsrEdgeZonePct !== undefined
        ? {
            locationGate: {
              ...((effectiveSettings.lsrV2Config?.locationGate || {}) as any),
              enabled: experiment.lsrEdgeZonePct < 100,
              edgePct: experiment.lsrEdgeZonePct,
              rangeTimeframe: effectiveSettings.lsrV2Config?.locationGate?.rangeTimeframe || 'context',
            },
          }
        : {}),
      ...(experiment?.lsrMinRewardRisk !== undefined
        ? { minRR: experiment.lsrMinRewardRisk, minRewardRisk: experiment.lsrMinRewardRisk }
        : {}),
      universe: { maxRank: 100, enforceRank: false },
    };

    const coinHabitat = (REGIME_MAP[coinRegime.regime] || 'range') as Habitat;
    const macroHabitat = (REGIME_MAP[macroRegime.regime] || 'range') as Habitat;
    const lsrContext = {
      macroSnapshot: {
        barsBehind: 0,
        tradable: macroRegime.isTradable,
        habitat: macroHabitat,
        confidence: Math.max(66, macroRegime.confidence),
        bias: (macroRegime.directionBias === 'LONG' ? 'long' : macroRegime.directionBias === 'SHORT' ? 'short' : 'neutral') as any,
        btc: {
          habitat: macroHabitat,
          bias: (macroRegime.directionBias === 'LONG' ? 'long' : macroRegime.directionBias === 'SHORT' ? 'short' : 'neutral') as any,
        },
        eth: { habitat: 'range' as Habitat, bias: 'neutral' as any },
        shock: macroRegime.regime === 'PANIC',
      },
      coinSnapshot: {
        symbol,
        isBtcOrEth: symbol === 'BTCUSDT' || symbol === 'ETHUSDT',
        barsBehind: 0,
        rank: 15,
        spreadBps: 3.0,
        atrPct: coinRegime.atrPct,
        habitat: coinHabitat,
        confidence: Math.max(70, coinRegime.confidence),
        bias: (coinRegime.directionBias === 'LONG' ? 'long' : coinRegime.directionBias === 'SHORT' ? 'short' : 'neutral') as any,
        prevFavorable: true,
        barsAboveEnter: 2,
      },
      feeFloorPct,
      currentSpread: currentPrice * 0.0003,
      spreadBps: 3.0,
      mode,
    };

    const lsrSig = evaluateLiquiditySweepReversal(
      execCandles,
      symbol !== 'BTCUSDT' ? btc1hCandles : [],
      currentPrice,
      {
        ...effectiveSettings,
        lsrExecutionTimeframe: execTf,
        lsrContextTimeframe: dirTf,
        lsrV2Config: lsrV2Override,
        symbol,
      },
      lsrContext
    );

    if (lsrSig?.finalDecision === 'EXECUTE') {
      raw = {
        direction: lsrSig.direction,
        score: lsrSig.score,
        atr: lsrSig.atrValue || currentPrice * 0.008,
        sl: lsrSig.stopLossPrice,
        tp1: lsrSig.tp1 || lsrSig.targetPrice,
        tp2: lsrSig.tp2 || lsrSig.targetPrice,
        tp3: lsrSig.tp3 || lsrSig.tp2 || lsrSig.targetPrice,
        marketRegimeLabel: `LSR v2 (${lsrSig.coinRegime})`,
        reason: lsrSig.candleConfirmationReason || lsrSig.explanation || 'LSR',
      };
    } else {
      rejectReason = lsrSig?.exactRejectionReason || lsrSig?.rejectionReason || 'NO_SIGNAL';
    }
  } else if (strategy === 'DELTA_CLIMAX') {
    const dSig = evaluateDeltaClimaxAdapter(
      execCandles,
      htf1hCandles,
      effectiveSettings,
      Boolean(experiment?.deltaClimaxStrictConfirmation)
    );
    if (dSig) {
      raw = {
        direction: dSig.direction,
        score: dSig.score,
        atr: dSig.atr,
        sl: dSig.sl,
        tp1: dSig.tp1,
        tp2: dSig.tp2,
        tp3: dSig.tp3,
        marketRegimeLabel: 'Exhaustion Climax',
        reason: dSig.reason,
      };
    } else {
      rejectReason = 'NO_CLIMAX_SETUP';
    }
  }

  if (!raw) {
    return { candidate: null, rejectReason };
  }

  // Structural pullback/retest confirmation filter (Phase 3B Config D)
  if (experiment?.requireStructuralPullback) {
    const closes = execCandles.map(c => c.close);
    const ema20Series = calcEma(closes, 20);
    const ema20 = ema20Series[ema20Series.length - 1] || currentPrice;
    const atrVal = raw.atr > 0 ? raw.atr : currentPrice * 0.008;
    const isMeanRev =
      strategy === 'RANGE_REGIME_V1' ||
      strategy === 'LIQUIDITY_SWEEP_REVERSAL' ||
      strategy === 'DELTA_CLIMAX';

    if (!isMeanRev) {
      // Prevent chasing extended moves: entry must be within 1.25 ATR of EMA20 AND bar must show pullback/retest wick or hold
      const distInDirAtr =
        raw.direction === 'LONG' ? (currentPrice - ema20) / atrVal : (ema20 - currentPrice) / atrVal;
      const prevBar = execCandles[execCandles.length - 2];
      const touchedPullbackZone =
        raw.direction === 'LONG'
          ? Math.min(lastBar.low, prevBar?.low ?? lastBar.low) <= ema20 + atrVal * 0.5
          : Math.max(lastBar.high, prevBar?.high ?? lastBar.high) >= ema20 - atrVal * 0.5;
      if (distInDirAtr > 1.25 || !touchedPullbackZone) {
        return {
          candidate: null,
          rejectReason: distInDirAtr > 1.25 ? 'EXP_OVEREXTENDED_NO_PULLBACK' : 'EXP_NO_RETEST_PROXIMITY',
        };
      }
    }
  }

  // Replicate AutoTrader.evaluateSignal SL directionality & structural bounds
  if (!Number.isFinite(raw.sl) || raw.sl <= 0) {
    return { candidate: null, rejectReason: 'INVALID_SL' };
  }
  if (raw.direction === 'LONG' && raw.sl >= currentPrice) {
    return { candidate: null, rejectReason: 'SL_WRONG_SIDE' };
  }
  if (raw.direction === 'SHORT' && raw.sl <= currentPrice) {
    return { candidate: null, rejectReason: 'SL_WRONG_SIDE' };
  }

  const sl = raw.sl;
  const tp1 = raw.tp1;
  const tp2 = raw.tp2;
  const tp3 = raw.tp3;
  const risk = Math.abs(currentPrice - sl);
  const hardMicroStopFloor = currentPrice * 0.0035;
  if (risk < hardMicroStopFloor) {
    return { candidate: null, rejectReason: 'SL_MICRO_FLOOR' };
  }

  const rawMaxStop = experiment?.maxStopDistancePctOverride ?? settings.maxStopDistancePct;
  const maxStopPct =
    rawMaxStop !== undefined
      ? rawMaxStop > 0.5
        ? rawMaxStop / 100
        : rawMaxStop
      : 0.05;
  if (risk > currentPrice * maxStopPct) {
    return { candidate: null, rejectReason: 'SL_TOO_WIDE' };
  }

  const targetPrice = tp3 || tp2 || tp1;
  const reward = targetPrice ? Math.abs(targetPrice - currentPrice) : 0;
  const structuralRR = risk > 0 ? reward / risk : 0;

  let strategyMinRR = 2.0;
  if (strategy === 'RANGE_REGIME_V1') strategyMinRR = 1.5;
  else if (strategy === 'LIQUIDITY_SWEEP_REVERSAL') {
    strategyMinRR = experiment?.lsrMinRewardRisk ?? effectiveSettings.lsrMinRewardRisk ?? 2.0;
  } else if (strategy === 'COIL_BREAKOUT') {
    strategyMinRR = effectiveSettings.coilMinRewardRisk ?? 2.0;
  } else if (strategy === 'DELTA_CLIMAX') {
    strategyMinRR = effectiveSettings.crMinRewardRisk ?? 2.5;
  }
  const minRR =
    effectiveSettings.minRRRatio !== undefined && effectiveSettings.minRRRatio > 0
      ? Math.min(strategyMinRR, effectiveSettings.minRRRatio)
      : strategyMinRR;

  if (structuralRR < minRR) {
    return { candidate: null, rejectReason: `RR_TOO_LOW_${structuralRR.toFixed(2)}` };
  }

  // Quality scoring: Production (AutoTrader.ts:4583-4603) vs Experimental Calibrated Scorer
  let qualityScore = 0;
  if (experiment?.tradeQualityScorerMode === 'STRUCTURAL_CALIBRATED') {
    const stopDistPct = (risk / currentPrice) * 100;
    const allInCostPct = feeFloorPct + 0.20;
    const costShareOf1R = stopDistPct > 0 ? allInCostPct / stopDistPct : 1;
    const alignedWithCoinHtf =
      (raw.direction === 'LONG' && coinRegime.directionBias === 'LONG') ||
      (raw.direction === 'SHORT' && coinRegime.directionBias === 'SHORT');
    const isMeanRev =
      strategy === 'RANGE_REGIME_V1' ||
      strategy === 'LIQUIDITY_SWEEP_REVERSAL' ||
      strategy === 'DELTA_CLIMAX';
    const regimeMatch = isMeanRev
      ? ['RANGING', 'EXHAUSTION_UP', 'EXHAUSTION_DOWN'].includes(coinRegime.regime)
      : alignedWithCoinHtf &&
        ['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT_UP', 'BREAKOUT_DOWN', 'COMPRESSION'].includes(coinRegime.regime);

    if (regimeMatch) qualityScore += 25;
    if (macroRegime.macroColor === 'GREEN') qualityScore += 15;
    if (costShareOf1R <= 0.15) qualityScore += 30;
    else if (costShareOf1R <= 0.22) qualityScore += 18;
    else if (costShareOf1R <= 0.30) qualityScore += 8;
    if (structuralRR >= 2.0 && structuralRR <= 4.5) qualityScore += 15;
    else if (structuralRR > 4.5) qualityScore += 8;
    if (raw.score >= 78) qualityScore += 15;
    else if (raw.score >= 68) qualityScore += 8;
  } else {
    if (coinRegime.confidence >= 75) qualityScore += 30;
    else if (coinRegime.confidence >= 60) qualityScore += 20;
    else if (coinRegime.confidence >= 50) qualityScore += 12;

    if (structuralRR >= 4) qualityScore += 25;
    else if (structuralRR >= 2.5) qualityScore += 20;
    else if (structuralRR >= 1.8) qualityScore += 15;

    if (raw.score >= 82) qualityScore += 25;
    else if (raw.score >= 72) qualityScore += 18;
    else if (raw.score >= 62) qualityScore += 10;

    const p1 = ['TREND_PULLBACK', 'COIL_BREAKOUT', 'VCB'].includes(strategy);
    qualityScore += p1 ? 20 : 12;
  }

  const tradeQuality: 'High' | 'Medium' | 'Low' =
    qualityScore >= 75 ? 'High' : qualityScore >= 50 ? 'Medium' : 'Low';

  return {
    candidate: {
      strategy,
      symbol,
      direction: raw.direction,
      score: raw.score,
      atr: raw.atr > 0 ? raw.atr : currentPrice * 0.008,
      signalPrice: currentPrice,
      signalBarHigh: lastBar.high,
      signalBarLow: lastBar.low,
      sl,
      tp1,
      tp2,
      tp3,
      structuralRR: Number(structuralRR.toFixed(2)),
      marketRegimeLabel: raw.marketRegimeLabel,
      reason: raw.reason,
      signalBarTimeSec: toSec(lastBar.time),
      tradeQuality,
      qualityScore,
    },
  };
}
