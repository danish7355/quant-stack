import { db } from '../firebase.js';
import { collection, query, where, getDocs, doc, updateDoc } from 'firebase/firestore';
import { priceStream } from './PriceStream.js';
import { oms } from './OMS.js';
import { telegramService } from './TelegramService.js';
import { riskManager } from './RiskManager.js';
import { executionAdapter } from './ExecutionAdapter.js';
import { coinDcxSimulator } from './CoinDcxSimulator.js';
import { isQuotaExhausted, safeGetDocs, safeUpdateDoc, readLocalJson, writeLocalJson } from './firestoreSafe.js';
import { calcPositionPnl } from '../../src/utils/pnl.js';
import { calcRoundTripFeePct } from '../../src/utils/regimeEngine.js';
import { buildFibScalingPlan, evaluateFibScalingTrigger, evaluateProgressiveRunnerStop, FibScaleTierState, FibScalingAnchorMode } from '../../src/shared/fibExtensionScaler.js';

export interface MonitoredPosition {
  id: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  entry_price: number;
  current_price: number;
  quantity: number;
  original_quantity?: number;
  leverage: number;
  allocated_balance: number;
  original_allocated?: number;
  tp1: number;
  tp2: number;
  tp3: number;
  tp1ClosePct?: number;
  tp2ClosePct?: number;
  tp3ClosePct?: number;
  tpSource?: string;
  tpMode?: string;
  moveToBeAfterTp1?: boolean;
  sl: number;
  initial_sl?: number;
  earlyBeMoved?: boolean;
  entryAtr?: number;
  compression_high?: number;
  compression_low?: number;
  strategy?: string;
  market_regime?: string;
  strategyRegimeStatus?: 'IN_FAVOR' | 'WAITING' | 'NEUTRAL';
  strategyRegimeFavorable?: boolean;
  strategyRegimeDetails?: string;
  is_auto_regime?: boolean;
  macroColor?: 'GREEN' | 'AMBER' | 'RED';
  regimeConfidence?: number;
  tradeQuality?: string;
  extremeSinceEntry?: number;
  initialTpHit?: boolean;
  tp2Hit?: boolean;
  trailing_stop_active?: number;
  time_open: string;
  status: 'OPEN' | 'CLOSED';
  lifecycleState?: string;
  retestStatus?: string;
  atrValue?: number;
  triggerLevel?: number;
  retestTolerance?: number;
  invalidationLevel?: number;
  retestDetails?: any;
  realized_pnl?: number;
  size_remaining_pct?: number;
  fibScalingEnabled?: boolean;
  fibAnchorMode?: FibScalingAnchorMode;
  fibResolvedAnchor?: 'SWING_IMPULSE' | 'RISK_IMPULSE';
  fibSwingHigh?: number | null;
  fibSwingLow?: number | null;
  fibScalingOverrideTp?: boolean;
  fibAutoLockStopLoss?: boolean;
  fibSlLockBufferPct?: number;
  fibScaleTiers?: FibScaleTierState[];
}

export class PositionMonitor {
  public settings: any = {};
  public onPositionsChanged?: () => void;
  private activePositions: MonitoredPosition[] = [];
  private isProcessing = false;
  private syncInterval: NodeJS.Timeout | null = null;
  private closingSet = new Set<string>();
  private partialClosingSet = new Set<string>();
  private lastExchangeSlSync = new Map<string, { sl: number; ts: number }>();

  constructor() {
    this.init();
  }

  /**
   * Synchronizes tightened stop-loss levels (Early BE, Chandelier, ATR Trailing) to the live exchange
   * so Live mode locks profits and preserves capital identically to Paper mode.
   * Throttled per position (min 0.15% SL improvement or force=true, min 25s interval unless forced).
   */
  private syncStopLossToExchange(pos: MonitoredPosition, newSl: number, tag: string, force = false) {
    if (!executionAdapter.getIsLive() || !newSl || newSl <= 0 || !pos.quantity || pos.quantity <= 0) return;
    const prev = this.lastExchangeSlSync.get(pos.id);
    const now = Date.now();
    if (!force && prev) {
      const pctMove = prev.sl > 0 ? Math.abs(newSl - prev.sl) / prev.sl : 1;
      if (pctMove < 0.0015 || (now - prev.ts) < 25000) return;
    }
    this.lastExchangeSlSync.set(pos.id, { sl: newSl, ts: now });
    const isLong = pos.direction === 'LONG';
    const stopSide = isLong ? 'sell' : 'buy';
    const slOrderId = `${tag}_${pos.id.substring(0, 14)}_${now}`.substring(0, 32);

    (async () => {
      try {
        const openOrders = await executionAdapter.fetchOpenOrders(pos.symbol);
        for (const order of openOrders) {
          const isStopOrder = order.type === 'STOP_MARKET' || order.type === 'STOP' || (order.stopPrice && order.stopPrice > 0);
          if (isStopOrder && (order.symbol === pos.symbol || order.symbol === pos.symbol.replace(/_/g, ''))) {
            await executionAdapter.cancelOrder(pos.symbol, order.orderId || order.id);
          }
        }
        await executionAdapter.createStopMarketOrder(pos.symbol, stopSide, pos.quantity, newSl, slOrderId, pos.leverage);
        console.log(`🛡️ [PositionMonitor] Synced ${tag} live SL on ${pos.symbol} -> $${newSl.toFixed(6)}`);
      } catch (err: any) {
        console.warn(`⚠️ [PositionMonitor] Failed to sync ${tag} stop loss to exchange for ${pos.symbol}:`, err?.message || err);
      }
    })();
  }

  public async init() {
    await this.refreshOpenPositions();

    // Subscribe to real-time price updates (evaluates every tick 24/7)
    priceStream.subscribe((prices) => {
      this.evaluatePositions(prices);
    });

    // Refresh positions from Firestore or local store every 25 seconds to sync state
    if (this.syncInterval) clearInterval(this.syncInterval);
    this.syncInterval = setInterval(() => {
      this.refreshOpenPositions();
    }, 25000);
  }

  public addPosition(pos: MonitoredPosition) {
    const idx = this.activePositions.findIndex(p => p.id === pos.id);
    if (idx >= 0) {
      this.activePositions[idx] = pos;
    } else {
      this.activePositions.push(pos);
    }
    writeLocalJson('positions.json', this.activePositions);
    const totalAllocated = this.activePositions.reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
    riskManager.updateCurrentExposure(totalAllocated);
    try { this.onPositionsChanged?.(); } catch (e) {}
  }

  public removePosition(posId: string) {
    this.activePositions = this.activePositions.filter(p => p.id !== posId);
    this.closingSet.delete(posId);
    this.partialClosingSet.delete(posId);
    this.lastExchangeSlSync.delete(posId);
    writeLocalJson('positions.json', this.activePositions);
    const totalAllocated = this.activePositions.reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
    riskManager.updateCurrentExposure(totalAllocated);
    try { this.onPositionsChanged?.(); } catch (e) {}
  }

