/**
 * LSR V2 Backtester and Gate Funnel Simulation Engine (Repaired in Phase 3A)
 *
 * Repaired Defects:
 * 1. TP1 partial-profit + BE accounting: tracks exact realized leg fractions (no hardcoded -0.5R loss
 *    when TP1 was already booked and remaining size exits at breakeven).
 * 2. Transaction-cost deductions: deducts configurable entry/exit brokerage + tax, adverse entry/exit
 *    slippage, and 8-hour UTC funding settlements from net pnlR.
 * 3. Context / HTF candle handling: slices supplied contextCandles causally (strictly closed at or
 *    before the current execution bar close time) instead of passing an empty [].
 * 4. Look-ahead & entry-fill realism: signals evaluated strictly on closed candles [0..i]; entries
 *    execute at the NEXT candle's open (candles[i + 1].open) with adverse slippage and gap-through
 *    stop validation.
 * 5. Conservative intrabar exit consistency: worst-case ordering (SL checked before TP when both
 *    lie within the same bar), gap-through stop fills at open when bar gaps past SL, exact TP1/TP2
 *    R calculation, and consistent non-negative MFE/MAE conventions.
 */

import { Candle, evaluateLiquiditySweepReversal } from './liquiditySweepReversal';
import { LsrV2Config, resolveLsrConfig } from './lsr.config';
import { AppSettings } from '../../types';
import { parseTimeframeToMs } from '../candles';
import {
  CostModelConfig,
  TradeExitLeg,
  applyAdverseSlippage,
  computeTradeCostBreakdownR,
  resolveCostModel,
} from '../../backtest/costModel';

export interface LsrBacktestTrade {
  id: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  signalBar: number;
  signalTime: number;
  signalPrice: number;
  entryBar: number;
  entryTime: number;
  /** Actual simulated fill price at next bar open (including entry slippage) */
  entryPrice: number;
  /** Raw next-bar open price prior to slippage */
  rawEntryPrice: number;
  initialStopLossPrice: number;
  stopLossPrice: number;
  tp1Price: number;
  tp2Price: number;
  exitBar?: number;
  exitTime?: number;
  exitPrice?: number;
  exitReason?: 'TP1' | 'TP2' | 'TP1_BE' | 'SL' | 'TIME_STOP' | 'TIMEOUT';
  /** Net P&L in R AFTER fees, slippage, and funding */
  pnlR: number;
  /** Gross P&L in R BEFORE fees, slippage, and funding */
  grossPnlR: number;
  /** Total execution drag (fees + slippage + funding) in R */
  totalCostR: number;
  feeCostR: number;
  slippageCostR: number;
  fundingCostR: number;
  fee_share_of_R: number;
  /** Non-negative Maximum Favorable Excursion in R (>= 0) */
  mfeR: number;
  /** Non-negative Maximum Adverse Excursion in R (>= 0) */
  maeR: number;
  barsHeld: number;
  partialTp1Taken: boolean;
  legs: TradeExitLeg[];
  preset: string;
  configVersion: string;
  poolType: string;
  poolScore: number;
  locationPercentile: number;
  entryMode: string;
}

export interface LsrGateFunnel {
  TOTAL_EVALUATED: number;
  LOCATION_REJECT: number;
  POOL_QUALITY_LOW: number;
  NO_ROOM_FOR_RR: number;
  FEE_FLOOR: number;
  VOLUME_REJECT: number;
  STAR_SHAPE_REJECT: number;
  SWEEP_DEPTH_REJECT: number;
  REACCEPTANCE_REJECT: number;
  WAITING_FOR_CONFIRMATION: number;
  GAP_INVALIDATED: number;
  TOTAL_PASSED: number;
  TIME_STOP_EXITS: number;
}