  /**
   * Preserves in-memory peak excursion tracking (extremeSinceEntry, mfe, mae) across periodic
   * Firestore/local refreshes so runner profit-locking never loses peak prices.
   */
  private mergePreservedPeaks(nextPositions: MonitoredPosition[]): MonitoredPosition[] {
    if (!this.activePositions || this.activePositions.length === 0) return nextPositions;
    const prevById = new Map(this.activePositions.map(p => [p.id, p]));
    return nextPositions.map(pos => {
      const prev = prevById.get(pos.id);
      if (!prev) return pos;
      const isLong = pos.direction === 'LONG';
      const prevExt = prev.extremeSinceEntry;
      const nextExt = pos.extremeSinceEntry;
      if (typeof prevExt === 'number' && isFinite(prevExt) && prevExt > 0) {
        if (typeof nextExt !== 'number' || !isFinite(nextExt) || nextExt <= 0) {
          pos.extremeSinceEntry = prevExt;
        } else {
          pos.extremeSinceEntry = isLong ? Math.max(prevExt, nextExt) : Math.min(prevExt, nextExt);
        }
      }
      if (typeof (prev as any).mfe === 'number' && ((pos as any).mfe === undefined || (prev as any).mfe > (pos as any).mfe)) {
        (pos as any).mfe = (prev as any).mfe;
      }
      if (typeof (prev as any).mae === 'number' && ((pos as any).mae === undefined || (prev as any).mae > (pos as any).mae)) {
        (pos as any).mae = (prev as any).mae;
      }
      return pos;
    });
  }

  public async refreshOpenPositions() {
    try {
      if (isQuotaExhausted()) {
        const local = readLocalJson<MonitoredPosition[]>('positions.json', []);
        if (local && local.length > 0) {
          this.activePositions = this.mergePreservedPeaks(local.filter(p => p.status === 'OPEN'));
          const totalAllocated = this.activePositions.reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
          riskManager.updateCurrentExposure(totalAllocated);
        }
        try { this.onPositionsChanged?.(); } catch (e) {}
        return;
      }
      const q = query(collection(db, 'positions'), where('status', '==', 'OPEN'));
      const snapshot = await safeGetDocs(q);
      if (snapshot.success && snapshot.docs) {
        this.activePositions = this.mergePreservedPeaks(snapshot.docs.map(doc => doc.data() as MonitoredPosition));
        writeLocalJson('positions.json', this.activePositions);
        const totalAllocated = this.activePositions.reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
        riskManager.updateCurrentExposure(totalAllocated);
        try { this.onPositionsChanged?.(); } catch (e) {}
      } else {
        const local = readLocalJson<MonitoredPosition[]>('positions.json', []);
        if (local && local.length > 0) {
          this.activePositions = this.mergePreservedPeaks(local.filter(p => p.status === 'OPEN'));
          const totalAllocated = this.activePositions.reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
          riskManager.updateCurrentExposure(totalAllocated);
        }
        try { this.onPositionsChanged?.(); } catch (e) {}
      }
    } catch (e) {
      const local = readLocalJson<MonitoredPosition[]>('positions.json', []);
      if (local && local.length > 0) {
        this.activePositions = this.mergePreservedPeaks(local.filter(p => p.status === 'OPEN'));
      }
      console.warn('PositionMonitor: Could not refresh from Firestore, maintained local/in-memory positions.');
      try { this.onPositionsChanged?.(); } catch (e) {}
    }
  }