export interface LsrBacktestResult {
  trades: LsrBacktestTrade[];
  totalTrades: number;
  wins: number;
  losses: number;
  timeStops: number;
  winRatePct: number;
  grossProfitR: number;
  totalCostR: number;
  netProfitR: number;
  expectancyR: number;
  maxDrawdownR: number;
  profitFactor: number;
  costModel: CostModelConfig;
  gateFunnel: LsrGateFunnel;
}

export interface LsrBacktestOptions {
  costModel?: Partial<CostModelConfig>;
  executionTimeframe?: string;
  contextTimeframe?: string;
  /** Fraction of original position closed at TP1 (defaults to cfg or 0.40) */
  tp1CloseFraction?: number;
  /** Optional raw AppSettings overrides for isolated testing */
  settingsOverrides?: Partial<AppSettings>;
}

interface PendingLsrEntry {
  signalBar: number;
  signalTime: number;
  signalPrice: number;
  setupId: string;
  direction: 'LONG' | 'SHORT';
  stopLossPrice: number;
  tp1Price: number;
  tp2Price: number;
  poolType: string;
  poolScore: number;
  locationPercentile: number;
}

function normalizeMs(ts: number): number {
  return ts > 1e11 ? ts : ts * 1000;
}

/**
 * Causally filters higher-timeframe/context candles to only those STRICTLY CLOSED
 * at or before `asOfCloseTimeMs`. Prevents any future-bar leakage from HTF arrays.
 */
export function sliceCausalContextCandles(
  contextCandles: Candle[],
  asOfCloseTimeMs: number,
  contextTfMs: number
): Candle[] {
  if (!contextCandles || contextCandles.length === 0) return [];
  const out: Candle[] = [];
  for (let i = 0; i < contextCandles.length; i++) {
    const c = contextCandles[i];
    const closeMs = normalizeMs(c.time) + contextTfMs;
    if (closeMs <= asOfCloseTimeMs) {
      out.push(c);
    } else {
      break;
    }
  }
  return out;
}

/**
 * Runs a deterministic, zero-look-ahead, next-bar-open backtest for LSR V2 on historical candles.
 */