  private async evaluatePositions(prices: Map<string, number>) {
    if (this.isProcessing || this.activePositions.length === 0) return;
    this.isProcessing = true;

    try {
      for (const pos of this.activePositions) {
        try {
          if (pos.status !== 'OPEN' || this.closingSet.has(pos.id)) continue;

          const currentPrice = prices.get(pos.symbol);
          if (!currentPrice || isNaN(currentPrice) || currentPrice <= 0) continue;

          // Reject extreme single-tick anomalies (> 8% jump within a single tick)
          if (pos.current_price && pos.current_price > 0) {
            const tickJumpPct = Math.abs(currentPrice - pos.current_price) / pos.current_price;
            if (tickJumpPct > 0.08) {
              console.warn(`⚠️ [PositionMonitor] Outlier tick ignored on ${pos.symbol}: price jumped ${(tickJumpPct * 100).toFixed(1)}% in 1 tick ($${pos.current_price} -> $${currentPrice}). Awaiting confirmation.`);
              continue;
            }
          }

          pos.current_price = currentPrice;
          const isLong = pos.direction === 'LONG';
          const now = Date.now();
          const timeOpenMs = new Date(pos.time_open).getTime();
          const minutesOpen = (now - timeOpenMs) / (60 * 1000);
          const tfStr = (this.settings?.timeframe || '15m').toLowerCase();
          let barMinutes = 15;
          if (tfStr.endsWith('m')) barMinutes = parseInt(tfStr, 10) || 15;
          else if (tfStr.endsWith('h')) barMinutes = (parseInt(tfStr, 10) || 1) * 60;
          else if (tfStr.endsWith('d')) barMinutes = (parseInt(tfStr, 10) || 1) * 1440;
          const barsOpen = Math.floor(minutesOpen / Math.max(1, barMinutes));

          // Accurate live INR simulation fee accrual & net unrealized PnL (CoinDCX INR & CoinSwitch INR)
          const isCoinDcxInr = executionAdapter.isInrMarginActive();
          if (isCoinDcxInr) {
            const usdtRate = executionAdapter.getUsdtToInrRate();
            const entryNotionalInr = (pos.quantity || 1) * (pos.entry_price || currentPrice) * usdtRate;
            const accruedFundingInr = coinDcxSimulator.calculateAccruedFundingFee(
              entryNotionalInr,
              pos.direction,
              pos.symbol,
              timeOpenMs
            );
            (pos as any).accumulated_funding_fee = accruedFundingInr;

            const roundTripPct = calcRoundTripFeePct(this.settings || oms.getSettings?.());
            const halfFeeRate = (roundTripPct / 100) / 2; // rate per side as fraction
            const grossPriceDeltaPct = pos.entry_price > 0 ? (isLong ? (currentPrice - pos.entry_price) / pos.entry_price : (pos.entry_price - currentPrice) / pos.entry_price) : 0;
            const grossUnrealizedInr = grossPriceDeltaPct * entryNotionalInr;
            const takerExitFeeInr = (pos.quantity * currentPrice * usdtRate) * halfFeeRate;
            const entryFeeInr = (pos as any).fee_entry || (entryNotionalInr * halfFeeRate);
            const netUnrealizedInr = grossUnrealizedInr - (entryFeeInr + takerExitFeeInr + accruedFundingInr);

            (pos as any).unrealized_profit = Number(netUnrealizedInr.toFixed(2));
            (pos as any).margin_currency = 'INR';
            (pos as any).currency_symbol = '₹';
            if (executionAdapter.getExchangeProvider() === 'COINDCX') {
              (pos as any).coindcx_pair = executionAdapter.toCoinDcxFuturesPair(pos.symbol);
            }
          } else {
          const pnlRes = calcPositionPnl(
            pos.direction,
            pos.entry_price,
            currentPrice,
            pos.allocated_balance || 0,
            pos.leverage || 1,
            oms.getSettings?.()
          );
          (pos as any).unrealized_profit = Number(pnlRes.net.toFixed(2));
        }

        
        // Track MFE (Maximum Favorable Excursion), MAE (Maximum Adverse Excursion), and Peak Price universally
        const initialBaseSl = pos.initial_sl && pos.initial_sl > 0 ? pos.initial_sl : pos.sl;
        const initialRisk = Math.abs(pos.entry_price - (initialBaseSl || (pos.entry_price * (isLong ? 0.985 : 1.015))));
        if (initialRisk > 0) {
          const currentR = isLong ? (currentPrice - pos.entry_price) / initialRisk : (pos.entry_price - currentPrice) / initialRisk;
          if ((pos as any).mfe === undefined || currentR > (pos as any).mfe) {
            (pos as any).mfe = parseFloat(currentR.toFixed(2));
          }
          if ((pos as any).mae === undefined || (-currentR) > (pos as any).mae) {
            (pos as any).mae = parseFloat((-currentR).toFixed(2));
          }
        }
        if (pos.extremeSinceEntry === undefined || !isFinite(pos.extremeSinceEntry) || pos.extremeSinceEntry <= 0) {
          pos.extremeSinceEntry = pos.entry_price;
        }
        if (isLong && currentPrice > pos.extremeSinceEntry) {
          pos.extremeSinceEntry = currentPrice;
        } else if (!isLong && currentPrice < pos.extremeSinceEntry) {
          pos.extremeSinceEntry = currentPrice;
        }

        let exitReason: string | null = null;

        // Model realistic order-book spread for exit fills:
        // Exiting a LONG is a MARKET SELL -> executes at the BID (currentPrice - halfSpread)
        // Exiting a SHORT is a MARKET BUY -> executes at the ASK (currentPrice + halfSpread)
        const halfSpread = currentPrice * 0.0003; // Conservative 3 bps half-spread for liquid futures
        const exitBidPrice = currentPrice - halfSpread;
        const exitAskPrice = currentPrice + halfSpread;
        const exitPrice = isLong ? exitBidPrice : exitAskPrice;

        // 0. Automated Fibonacci Extension Scaling & Dynamic Profit Locking (Universal across all strategies)
        const activeSettings = this.settings && Object.keys(this.settings).length > 0 ? this.settings : (oms.getSettings?.() || {});
        if (activeSettings?.fibScalingEnabled && pos.fibScalingEnabled !== false && (!Array.isArray(pos.fibScaleTiers) || pos.fibScaleTiers.length === 0)) {
          const lazyPlan = buildFibScalingPlan({
            entryPrice: pos.entry_price,
            direction: pos.direction,
            stopLossPrice: pos.initial_sl || pos.sl,
            atr: pos.entryAtr || 0,
            swingHigh: pos.fibSwingHigh ?? undefined,
            swingLow: pos.fibSwingLow ?? undefined,
            settings: activeSettings
          });
          pos.fibScalingEnabled = lazyPlan.enabled;
          pos.fibAnchorMode = lazyPlan.anchorMode;
          pos.fibResolvedAnchor = lazyPlan.resolvedAnchor;
          pos.fibScalingOverrideTp = lazyPlan.overrideTpPartials;
          pos.fibAutoLockStopLoss = lazyPlan.autoLockStopLoss;
          pos.fibSlLockBufferPct = lazyPlan.slLockBufferPct;
          pos.fibScaleTiers = lazyPlan.tiers;
          writeLocalJson('positions.json', this.activePositions);
          safeUpdateDoc(doc(db, 'positions', pos.id), {
            fibScalingEnabled: lazyPlan.enabled,
            fibAnchorMode: lazyPlan.anchorMode,
            fibResolvedAnchor: lazyPlan.resolvedAnchor,
            fibScalingOverrideTp: lazyPlan.overrideTpPartials,
            fibAutoLockStopLoss: lazyPlan.autoLockStopLoss,
            fibSlLockBufferPct: lazyPlan.slLockBufferPct,
            fibScaleTiers: lazyPlan.tiers
          }).catch(() => {});
        }

        const fibHandlesPartials = Boolean(
          pos.fibScalingEnabled &&
          pos.fibScalingOverrideTp !== false &&
          Array.isArray(pos.fibScaleTiers) &&
          pos.fibScaleTiers.some(t => t.enabled)
        );
        const fibHasFullExit = Boolean(
          fibHandlesPartials &&
          pos.fibScaleTiers!.some(t => t.enabled && t.slAction === 'FULL_EXIT')
        );

        if (pos.fibScalingEnabled && Array.isArray(pos.fibScaleTiers) && !this.partialClosingSet.has(pos.id)) {
          const roundTripFeePct = Math.max(calcRoundTripFeePct(activeSettings), 0.16);
          const fibEval = evaluateFibScalingTrigger(pos, exitPrice, roundTripFeePct);
          if (fibEval) {
            const tierLabels = fibEval.triggeredTiers.map(t => `${t.ratio} ($${t.targetPrice})`).join(', ');
            if (fibEval.shouldFullClose) {
              pos.fibScaleTiers = fibEval.updatedTiers;
              exitReason = fibEval.exitReason;
              console.log(`📐 [PositionMonitor] Fibonacci Final Extension hit on ${pos.symbol}: ${tierLabels} -> Closing full remaining position (${fibEval.exitReason}).`);
            } else {
              this.partialClosingSet.add(pos.id);
              pos.fibScaleTiers = fibEval.updatedTiers;
              pos.initialTpHit = true;
              if (fibEval.proposedNewSl !== null) {
                pos.sl = fibEval.proposedNewSl;
                pos.trailing_stop_active = 1;
              }
              writeLocalJson('positions.json', this.activePositions);
              console.log(`📐 [PositionMonitor] Fibonacci Scale-Out triggered on ${pos.symbol}: ${tierLabels} | Closing ${fibEval.closeQty.toFixed(4)} (${(fibEval.closeRatioOfRemaining * 100).toFixed(1)}% of remaining)${fibEval.proposedNewSl ? ` | Locking SL -> $${fibEval.proposedNewSl}` : ''}`);
              oms.partialClosePosition(pos.id, currentPrice, fibEval.closeRatioOfRemaining, fibEval.exitReason, {
                customNewSl: fibEval.proposedNewSl,
                fibScaleTiers: fibEval.updatedTiers,
                closeQtyOverride: fibEval.closeQty,
                lockStopLoss: pos.fibAutoLockStopLoss !== false
              })
                .then(() => this.refreshOpenPositions())
                .catch(err => console.error(`PositionMonitor: Error in Fibonacci partial close on ${pos.symbol}:`, err))
                .finally(() => {
                  this.partialClosingSet.delete(pos.id);
                });
            }
          }
        }

        // 0B. Universal Progressive Runner Profit-Locking & Dynamic ATR Trail (ALL Strategies including TREND_PULLBACK)
        // Bridges the gap between Fib 1.272 (BE) and Fib 2.0/3.0/4.0 so big runners automatically protect unrealized gains
        if (!exitReason && !this.partialClosingSet.has(pos.id)) {
          const runnerRoundTripFeePct = Math.max(calcRoundTripFeePct(activeSettings), 0.16);
          const runnerStop = evaluateProgressiveRunnerStop({
            direction: pos.direction,
            entryPrice: pos.entry_price,
            currentSl: pos.sl || 0,
            initialSl: pos.initial_sl,
            extremePrice: pos.extremeSinceEntry || currentPrice,
            exitPrice,
            entryAtr: pos.entryAtr || pos.atrValue || 0,
            initialTpHit: Boolean(pos.initialTpHit),
            roundTripFeePct: runnerRoundTripFeePct,
            useAtrTrailing: activeSettings?.useAtrTrailingStop !== false,
            customAtrMultiplier: activeSettings?.trailingStopAtrMultiplier
          });
          if (runnerStop) {
            pos.sl = runnerStop.proposedNewSl;
            pos.trailing_stop_active = 1;
            console.log(`🔒 [PositionMonitor] Runner Profit Lock (${runnerStop.reason}) on ${pos.symbol} (${pos.strategy || 'STRATEGY'}): peak +${runnerStop.peakR.toFixed(2)}R -> SL locked at $${runnerStop.proposedNewSl} (+${runnerStop.lockedR.toFixed(2)}R)`);
            safeUpdateDoc(doc(db, 'positions', pos.id), {
              sl: runnerStop.proposedNewSl,
              trailing_stop_active: 1,
              extremeSinceEntry: pos.extremeSinceEntry
            }).catch(() => {});
            writeLocalJson('positions.json', this.activePositions);
            this.syncStopLossToExchange(pos, runnerStop.proposedNewSl, 'RTRL', runnerStop.forceSync);
          }
        }

        // Universal 1:3 & Time-Based Trade Management (Applied to ALL Strategies)
        
        // 1. Time-Based Stall & Time Stop Check
        if (!exitReason) {
          // Absolute time stop in minutes (Item 11)
          if (pos.time_open) {
            const openMs = new Date(pos.time_open).getTime();
            const elapsedMinutes = (now - openMs) / 60000;
            const customScalperMin = Number(this.settings?.multicoinTimeExitMinutes);
            const is15mOrHigher = (this.settings?.timeframe || '15m').toLowerCase() !== '5m';
            const fallbackScalperMin = is15mOrHigher ? 165 : 60;
            const defaultScalperMin = !isNaN(customScalperMin) && customScalperMin > 0
              ? Math.max(is15mOrHigher ? 150 : 45, customScalperMin)
              : fallbackScalperMin;
            const allowedTimeStopMin = (pos as any).timeStopMinutes ?? (
              pos.strategy === 'MULTICOIN_SCALPER_PRO' ? defaultScalperMin : (this.settings?.timeStopMinutes ?? 240)
            );
            // Protect trades that are already in positive profit or have hit TP1: do not force-kill them via TIME_STOP
            const isFavorablePrice = isLong ? exitPrice > pos.entry_price : exitPrice < pos.entry_price;
            const isPosNetProfit = ((pos as any).unrealized_profit !== undefined && (pos as any).unrealized_profit > 0) || Boolean(pos.initialTpHit) || isFavorablePrice;

            // Tiered structural TIME_STOP so healthy swing setups in normal retests are not prematurely market-closed at 4h:
            // - Deeply underwater (>= 0.70R adverse, approaching SL): respect base allowedTimeStopMin (e.g. 240m swing / 165m scalper)
            // - Moderately underwater (0.35R - 0.70R adverse): give 1.5x room (min 360m / 6h) to resolve structurally
            // - Flat / shallow drawdown (< 0.35R adverse): give 2.0x room (min 480m / 8h) so chop doesn't kill valid swings
            const baseSlForTs = pos.initial_sl || pos.sl || 0;
            const initRiskForTs = baseSlForTs > 0 ? Math.abs(pos.entry_price - baseSlForTs) : 0;
            const adverseDist = isLong ? Math.max(0, pos.entry_price - exitPrice) : Math.max(0, exitPrice - pos.entry_price);
            const adverseR = initRiskForTs > 0 ? (adverseDist / initRiskForTs) : 1;
            const effectiveTimeStopMin = adverseR >= 0.70
              ? allowedTimeStopMin
              : adverseR >= 0.35
                ? Math.max(allowedTimeStopMin * 1.5, 360)
                : Math.max(allowedTimeStopMin * 2.0, 480);

            if (effectiveTimeStopMin > 0 && elapsedMinutes >= effectiveTimeStopMin && !isPosNetProfit) {
              exitReason = 'TIME_STOP';
              console.log(`⏱️ [PositionMonitor] Time Stop triggered on ${pos.symbol} (${pos.strategy}) after ${elapsedMinutes.toFixed(1)}m (limit ${effectiveTimeStopMin.toFixed(0)}m, adverse ${adverseR.toFixed(2)}R)`);
            }
          }

          const isTimeExitActive = Boolean(this.settings?.timeBasedExitEnabled);
          // Dedicated stall bars per strategy spec: LSR 6 bars, Range 18 bars, VCB 20 bars
          const strategyStallBars = pos.strategy === 'LIQUIDITY_SWEEP_REVERSAL'
            ? 6
            : (pos.strategy === 'RANGE_REGIME_V1' || pos.strategy === 'RANGE_REGIME')
            ? 18
            : (pos.strategy === 'VOLATILITY_COMPRESSION' || pos.strategy === 'COIL_BREAKOUT')
            ? 20
            : (this.settings?.timeBasedExitCandles || 16);

          const requiredBars = isTimeExitActive
            ? Math.max(strategyStallBars, this.settings?.timeBasedExitCandles || strategyStallBars)
            : strategyStallBars;
          const tp1Hit = pos.initialTpHit || (isLong ? exitPrice >= pos.tp1 : exitPrice <= pos.tp1);
          
          const inProfit = isLong ? currentPrice > pos.entry_price : currentPrice < pos.entry_price;
          const isPositiveProfit = ((pos as any).unrealized_profit !== undefined && (pos as any).unrealized_profit > 0) || inProfit;

          // Do NOT trigger STALL_TIMEOUT if the trade is in positive profit or has not reached dedicated stall bar count
          if (!exitReason && !isPositiveProfit && barsOpen >= requiredBars && !tp1Hit) {
            const entryAtr = pos.entryAtr || (Math.abs(pos.tp1 - pos.entry_price) / 1.5) || (pos.entry_price * 0.015);
            const moveInAtr = Math.abs(currentPrice - pos.entry_price) / entryAtr;
            
            // Stagnant move in loss or flat: exit on stall
            if (moveInAtr < 0.25) {
              exitReason = 'STALL_TIMEOUT';
              console.log(`⏱️ [PositionMonitor] Time/Stall exit triggered on ${pos.symbol} (${pos.strategy}) after ${barsOpen} bars (move: ${moveInAtr.toFixed(2)} ATR)`);
            }
          }
        }
        
        if (pos.strategy === 'VOLATILITY_COMPRESSION') {
          // Initialize extremeSinceEntry if missing
          if (pos.extremeSinceEntry === undefined) pos.extremeSinceEntry = pos.entry_price;
          
          if (isLong) {
            if (currentPrice > pos.extremeSinceEntry) {
              pos.extremeSinceEntry = currentPrice;
            }
          } else {
            if (currentPrice < pos.extremeSinceEntry) {
              pos.extremeSinceEntry = currentPrice;
            }
          }

          const entryAtr = pos.entryAtr || (Math.abs(pos.tp1 - pos.entry_price) / 2.0) || (pos.entry_price * 0.015);

          // Check TP3 (Macro Home Run Target - full exit)
          if (!fibHasFullExit && pos.tp3 && !exitReason) {
            const tp3Reached = isLong ? exitPrice >= pos.tp3 : exitPrice <= pos.tp3;
            if (tp3Reached) {
              exitReason = 'TP3';
              console.log(`🚀 [PositionMonitor] VCB Home Run TP3 reached for ${pos.symbol}! Locking in full macro move.`);
            }
          }

          // Check TP2 (Core Structural Target - 35% scale-out)
          if (!fibHandlesPartials && !pos.tp2Hit && !exitReason && pos.tp2) {
            const tp2Reached = isLong ? exitPrice >= pos.tp2 : exitPrice <= pos.tp2;
            if (tp2Reached) {
              pos.tp2Hit = true;
              console.log(`🎯 [PositionMonitor] VCB TP2 reached for ${pos.symbol}. Securing 35% profit and locking in TP1 as floor stop.`);
              // Lock stop to TP1 level
              pos.sl = isLong ? Math.max(pos.sl || 0, pos.tp1) : Math.min(pos.sl || 999999, pos.tp1);
              oms.partialClosePosition(pos.id, currentPrice, 0.35, 'TP2_35PCT')
                .then(() => this.refreshOpenPositions())
                .catch(err => console.error('PositionMonitor: Error in TP2 partialClosePosition:', err));
            }
          }

          // Check Initial TP1 (25% De-Risk)
          if (!fibHandlesPartials && !pos.initialTpHit && !exitReason) {
            const tpReached = isLong ? exitPrice >= pos.tp1 : exitPrice <= pos.tp1;
            if (tpReached) {
              pos.initialTpHit = true;
              const closePct = this.settings?.vcbInitialTpClosePct ?? 0.25;
              console.log(`🎯 [PositionMonitor] VCB Initial TP1 reached for ${pos.symbol}. Securing ${(closePct * 100).toFixed(0)}% profit.`);
              
              // Move stop to true breakeven (entry price) to let the trade breathe
              pos.sl = isLong ? Math.max(pos.sl || 0, pos.entry_price) : Math.min(pos.sl || 999999, pos.entry_price);

              // Execute 25% partial market close via OMS
              oms.partialClosePosition(pos.id, currentPrice, closePct, 'INITIAL_TP_25PCT')
                .then(() => this.refreshOpenPositions())
                .catch(err => console.error('PositionMonitor: Error in partialClosePosition:', err));
            } else {
              // Stall Check - Relaxed to 20 bars, never abort if in profit
              const stallCheckBar = Math.max(20, this.settings?.vcbStallCheckBar ?? 20);
              if (barsOpen >= stallCheckBar) {
                const inProfit = isLong ? currentPrice > pos.entry_price : currentPrice < pos.entry_price;
                const unrealizedMoveInAtr = isLong 
                  ? (currentPrice - pos.entry_price) / entryAtr 
                  : (pos.entry_price - currentPrice) / entryAtr;
                if (!inProfit && unrealizedMoveInAtr < 0.2) {
                  exitReason = 'STALL_TIMEOUT';
                  console.log(`⏱️ [PositionMonitor] VCB Stall Exit triggered on ${pos.symbol} (${barsOpen} bars, move: ${unrealizedMoveInAtr.toFixed(2)} ATR)`);
                }
              }
            }
          } else if (pos.initialTpHit && !exitReason) {
            // Chandelier Stop Trail - 2.5 * ATR behind extreme peak
            const chandelierAtrMult = this.settings?.vcbChandelierAtrMult ?? 2.5;
            const candidate = isLong 
              ? pos.extremeSinceEntry - chandelierAtrMult * entryAtr
              : pos.extremeSinceEntry + chandelierAtrMult * entryAtr;
            
            const nextSl = isLong ? Math.max(pos.sl || 0, candidate) : Math.min(pos.sl || 999999, candidate);
            if ((isLong && nextSl > (pos.sl || 0)) || (!isLong && nextSl < (pos.sl || 999999))) {
              pos.sl = nextSl;
              pos.trailing_stop_active = 1;
              safeUpdateDoc(doc(db, 'positions', pos.id), { sl: nextSl, trailing_stop_active: 1, extremeSinceEntry: pos.extremeSinceEntry }).catch(() => {});
              writeLocalJson('positions.json', this.activePositions);
              this.syncStopLossToExchange(pos, nextSl, 'CHND');
            }
          }

          // Check if Stop Loss or Chandelier Stop is hit
          if (!exitReason) {
            const stopHit = isLong ? exitPrice <= pos.sl : exitPrice >= pos.sl;
            if (stopHit) {
              exitReason = pos.initialTpHit ? 'CHANDELIER_SL' : 'SL';
            }
          }
        } else if (pos.strategy === 'TREND_PULLBACK') {
          // Dedicated Retest-Aware Trend-Pullback Position Management
          if (pos.extremeSinceEntry === undefined) pos.extremeSinceEntry = pos.entry_price;
          if (pos.lifecycleState === undefined) pos.lifecycleState = 'ENTRY_ACTIVE';
          if (pos.retestStatus === undefined) pos.retestStatus = 'NONE';

          const isLong = pos.direction === 'LONG';
          if (isLong && currentPrice > pos.extremeSinceEntry) pos.extremeSinceEntry = currentPrice;
          if (!isLong && currentPrice < pos.extremeSinceEntry) pos.extremeSinceEntry = currentPrice;

          const entryAtr = pos.entryAtr || (pos.atrValue) || (Math.abs(pos.tp1 - pos.entry_price) / 2.0) || (pos.entry_price * 0.015);
          
          // Track Favorable and Adverse Excursions in price units
          const favorableMove = isLong ? Math.max(0, currentPrice - pos.entry_price) : Math.max(0, pos.entry_price - currentPrice);
          const adverseMove = isLong ? Math.max(0, pos.entry_price - currentPrice) : Math.max(0, currentPrice - pos.entry_price);
          (pos as any).favorableMovePrice = Math.max((pos as any).favorableMovePrice || 0, favorableMove);
          (pos as any).adverseMovePrice = Math.max((pos as any).adverseMovePrice || 0, adverseMove);

          // Retest structural levels
          const triggerLevel = pos.triggerLevel || pos.entry_price;
          const retestToleranceAtr = this.settings?.tpRetestToleranceAtr ?? 0.5;
          const retestTolerance = pos.retestTolerance || (entryAtr * retestToleranceAtr);
          const invalidationLevel = pos.invalidationLevel || (isLong ? (pos.sl + entryAtr * 0.2) : (pos.sl - entryAtr * 0.2));

          // 1. Dynamic Retest Classification
          if (pos.lifecycleState === 'ENTRY_ACTIVE' || pos.lifecycleState === 'RETESTING') {
            const isNearRetestZone = isLong 
              ? (currentPrice <= triggerLevel + (retestTolerance * 0.5) && currentPrice >= invalidationLevel)
              : (currentPrice >= triggerLevel - (retestTolerance * 0.5) && currentPrice <= invalidationLevel);
            
            const isBreakingStructure = isLong 
              ? (currentPrice < invalidationLevel && currentPrice > pos.sl)
              : (currentPrice > invalidationLevel && currentPrice < pos.sl);

            if (isNearRetestZone) {
              pos.lifecycleState = 'RETESTING';
              pos.retestStatus = 'HEALTHY_RETEST';
            } else if (isBreakingStructure) {
              pos.lifecycleState = 'RETESTING';
              pos.retestStatus = 'DANGEROUS_RETEST';
              if (this.settings?.tpDangerousRetestEarlyExit) {
                console.log(`⚠️ [PositionMonitor] Dangerous Retest detected on ${pos.symbol}: price broke invalidation level (${invalidationLevel.toFixed(2)}).`);
              }
            }

            // Check if continuation has confirmed (move beyond entry + 0.5 ATR)
            const continuationConfirmed = isLong 
              ? (currentPrice >= pos.entry_price + (entryAtr * 0.5))
              : (currentPrice <= pos.entry_price - (entryAtr * 0.5));

            if (continuationConfirmed) {
              pos.lifecycleState = 'CONTINUATION_CONFIRMED';
            }
          }

          // 2. Take-Profit Execution
          // TP3 (Final Runner)
          if (!fibHasFullExit && pos.tp3 && !exitReason) {
            const tp3Reached = isLong ? exitPrice >= pos.tp3 : exitPrice <= pos.tp3;
            if (tp3Reached) {
              exitReason = 'TP3';
              console.log(`🚀 [PositionMonitor] Trend-Pullback TP3 reached for ${pos.symbol}! Full structural run completed.`);
            }
          }

          // TP2 (Core Expansion Target - 50% remaining scale-out)
          if (!fibHandlesPartials && pos.tp2 && !pos.tp2Hit && !exitReason) {
            const tp2Reached = isLong ? exitPrice >= pos.tp2 : exitPrice <= pos.tp2;
            if (tp2Reached) {
              pos.tp2Hit = true;
              console.log(`🎯 [PositionMonitor] Trend-Pullback TP2 reached for ${pos.symbol}. Securing partial profits.`);
              pos.sl = isLong ? Math.max(pos.sl || 0, pos.tp1) : Math.min(pos.sl || 999999, pos.tp1);
              oms.partialClosePosition(pos.id, currentPrice, 0.50, 'TP2_PARTIAL')
                .then(() => this.refreshOpenPositions())
                .catch(err => console.error('PositionMonitor: Error in TP2 partial close:', err));
            }
          }

          // TP1 (De-Risking Target - 35% scale-out)
          if (!fibHandlesPartials && pos.tp1 && !pos.initialTpHit && !exitReason) {
            const tp1Reached = isLong ? exitPrice >= pos.tp1 : exitPrice <= pos.tp1;
            if (tp1Reached) {
              pos.initialTpHit = true;
              console.log(`🎯 [PositionMonitor] Trend-Pullback TP1 reached for ${pos.symbol}. De-risking 35% position.`);
              // After TP1, move stop to entry price (breakeven)
              pos.sl = isLong ? Math.max(pos.sl || 0, pos.entry_price) : Math.min(pos.sl || 999999, pos.entry_price);
              oms.partialClosePosition(pos.id, currentPrice, 0.35, 'TP1_PARTIAL')
                .then(() => this.refreshOpenPositions())
                .catch(err => console.error('PositionMonitor: Error in TP1 partial close:', err));
            }
          }

          // 3. Breakeven & Retest Invalidation Protection
          // USER DIRECTIVE: A retest of the entry is not a stop-loss condition.
          // Do not move the stop to breakeven prematurely during normal retests.
          const allowBeDuringRetest = this.settings?.tpAllowBreakevenDuringRetest ?? false;
          if (allowBeDuringRetest && !pos.initialTpHit && pos.lifecycleState === 'CONTINUATION_CONFIRMED') {
            const moveInAtr = favorableMove / entryAtr;
            if (moveInAtr >= 1.5) {
              const nextSl = isLong ? Math.max(pos.sl || 0, pos.entry_price) : Math.min(pos.sl || 999999, pos.entry_price);
              if ((isLong && nextSl > (pos.sl || 0)) || (!isLong && nextSl < (pos.sl || 999999))) {
                pos.sl = nextSl;
                pos.trailing_stop_active = 1;
                safeUpdateDoc(doc(db, 'positions', pos.id), { sl: nextSl, trailing_stop_active: 1 }).catch(() => {});
                writeLocalJson('positions.json', this.activePositions);
                this.syncStopLossToExchange(pos, nextSl, 'TPBE', true);
              }
            }
          }

          // 4. Stop Loss Check
          if (!exitReason) {
            const stopHit = isLong ? exitPrice <= pos.sl : exitPrice >= pos.sl;
            if (stopHit) {
              exitReason = (pos.initialTpHit || pos.trailing_stop_active === 1) ? 'TRAIL_BE' : 'SL';
            }
          }
        } else {
          // Standard / Climax Strategy management
          // Initialize extremeSinceEntry if missing
          if (pos.extremeSinceEntry === undefined) pos.extremeSinceEntry = pos.entry_price;
          const updateExtreme = () => {
             if (isLong && currentPrice > pos.extremeSinceEntry) pos.extremeSinceEntry = currentPrice;
             if (!isLong && currentPrice < pos.extremeSinceEntry) pos.extremeSinceEntry = currentPrice;
          };
          updateExtreme();

          // 0. Early Breakeven Protection (Default: +1.2R)
          // Removes risk once a trade proves +1.2R momentum so mid-winners don't reverse into full -1R losses
          const earlyBeTriggerR = Number(this.settings?.earlyBreakevenAtR ?? 1.2);
          if (earlyBeTriggerR > 0 && !pos.initialTpHit && !pos.earlyBeMoved && pos.moveToBeAfterTp1 !== false && !exitReason) {
            const baseSl = pos.initial_sl || pos.sl;
            const initialRisk = baseSl > 0 ? Math.abs(pos.entry_price - baseSl) : 0;
            const favorableMove = isLong ? (exitPrice - pos.entry_price) : (pos.entry_price - exitPrice);
            if (initialRisk > 0 && favorableMove >= initialRisk * earlyBeTriggerR) {
              const roundTripFeePct = Math.max(calcRoundTripFeePct(this.settings), 0.16);
              const beBuffer = pos.entry_price * (roundTripFeePct / 100);
              const bufferedBe = isLong ? pos.entry_price + beBuffer : pos.entry_price - beBuffer;
              const improvedSl = isLong ? Math.max(pos.sl || 0, bufferedBe) : Math.min(pos.sl || 999999, bufferedBe);
              if ((isLong && improvedSl > (pos.sl || 0)) || (!isLong && improvedSl < (pos.sl || 999999))) {
                pos.sl = improvedSl;
                pos.earlyBeMoved = true;
                pos.trailing_stop_active = 1;
                console.log(`🛡️ [PositionMonitor] Early Breakeven (+${earlyBeTriggerR}R) triggered for ${pos.symbol}: SL moved to fee-buffered BE $${improvedSl.toFixed(6)}`);
                safeUpdateDoc(doc(db, 'positions', pos.id), { sl: improvedSl, earlyBeMoved: true, trailing_stop_active: 1 }).catch(() => {});
                writeLocalJson('positions.json', this.activePositions);
                this.syncStopLossToExchange(pos, improvedSl, 'EBE', true);
              }
            }
          }

          // Check Multi-Target Take Profits (TP1, TP2, TP3)
          // 1. Check Initial TP1 Target (De-Risk & Move to Breakeven)
          const tp1Reached = pos.tp1 && (isLong ? exitPrice >= pos.tp1 : exitPrice <= pos.tp1);
          if (!fibHandlesPartials && tp1Reached && !pos.initialTpHit && !exitReason) {
            pos.initialTpHit = true;
            const closePct1 = Math.max(0.01, Math.min(1.0, (pos.tp1ClosePct ?? 50) / 100));
            console.log(`🎯 [PositionMonitor] TP1 reached for ${pos.symbol} (${pos.strategy || 'STRATEGY'}) at $${currentPrice}. Securing ${(closePct1 * 100).toFixed(0)}% profit.`);
            
            if (pos.moveToBeAfterTp1 !== false) {
              const roundTripFeePct = Math.max(calcRoundTripFeePct(this.settings), 0.16);
              const beBuffer = pos.entry_price * (roundTripFeePct / 100);
              const bufferedBe = isLong ? pos.entry_price + beBuffer : pos.entry_price - beBuffer;
              pos.sl = isLong ? Math.max(pos.sl || 0, bufferedBe) : Math.min(pos.sl || 999999, bufferedBe);
              safeUpdateDoc(doc(db, 'positions', pos.id), { sl: pos.sl, initialTpHit: true }).catch(() => {});
            }
            oms.partialClosePosition(pos.id, currentPrice, closePct1, 'TP1_PARTIAL')
              .then(() => this.refreshOpenPositions())
              .catch(err => console.error('PositionMonitor: Error in TP1 partialClosePosition:', err));
          }

          // 2. Check Core Structural TP2 Target
          const tp2Reached = pos.tp2 && (isLong ? exitPrice >= pos.tp2 : exitPrice <= pos.tp2);
          if (!fibHandlesPartials && tp2Reached && !pos.tp2Hit && !exitReason) {
            pos.tp2Hit = true;
            pos.initialTpHit = true;
            const closePct2 = Math.max(0.01, Math.min(1.0, (pos.tp2ClosePct ?? 30) / 100));
            // Move stop to lock in TP1 (or breakeven if TP1 not set)
            pos.sl = isLong ? Math.max(pos.sl || 0, pos.tp1 || pos.entry_price) : Math.min(pos.sl || 999999, pos.tp1 || pos.entry_price);
            safeUpdateDoc(doc(db, 'positions', pos.id), { sl: pos.sl, tp2Hit: true, initialTpHit: true }).catch(() => {});
            console.log(`🎯 [PositionMonitor] TP2 reached for ${pos.symbol} (${pos.strategy || 'STRATEGY'}) at $${currentPrice}. Securing ${(closePct2 * 100).toFixed(0)}% profit.`);
            oms.partialClosePosition(pos.id, currentPrice, closePct2, 'TP2_PARTIAL')
              .then(() => this.refreshOpenPositions())
              .catch(err => console.error('PositionMonitor: Error in TP2 partialClosePosition:', err));
          }

          const useAtrTrailing = this.settings?.useAtrTrailingStop !== false;
          const trailActivation = this.settings?.trailingStopActivation || 'TP1';
          const chandelierMult = this.settings?.trailingStopAtrMultiplier || ((pos.strategyRegimeStatus === 'IN_FAVOR' || pos.tradeQuality === 'High' || pos.macroColor === 'GREEN') ? 3.0 : 2.0);

          if (isLong) {
            const canTrail = useAtrTrailing && (
              trailActivation === 'TP1' ? (pos.tp1 && exitPrice >= pos.tp1) :
              trailActivation === 'TP2' ? pos.tp2Hit :
              false
            );

            if (canTrail) {
              const entryAtr = pos.entryAtr || (Math.abs(pos.tp1 - pos.entry_price) / 1.5) || (pos.entry_price * 0.015);
              const candidate = pos.extremeSinceEntry - chandelierMult * entryAtr;
              const newSl = Math.max(pos.entry_price, candidate, pos.sl || 0);
              
              if (newSl > (pos.sl || 0)) {
                pos.sl = newSl;
                pos.trailing_stop_active = 1;
                safeUpdateDoc(doc(db, 'positions', pos.id), { sl: newSl, trailing_stop_active: 1, extremeSinceEntry: pos.extremeSinceEntry }).catch(() => {});
                writeLocalJson('positions.json', this.activePositions);
                this.syncStopLossToExchange(pos, newSl, 'TRL');
              }
            }

            if (!fibHasFullExit && pos.tp3 && exitPrice >= pos.tp3) {
              exitReason = 'TP3';
            } else if (pos.sl && exitPrice <= pos.sl) {
              exitReason = pos.trailing_stop_active === 1 ? 'TRAIL_BE' : 'SL';
            }
          } else {
            const canTrail = useAtrTrailing && (
              trailActivation === 'TP1' ? (pos.tp1 && exitPrice <= pos.tp1) :
              trailActivation === 'TP2' ? pos.tp2Hit :
              false
            );

            if (canTrail) {
              const entryAtr = pos.entryAtr || (Math.abs(pos.tp1 - pos.entry_price) / 1.5) || (pos.entry_price * 0.015);
              const candidate = pos.extremeSinceEntry + chandelierMult * entryAtr;
              const newSl = Math.min(pos.entry_price, candidate, pos.sl || 999999);
              
              if (newSl < (pos.sl || 999999)) {
                pos.sl = newSl;
                pos.trailing_stop_active = 1;
                safeUpdateDoc(doc(db, 'positions', pos.id), { sl: newSl, trailing_stop_active: 1, extremeSinceEntry: pos.extremeSinceEntry }).catch(() => {});
                writeLocalJson('positions.json', this.activePositions);
                this.syncStopLossToExchange(pos, newSl, 'TRL');
              }
            }

            if (!fibHasFullExit && pos.tp3 && exitPrice <= pos.tp3) {
              exitReason = 'TP3';
            } else if (pos.sl && exitPrice >= pos.sl) {
              exitReason = pos.trailing_stop_active === 1 ? 'TRAIL_BE' : 'SL';
            }
          }
        }

        if (exitReason) {
          this.closingSet.add(pos.id);

          let outcomeClassification: string | undefined = undefined;
          if (pos.strategy === 'TREND_PULLBACK') {
            const entryAtr = pos.entryAtr || (pos.atrValue) || (Math.abs((pos.tp1 || pos.entry_price) - pos.entry_price) / 2.0) || (pos.entry_price * 0.015);
            const favorablePrice = (pos as any).favorableMovePrice || (isLong ? Math.max(0, currentPrice - pos.entry_price) : Math.max(0, pos.entry_price - currentPrice));
            const adversePrice = (pos as any).adverseMovePrice || (isLong ? Math.max(0, pos.entry_price - currentPrice) : Math.max(0, currentPrice - pos.entry_price));
            const favorableAtr = entryAtr > 0 ? favorablePrice / entryAtr : 0;
            const adverseAtr = entryAtr > 0 ? adversePrice / entryAtr : 0;
            const maeR = (pos as any).mae || 0;
            const isWin = exitReason.startsWith('TP') || (currentPrice > pos.entry_price && isLong) || (currentPrice < pos.entry_price && !isLong);

            if (isWin) {
              if (adverseAtr <= 0.25) {
                outcomeClassification = 'CONTINUED_WITHOUT_RETEST';
              } else if (pos.retestStatus === 'HEALTHY_RETEST' || pos.lifecycleState === 'RETESTING' || pos.lifecycleState === 'CONTINUATION_CONFIRMED') {
                outcomeClassification = 'HEALTHY_RETEST_THEN_CONTINUATION';
              } else {
                outcomeClassification = 'CONTINUED_WITHOUT_RETEST';
              }
            } else {
              const invalidationLevel = pos.invalidationLevel || (isLong ? (pos.sl + entryAtr * 0.2) : (pos.sl - entryAtr * 0.2));
              const brokeStructureDecisively = isLong ? exitPrice < invalidationLevel : exitPrice > invalidationLevel;
              const isSpikeSweep = Math.abs(exitPrice - (pos.sl || 0)) <= entryAtr * 0.25;

              if (exitReason.includes('DANGEROUS_RETEST')) {
                outcomeClassification = 'TRUE_STRUCTURE_INVALIDATION';
              } else if (exitReason === 'TRAIL_BE' || adverseAtr <= 0.5) {
                outcomeClassification = 'STOPPED_BY_NORMAL_NOISE';
              } else if (isSpikeSweep && !brokeStructureDecisively) {
                outcomeClassification = 'STOPPED_BY_LIQUIDITY_SWEEP';
              } else if (brokeStructureDecisively) {
                outcomeClassification = 'TRUE_STRUCTURE_INVALIDATION';
              } else if (favorableAtr < 0.25 && (adverseAtr >= 0.8 || maeR >= 0.8)) {
                outcomeClassification = 'FAILED_CONFIRMATION';
              } else {
                outcomeClassification = 'STOPPED_BY_NORMAL_NOISE';
              }
            }
          }

          console.log(`⚡ [24/7 PositionMonitor] AUTO CLOSE triggered:
  - Symbol: ${pos.symbol} (${pos.direction})
  - Strategy: ${pos.strategy}
  - Outcome Classification: ${outcomeClassification || 'N/A'}
  - Exit Reason: ${exitReason}
  - Exec Price: ${currentPrice}
  - Exit Side Price (${isLong ? 'BID' : 'ASK'}): ${exitPrice.toFixed(4)}
  - Entry Price: ${pos.entry_price}
  - Target/Stop in DB: SL=${pos.sl}, TP1=${pos.tp1}, TP2=${pos.tp2}, TP3=${pos.tp3}
  - Condition Met: ${isLong ? (exitReason === 'SL' || exitReason === 'TRAIL_BE' ? `BID (${exitPrice.toFixed(4)}) <= SL (${pos.sl})` : `BID (${exitPrice.toFixed(4)}) >= TP (${pos.tp1 || pos.tp3})`) : (exitReason === 'SL' || exitReason === 'TRAIL_BE' ? `ASK (${exitPrice.toFixed(4)}) >= SL (${pos.sl})` : `ASK (${exitPrice.toFixed(4)}) <= TP (${pos.tp1 || pos.tp3})`)}`);
          
          // For Stop Loss exits in simulation / paper mode, fill price is bounded to pos.sl with realistic slippage
          let executedClosePrice = currentPrice;
          const isStopExit = exitReason === 'SL' || exitReason === 'TRAIL_BE' || exitReason === 'CHANDELIER_SL';
          if (isStopExit && pos.sl && pos.sl > 0) {
            const maxSlippagePct = Math.min(0.002, (this.settings?.slippageBps ?? 2) / 10000);
            if (isLong) {
              executedClosePrice = Math.min(pos.sl, Math.max(currentPrice, pos.sl * (1 - maxSlippagePct)));
            } else {
              executedClosePrice = Math.max(pos.sl, Math.min(currentPrice, pos.sl * (1 + maxSlippagePct)));
            }
          }

          // Execute closing via OMS with recorded MFE/MAE and Retest diagnostics
          oms.closePosition(pos.id, executedClosePrice, exitReason, { 
            mfe: (pos as any).mfe, 
            mae: (pos as any).mae,
            lifecycleState: pos.lifecycleState,
            retestStatus: pos.retestStatus,
            outcomeClassification,
            triggerLevel: pos.triggerLevel,
            invalidationLevel: pos.invalidationLevel,
            retestDetails: pos.retestDetails
          })
            .then(async (pnl) => {
              if (pnl !== null) {
                const pct = (pnl / pos.allocated_balance) * 100;
                await telegramService.notifyTradeClose(pos, currentPrice, pnl, pct, exitReason!);
              }
              await this.refreshOpenPositions();
            })
            .catch((err) => {
              console.error(`PositionMonitor: Error closing position ${pos.id}:`, err);
            })
            .finally(() => {
              this.closingSet.delete(pos.id);
            });
        }
      } catch (posErr) {
        console.error(`PositionMonitor: Error processing position ${pos?.id || pos?.symbol}:`, posErr);
      }
    }
  } finally {
    this.isProcessing = false;
  }
  }