export function runLsrBacktest(
  candles: Candle[],
  config: LsrV2Config,
  symbol: string = 'BTCUSDT',
  contextCandles: Candle[] = [],
  options: LsrBacktestOptions = {}
): LsrBacktestResult {
  const cfg = resolveLsrConfig({ lsrV2Config: config });
  const execTf = options.executionTimeframe || cfg.executionTimeframe || '15m';
  const ctxTf = options.contextTimeframe || cfg.contextTimeframe || '1H';
  const execTfMs = parseTimeframeToMs(execTf);
  const ctxTfMs = parseTimeframeToMs(ctxTf);

  // Respect config.feeFloor if no explicit costModel fee override was supplied
  const derivedCostModel = resolveCostModel({
    ...(options.costModel || {}),
  });

  const appSettings: AppSettings = {
    ...(options.settingsOverrides || {}),
    lsrExecutionTimeframe: execTf,
    lsrContextTimeframe: ctxTf,
    takerFeePct: derivedCostModel.takerFeePct,
    gstPct: derivedCostModel.gstPct,
    slippageBps: derivedCostModel.entrySlippageBps,
    lsrV2Config: cfg,
    symbol,
  } as any;

  const funnel: LsrGateFunnel = {
    TOTAL_EVALUATED: 0,
    LOCATION_REJECT: 0,
    POOL_QUALITY_LOW: 0,
    NO_ROOM_FOR_RR: 0,
    FEE_FLOOR: 0,
    VOLUME_REJECT: 0,
    STAR_SHAPE_REJECT: 0,
    SWEEP_DEPTH_REJECT: 0,
    REACCEPTANCE_REJECT: 0,
    WAITING_FOR_CONFIRMATION: 0,
    GAP_INVALIDATED: 0,
    TOTAL_PASSED: 0,
    TIME_STOP_EXITS: 0,
  };

  const trades: LsrBacktestTrade[] = [];
  const minCandles = Math.max(50, cfg.structureLookback + 10);
  if (!candles || candles.length < minCandles + 1) {
    return {
      trades: [],
      totalTrades: 0,
      wins: 0,
      losses: 0,
      timeStops: 0,
      winRatePct: 0,
      grossProfitR: 0,
      totalCostR: 0,
      netProfitR: 0,
      expectancyR: 0,
      maxDrawdownR: 0,
      profitFactor: 0,
      costModel: derivedCostModel,
      gateFunnel: funnel,
    };
  }

  const tp1Fraction = Math.max(
    0.05,
    Math.min(0.95, options.tp1CloseFraction ?? (cfg.partialTp1Enabled ? 0.40 : 0))
  );

  let pendingEntry: PendingLsrEntry | null = null;
  let activeTrade: LsrBacktestTrade | null = null;
  let remainingFraction = 1.0;
  let closedBestProgressR = -Infinity;

  const finalizeTrade = (trade: LsrBacktestTrade, exitBar: number, exitTime: number, finalReason: LsrBacktestTrade['exitReason']) => {
    const breakdown = computeTradeCostBreakdownR({
      direction: trade.direction,
      rawEntryPrice: trade.rawEntryPrice,
      fillEntryPrice: trade.entryPrice,
      initialStopPrice: trade.initialStopLossPrice,
      entryTimeMs: normalizeMs(trade.entryTime),
      legs: trade.legs,
      costModel: derivedCostModel,
    });

    const lastLeg = trade.legs[trade.legs.length - 1];
    trade.exitBar = exitBar;
    trade.exitTime = exitTime;
    trade.exitPrice = lastLeg?.fillExitPrice ?? trade.entryPrice;
    trade.exitReason = finalReason;
    trade.grossPnlR = breakdown.rawGrossPnlR;
    trade.feeCostR = breakdown.totalFeeR;
    trade.slippageCostR = breakdown.slippageCostR;
    trade.fundingCostR = breakdown.fundingCostR;
    trade.totalCostR = breakdown.totalCostR;
    trade.pnlR = breakdown.netPnlR;
    trade.fee_share_of_R = breakdown.feeShareOf1R;

    trades.push(trade);
  };

  // Candle-by-candle causal simulation on strictly closed bars
  for (let barIdx = minCandles; barIdx < candles.length; barIdx++) {
    const curCandle = candles[barIdx];
    const curCandleCloseMs = normalizeMs(curCandle.time) + execTfMs;

    // 1. Execute Pending Entry at THIS bar's OPEN (next bar after closed-candle signal)
    if (pendingEntry && !activeTrade) {
      const isLong = pendingEntry.direction === 'LONG';
      const rawOpen = curCandle.open;

      // Reject if open gapped through or onto the stop loss (impossible to enter cleanly)
      const gappedPastSl = isLong ? rawOpen <= pendingEntry.stopLossPrice : rawOpen >= pendingEntry.stopLossPrice;
      const gappedPastTp2 = isLong ? rawOpen >= pendingEntry.tp2Price : rawOpen <= pendingEntry.tp2Price;

      if (gappedPastSl || gappedPastTp2 || !Number.isFinite(rawOpen) || rawOpen <= 0) {
        funnel.GAP_INVALIDATED++;
        pendingEntry = null;
      } else {
        const fillEntry = applyAdverseSlippage(rawOpen, pendingEntry.direction, 'ENTRY', derivedCostModel.entrySlippageBps);
        const risk = Math.abs(rawOpen - pendingEntry.stopLossPrice);
        if (risk <= 0) {
          funnel.GAP_INVALIDATED++;
          pendingEntry = null;
        } else {
          activeTrade = {
            id: pendingEntry.setupId,
            symbol,
            direction: pendingEntry.direction,
            signalBar: pendingEntry.signalBar,
            signalTime: pendingEntry.signalTime,
            signalPrice: pendingEntry.signalPrice,
            entryBar: barIdx,
            entryTime: curCandle.time,
            rawEntryPrice: rawOpen,
            entryPrice: fillEntry,
            initialStopLossPrice: pendingEntry.stopLossPrice,
            stopLossPrice: pendingEntry.stopLossPrice,
            tp1Price: pendingEntry.tp1Price,
            tp2Price: pendingEntry.tp2Price,
            pnlR: 0,
            grossPnlR: 0,
            totalCostR: 0,
            feeCostR: 0,
            slippageCostR: 0,
            fundingCostR: 0,
            fee_share_of_R: 0,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            partialTp1Taken: false,
            legs: [],
            preset: cfg.preset,
            configVersion: cfg.configVersion,
            poolType: pendingEntry.poolType,
            poolScore: pendingEntry.poolScore,
            locationPercentile: pendingEntry.locationPercentile,
            entryMode: cfg.entryMode,
          };
          remainingFraction = 1.0;
          closedBestProgressR = -Infinity;
          pendingEntry = null;
        }
      }
    }

    // 2. Manage Active Trade on current bar [open, high, low, close] using conservative intrabar ordering
    if (activeTrade) {
      activeTrade.barsHeld++;
      const isLong = activeTrade.direction === 'LONG';
      const initialRisk = Math.abs(activeTrade.rawEntryPrice - activeTrade.initialStopLossPrice) || 1;

      // Consistent non-negative MFE / MAE in R (clamped >= 0)
      const barFavorableR = Math.max(
        0,
        isLong
          ? (curCandle.high - activeTrade.rawEntryPrice) / initialRisk
          : (activeTrade.rawEntryPrice - curCandle.low) / initialRisk
      );
      const barAdverseR = Math.max(
        0,
        isLong
          ? (activeTrade.rawEntryPrice - curCandle.low) / initialRisk
          : (curCandle.high - activeTrade.rawEntryPrice) / initialRisk
      );
      activeTrade.mfeR = Math.max(activeTrade.mfeR, barFavorableR);
      activeTrade.maeR = Math.max(activeTrade.maeR, barAdverseR);

      // Conservative intrabar checks: ALWAYS check Stop Loss BEFORE TP if both occur in same bar
      const slHit = isLong
        ? curCandle.low <= activeTrade.stopLossPrice
        : curCandle.high >= activeTrade.stopLossPrice;

      const tp1Hit =
        cfg.partialTp1Enabled &&
        !activeTrade.partialTp1Taken &&
        (isLong ? curCandle.high >= activeTrade.tp1Price : curCandle.low <= activeTrade.tp1Price);

      const tp2Hit = isLong
        ? curCandle.high >= activeTrade.tp2Price
        : curCandle.low <= activeTrade.tp2Price;

      if (slHit) {
        // Conservative gap-through fill: if bar opened beyond SL, fill at bar open
        const rawStopFill = isLong
          ? Math.min(curCandle.open, activeTrade.stopLossPrice)
          : Math.max(curCandle.open, activeTrade.stopLossPrice);
        const fillStopPrice = applyAdverseSlippage(rawStopFill, activeTrade.direction, 'EXIT', derivedCostModel.exitSlippageBps);
        const exitReason: LsrBacktestTrade['exitReason'] = activeTrade.partialTp1Taken ? 'TP1_BE' : 'SL';

        activeTrade.legs.push({
          fraction: remainingFraction,
          rawExitPrice: rawStopFill,
          fillExitPrice: fillStopPrice,
          exitTimeMs: curCandleCloseMs,
          exitBar: barIdx,
          exitReason,
        });
        finalizeTrade(activeTrade, barIdx, curCandle.time, exitReason);
        activeTrade = null;
        remainingFraction = 1.0;
        continue;
      }

      // If TP1 hit on a non-SL bar, book partial TP1 first and ratchet SL to breakeven
      if (tp1Hit && tp1Fraction > 0 && remainingFraction > 0) {
        const legFrac = Math.min(remainingFraction, tp1Fraction);
        const rawTp1Fill = activeTrade.tp1Price;
        const fillTp1 = applyAdverseSlippage(rawTp1Fill, activeTrade.direction, 'EXIT', derivedCostModel.exitSlippageBps);
        activeTrade.legs.push({
          fraction: legFrac,
          rawExitPrice: rawTp1Fill,
          fillExitPrice: fillTp1,
          exitTimeMs: curCandleCloseMs,
          exitBar: barIdx,
          exitReason: 'TP1',
        });
        remainingFraction = Number((remainingFraction - legFrac).toFixed(6));
        activeTrade.partialTp1Taken = true;
        // Move stop to entry breakeven after TP1
        activeTrade.stopLossPrice = activeTrade.rawEntryPrice;
      }

      // If TP2 also reached on this bar, close remaining position at TP2
      if (tp2Hit && remainingFraction > 0) {
        const rawTp2Fill = activeTrade.tp2Price;
        const fillTp2 = applyAdverseSlippage(rawTp2Fill, activeTrade.direction, 'EXIT', derivedCostModel.exitSlippageBps);
        activeTrade.legs.push({
          fraction: remainingFraction,
          rawExitPrice: rawTp2Fill,
          fillExitPrice: fillTp2,
          exitTimeMs: curCandleCloseMs,
          exitBar: barIdx,
          exitReason: 'TP2',
        });
        finalizeTrade(activeTrade, barIdx, curCandle.time, 'TP2');
        activeTrade = null;
        remainingFraction = 1.0;
        continue;
      }

      // Time-stop check on strictly closed bar
      const closedCandleProgressR = isLong
        ? (curCandle.close - activeTrade.rawEntryPrice) / initialRisk
        : (activeTrade.rawEntryPrice - curCandle.close) / initialRisk;
      closedBestProgressR = Math.max(closedBestProgressR, closedCandleProgressR);

      const timeStopFired =
        cfg.timeStop.enabled &&
        activeTrade.barsHeld >= cfg.timeStop.bars &&
        closedBestProgressR < cfg.timeStop.minProgressR;

      if (timeStopFired && remainingFraction > 0) {
        const rawTimeExit = curCandle.close;
        const fillTimeExit = applyAdverseSlippage(rawTimeExit, activeTrade.direction, 'EXIT', derivedCostModel.exitSlippageBps);
        activeTrade.legs.push({
          fraction: remainingFraction,
          rawExitPrice: rawTimeExit,
          fillExitPrice: fillTimeExit,
          exitTimeMs: curCandleCloseMs,
          exitBar: barIdx,
          exitReason: 'TIME_STOP',
        });
        funnel.TIME_STOP_EXITS++;
        finalizeTrade(activeTrade, barIdx, curCandle.time, 'TIME_STOP');
        activeTrade = null;
        remainingFraction = 1.0;
        continue;
      }
    }

    // 3. Scan for New Signals on strictly closed candles [0..barIdx] (only if flat and next bar exists)
    if (!activeTrade && !pendingEntry && barIdx + 1 < candles.length) {
      funnel.TOTAL_EVALUATED++;
      const historicalSlice = candles.slice(0, barIdx + 1);
      const causalContextSlice = sliceCausalContextCandles(contextCandles, curCandleCloseMs, ctxTfMs);
      const signalClosePrice = curCandle.close;

      const signal = evaluateLiquiditySweepReversal(
        historicalSlice,
        causalContextSlice,
        signalClosePrice,
        appSettings
      );

      if (signal) {
        if (signal.finalDecision === 'EXECUTE') {
          funnel.TOTAL_PASSED++;
          const risk = Math.abs(signal.entryPrice - signal.stopLossPrice) || 1;
          pendingEntry = {
            signalBar: barIdx,
            signalTime: curCandle.time,
            signalPrice: signalClosePrice,
            setupId: signal.setupId || `TRADE_${barIdx}`,
            direction: signal.direction,
            stopLossPrice: signal.stopLossPrice,
            tp1Price:
              signal.tp1 ||
              (signal.entryPrice + (signal.direction === 'LONG' ? 1.5 * risk : -1.5 * risk)),
            tp2Price:
              signal.tp2 ||
              (signal.entryPrice + (signal.direction === 'LONG' ? cfg.finalTpR * risk : -cfg.finalTpR * risk)),
            poolType: signal.liquidityType || 'SWING',
            poolScore: signal.liquidityQualityScore || 1,
            locationPercentile: signal.locationPercentile ?? 50,
          };
        } else {
          const reason = signal.exactRejectionReason || '';
          if (reason === 'LOCATION_REJECT' || reason === 'OUTSIDE_EDGE_ZONE') funnel.LOCATION_REJECT++;
          else if (reason === 'POOL_QUALITY_LOW' || reason === 'POOL_WEAK') funnel.POOL_QUALITY_LOW++;
          else if (reason === 'NO_ROOM_FOR_RR' || reason === 'RR_TOO_LOW') funnel.NO_ROOM_FOR_RR++;
          else if (reason === 'FEE_FLOOR' || reason === 'FEES_TOO_HIGH') funnel.FEE_FLOOR++;
          else if (reason === 'VOLUME_REJECT' || reason === 'LOW_VOLUME') funnel.VOLUME_REJECT++;
          else if (reason === 'STAR_SHAPE_REJECT' || reason === 'TRIGGER_INVALID') funnel.STAR_SHAPE_REJECT++;
          else if (reason === 'SWEEP_DEPTH_REJECT' || reason === 'SWEEP_TOO_SHALLOW' || reason === 'SWEEP_TOO_DEEP') funnel.SWEEP_DEPTH_REJECT++;
          else if (reason === 'REACCEPTANCE_REJECT' || reason === 'NO_RECLAIM') funnel.REACCEPTANCE_REJECT++;
          else if (reason === 'WAITING_FOR_CANDLE_CONFIRMATION' || reason === 'NO_ENGULF') funnel.WAITING_FOR_CONFIRMATION++;
        }
      }
    }
  }

  // Statistics on completed trades
  const totalTrades = trades.length;
  const wins = trades.filter(t => t.pnlR > 0).length;
  const losses = trades.filter(t => t.pnlR <= 0).length;
  const timeStops = trades.filter(t => t.exitReason === 'TIME_STOP').length;
  const winRatePct = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const grossProfitR = trades.reduce((sum, t) => sum + t.grossPnlR, 0);
  const totalCostR = trades.reduce((sum, t) => sum + t.totalCostR, 0);
  const netProfitR = trades.reduce((sum, t) => sum + t.pnlR, 0);
  const expectancyR = totalTrades > 0 ? netProfitR / totalTrades : 0;

  let peak = 0;
  let runningR = 0;
  let maxDd = 0;
  for (const t of trades) {
    runningR += t.pnlR;
    if (runningR > peak) peak = runningR;
    const dd = peak - runningR;
    if (dd > maxDd) maxDd = dd;
  }

  const grossWins = trades.filter(t => t.pnlR > 0).reduce((sum, t) => sum + t.pnlR, 0);
  const grossLosses = Math.abs(trades.filter(t => t.pnlR < 0).reduce((sum, t) => sum + t.pnlR, 0));
  const profitFactor = grossLosses > 0 ? grossWins / grossLosses : (grossWins > 0 ? 99 : 0);

  return {
    trades,
    totalTrades,
    wins,
    losses,
    timeStops,
    winRatePct,
    grossProfitR,
    totalCostR,
    netProfitR,
    expectancyR,
    maxDrawdownR: maxDd,
    profitFactor,
    costModel: derivedCostModel,
    gateFunnel: funnel,
  };
}