  public getActivePositions() {
    return this.activePositions;
  }

  /**
   * Targeted Improvement A: Regime Change Event Handler
   * Forces re-evaluation of open positions when a symbol's regime transitions.
   * - Flips from TRENDING to RANGING/TRANSITION: Tightens stop to BE or closer trailing.
   * - Flips to opposing trend or PANIC: Tightens stop or triggers early REGIME_FLIP protection exit.
   */
  public async handleRegimeTransition(
    symbol: string,
    prevRegime: string,
    newRegime: string,
    macroColor?: string
  ): Promise<void> {
    const matchingPositions = this.activePositions.filter(p => p.symbol === symbol && p.status === 'OPEN');
    if (matchingPositions.length === 0) return;

    for (const pos of matchingPositions) {
      const isLong = pos.direction === 'LONG';
      const currentPrice = pos.current_price || pos.entry_price;
      const inProfit = isLong ? currentPrice > pos.entry_price : currentPrice < pos.entry_price;

      console.log(`🔄 [PositionMonitor] Regime transition detected for open position ${symbol}: ${prevRegime} -> ${newRegime} (In profit: ${inProfit})`);

      // 1. If regime flips to opposing trend (e.g. LONG into TRENDING_DOWN, or SHORT into TRENDING_UP)
      const opposingTrend = (isLong && newRegime === 'TRENDING_DOWN') || (!isLong && newRegime === 'TRENDING_UP');
      const panicOrDanger = newRegime === 'PANIC' || macroColor === 'RED';

      if (opposingTrend || panicOrDanger) {
        if (inProfit) {
          // Lock in Breakeven immediately
          const bePrice = isLong ? Math.max(pos.sl || 0, pos.entry_price) : Math.min(pos.sl || 999999, pos.entry_price);
          pos.sl = bePrice;
          pos.trailing_stop_active = 1;
          console.log(`🛡️ [PositionMonitor] Opposing regime shift! Moved SL to Breakeven (${bePrice}) for ${symbol}`);
        } else {
          // Adverse regime flip: tighten SL by 50% towards current price to cut tail risk
          const tightenedSl = isLong ? Math.max(pos.sl || 0, (pos.sl + currentPrice) / 2) : Math.min(pos.sl || 999999, (pos.sl + currentPrice) / 2);
          pos.sl = parseFloat(tightenedSl.toFixed(4));
          console.log(`🛡️ [PositionMonitor] Adverse regime shift! Tightened SL to ${pos.sl} for ${symbol}`);
        }
      } else if (newRegime === 'RANGING' || newRegime === 'TRANSITION') {
        // Trend lost momentum: if in profit, move SL to breakeven
        if (inProfit && (!pos.trailing_stop_active || pos.trailing_stop_active === 0)) {
          pos.sl = isLong ? Math.max(pos.sl || 0, pos.entry_price) : Math.min(pos.sl || 999999, pos.entry_price);
          pos.trailing_stop_active = 1;
          console.log(`🎯 [PositionMonitor] Regime transitioned to ${newRegime}. Protected gains by setting Breakeven for ${symbol}`);
        }
      }
    }
  }
}

export const positionMonitor = new PositionMonitor();
