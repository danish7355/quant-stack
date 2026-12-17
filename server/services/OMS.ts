import fs from 'fs';
import path from 'path';
import { db } from '../firebase.js';
import { doc, setDoc, getDoc, updateDoc, writeBatch, collection } from 'firebase/firestore';
import { riskManager } from './RiskManager.js';
import { telegramService } from './TelegramService.js';
import { executionAdapter } from './ExecutionAdapter.js';
import { positionMonitor } from './PositionMonitor.js';
import { reconciliationWorker } from './PositionReconciliationWorker.js';
import { coinDcxSimulator } from './CoinDcxSimulator.js';
import { safeSetDoc, safeUpdateDoc, safeGetDoc, isQuotaExhausted, appendLocalJsonl, writeLocalJson } from './firestoreSafe.js';
import { calcPositionPnl } from '../../src/utils/pnl.js';
import { calcRoundTripFeePct } from '../../src/utils/regimeEngine.js';
import { resolveTakeProfitTargets } from '../../src/shared/takeProfitResolver.js';
import { buildFibScalingPlan, FibScaleTierState } from '../../src/shared/fibExtensionScaler.js';
import { priceStream } from './PriceStream.js';
import { buildEntryTelemetryFields, buildCloseTelemetryFields } from '../../src/shared/executionTelemetry.js';

export class OMS {
  private processingOrder = new Set<string>();
  private processingClose = new Set<string>();
  private processingPartial = new Set<string>();
  private warnedEquityFallback = false;

  private resolveAccountBalance(): number {
    const equity = this.getEffectiveAccountEquity?.();
    if (equity !== undefined && equity !== null && Number.isFinite(equity) && equity >= 0) {
      if (executionAdapter.getIsLive() || equity > 0) {
        return equity;
      }
    }
    if (executionAdapter.getIsLive()) {
      const liveBal = executionAdapter.getLastLiveBalance();
      return liveBal ? Math.max(0, Number(liveBal.availableBalance ?? 0)) : 0;
    }
    if (!this.warnedEquityFallback) {
      this.warnedEquityFallback = true;
      console.warn("⚠️ [OMS] getEffectiveAccountEquity() not available. Falling back to demoBalance or default (1000).");
    }
    return this.getSettings?.()?.demoBalance ?? 1000;
  }

  public onTradeClosed?: (pnl: number, pos?: any, exitReason?: string) => void;
  public isEngineActive?: () => boolean;
  public onTradePlaced?: (tradeData: any) => void;
  public getSettings?: () => any;
  public getEffectiveAccountEquity?: () => number;

  public async placeOrder(
    symbol: string,
    direction: 'LONG' | 'SHORT',
    price: number,
    score: number,
    atr: number,
    customOpts?: {
      qty?: number;
      leverage?: number;
      allocatedBalance?: number;
      sl?: number;
      tp1?: number;
      tp2?: number;
      tp3?: number;
      tp1ClosePct?: number;
      tp2ClosePct?: number;
      tp3ClosePct?: number;
      strategy?: string;
      marketRegime?: string;
      isAutoRegime?: boolean;
      strategyRegimeStatus?: 'IN_FAVOR' | 'WAITING' | 'NEUTRAL';
      strategyRegimeFavorable?: boolean;
      strategyRegimeDetails?: string;
      frequencyPreset?: string;
      compressionHigh?: number;
      compressionLow?: number;
      macroColor?: string;
      macroLabel?: string;
      regimeConfidence?: number;
      confidenceLevel?: 'High' | 'Medium' | 'Low';
      tradeQuality?: string;
      strategyPriority?: string;
      rrStruct?: string;
      structuralRR?: number;
      timeStopMinutes?: number;
      sizeMultiplier?: number;
      triggerLevel?: number;
      invalidationLevel?: number;
      retestTolerance?: number;
      retestArea?: any;
      lifecycleState?: string;
      entryMode?: string;
      retestClassification?: string;
      retestDetails?: any;
      fibSwingHigh?: number;
      fibSwingLow?: number;
    }
  ) {
    if (!symbol || !direction || !price || isNaN(price) || price <= 0) {
      throw new Error(`Invalid order params for ${symbol}`);
    }

    if (direction !== 'LONG' && direction !== 'SHORT') {
      throw new Error(`Invalid order direction ${direction} for ${symbol}`);
    }

    // Accurate Setup Validation: verify Stop Loss and Take Profit alignment
    if (customOpts?.sl !== undefined && customOpts.sl > 0) {
      if (direction === 'LONG' && customOpts.sl >= price) {
        throw new Error(`Inaccurate setup: Long SL ($${customOpts.sl}) must be strictly below entry price ($${price})`);
      }
      if (direction === 'SHORT' && customOpts.sl <= price) {
        throw new Error(`Inaccurate setup: Short SL ($${customOpts.sl}) must be strictly above entry price ($${price})`);
      }
    }
    if (customOpts?.tp1 !== undefined && customOpts.tp1 > 0) {
      if (direction === 'LONG' && customOpts.tp1 <= price) {
        throw new Error(`Inaccurate setup: Long TP1 ($${customOpts.tp1}) must be strictly above entry price ($${price})`);
      }
      if (direction === 'SHORT' && customOpts.tp1 >= price) {
        throw new Error(`Inaccurate setup: Short TP1 ($${customOpts.tp1}) must be strictly below entry price ($${price})`);
      }
    }

    if (this.isEngineActive && !this.isEngineActive()) {
      throw new Error(`Engine is stopped. New trade execution is blocked.`);
    }

    if (this.processingOrder.has(symbol)) {
      throw new Error(`Order for ${symbol} already processing. Preventing duplicate.`);
    }

    const existingPos = positionMonitor.getActivePositions().find(p => p.symbol === symbol && p.status === 'OPEN');
    if (existingPos) {
      throw new Error(`Active position for ${symbol} already open (${existingPos.id}). Preventing duplicate.`);
    }

    this.processingOrder.add(symbol);

    try {
      const settings = (this.getSettings && this.getSettings()) || {};
      let balance = (settings.demoBalance !== undefined && settings.demoBalance > 0)
        ? settings.demoBalance
        : (settings.startingBalance || 22);

      if (executionAdapter.getIsLive()) {
        const liveBal = executionAdapter.getLastLiveBalance();
        if (liveBal && liveBal.availableBalance > 0) {
          balance = liveBal.availableBalance;
        } else if (settings.startingBalance && settings.startingBalance > 0) {
          balance = settings.startingBalance;
        }
      }
      const equity = this.resolveAccountBalance();
      const accountRiskPct = Number(settings.accountRiskPct || 1.5);
      const positionSizePct = Number(settings.positionSizePct || 10);
      const leverage = customOpts?.leverage || settings.leverage || 1;
      const sizeMult = (customOpts as any)?.sizeMultiplier && (customOpts as any).sizeMultiplier > 0
        ? (customOpts as any).sizeMultiplier
        : 1.0;

      const safeAtr = (atr && atr > 0) ? atr : (price * 0.015);
      
      // Tight Stop Loss (1.0x ATR or explicit structural level) & 1:3 Asymmetric Target
      const computedRisk = (customOpts?.sl !== undefined && customOpts.sl > 0)
        ? Math.abs(price - customOpts.sl)
        : (safeAtr * 1.0); // tight 1.0x ATR invalidation to minimize loss

      let sl = (customOpts?.sl !== undefined && customOpts.sl > 0)
        ? customOpts.sl 
        : (direction === 'LONG' ? Math.max(0.0001, price - computedRisk) : price + computedRisk);

      // Failsafe: if stop distance exceeds settings.maxStopPct, reject the order (throw) instead of moving the SL
      const maxStopPct = Number(settings.maxStopPct || 2.5);
      const maxStopDistance = price * (maxStopPct / 100);
      const initialStopDist = Math.abs(price - sl);
      if (initialStopDist > maxStopDistance) {
        throw new Error(`Stop loss distance (${((initialStopDist / price) * 100).toFixed(2)}%) exceeds maximum allowed threshold (${maxStopPct}%). Order rejected.`);
      }

      const stopDist = Math.max(0.00001, initialStopDist);

      const activeProvider = executionAdapter.getExchangeProvider();
      const isCoinDcx = activeProvider === 'COINDCX';
      const isCoinSwitch = activeProvider === 'COINSWITCH';
      const isInrProvider = isCoinDcx || isCoinSwitch;
      const marginCurr = isCoinSwitch ? 'INR' : executionAdapter.getMarginCurrency();
      const isInrMargin = isInrProvider && marginCurr === 'INR';
      const usdtToInrRate = executionAdapter.getUsdtToInrRate() || 90;

      // Currency-coherent equity: Convert INR equity to USDT for USDT-denominated futures sizing
      const effectiveEquityUsdt = isInrMargin
        ? (equity / usdtToInrRate)
        : equity;

      // Risk-based sizing: quantity = (effectiveEquityUsdt * accountRiskPct / 100) / |entry - stopLoss| * signal.sizeMultiplier
      const riskAmountUsdt = effectiveEquityUsdt * (accountRiskPct / 100);
      let calculatedQty = customOpts?.qty && customOpts.qty > 0
        ? customOpts.qty * sizeMult
        : stopDist > 0
        ? (riskAmountUsdt / stopDist) * sizeMult
        : (effectiveEquityUsdt * (positionSizePct / 100) * leverage) / price;

      // Cap by marginAllocationPct and leverage (For Range and OB, marginAllocationPct = positionSizePct * (sizeMultiplier ?? 1))
      const stratName = customOpts?.strategy || '';
      const isRangeOrOb = ['RANGE_REGIME_V1', 'RANGE_REGIME', 'ORDER_BLOCK'].includes(stratName);
      const effectiveMarginAllocPct = isRangeOrOb ? (positionSizePct * sizeMult) : positionSizePct;
      const maxNotional = effectiveEquityUsdt * (effectiveMarginAllocPct / 100) * leverage;
      if ((calculatedQty * price) > maxNotional) {
        calculatedQty = maxNotional / price;
      }

      const computedRiskPct = effectiveEquityUsdt > 0 ? ((calculatedQty * stopDist) / effectiveEquityUsdt) * 100 : accountRiskPct;
      console.log(`[OMS] Risk-based sizing: equity=$${effectiveEquityUsdt.toFixed(2)}, risk=${accountRiskPct}%, stopDist=${stopDist.toFixed(4)}, sizeMult=${sizeMult}, computedRisk=${computedRiskPct.toFixed(2)}%, qty=${calculatedQty.toFixed(4)}`);

      // Centralised Take Profit Structure (TP1, TP2, TP3):
      // "if take profit is present in the strategy itself then override centralised take profit structure tp1,tp2,tp3"
      const resolvedTps = resolveTakeProfitTargets(
        price,
        direction,
        sl,
        safeAtr,
        {
          tp1: customOpts?.tp1,
          tp2: customOpts?.tp2,
          tp3: customOpts?.tp3,
          tp1ClosePct: customOpts?.tp1ClosePct,
          tp2ClosePct: customOpts?.tp2ClosePct,
          tp3ClosePct: customOpts?.tp3ClosePct
        },
        settings
      );

      const tp1 = resolvedTps.tp1;
      const tp2 = resolvedTps.tp2;
      const tp3 = resolvedTps.tp3;
      const tp1ClosePct = resolvedTps.tp1ClosePct;
      const tp2ClosePct = resolvedTps.tp2ClosePct;
      const tp3ClosePct = resolvedTps.tp3ClosePct;
      const tpSource = resolvedTps.source;
      const tpMode = resolvedTps.mode;
      const moveToBeAfterTp1 = settings?.centralisedTpMoveToBe !== false;

      // Automated Fibonacci Extension Scaling Plan (Dynamic Profit Locking)
      const fibPlan = buildFibScalingPlan({
        entryPrice: price,
        direction,
        stopLossPrice: sl,
        atr: safeAtr,
        swingHigh: customOpts?.fibSwingHigh,
        swingLow: customOpts?.fibSwingLow,
        settings
      });
      if (fibPlan.enabled && fibPlan.tiers.length > 0) {
        const tierSummary = fibPlan.tiers
          .filter(t => t.enabled)
          .map(t => `${t.ratio}@$${t.targetPrice}(${t.closePct}%)`)
          .join(', ');
        console.log(`📐 [OMS Fib Scaler] ${symbol} (${direction}) [${fibPlan.resolvedAnchor}] -> ${tierSummary}`);
      }

      console.log(`🎯 [OMS TP Resolver] ${symbol} (${stratName || 'PORTFOLIO'}) -> TP1: $${tp1} (${tp1ClosePct}%), TP2: $${tp2} (${tp2ClosePct}%), TP3: $${tp3} (${tp3ClosePct}%) [Mode: ${tpMode}, Source: ${tpSource}, Explanation: ${resolvedTps.explanation}]`);

      const maxMarginInr = Number(settings.maxTradeMarginInr || 200);
      const maxRiskInr = Number(settings.maxRiskPerTradeInr || 100);
      const enforceInr = settings.enforceInrCapsInLive !== false;

      const rawLev = customOpts?.leverage && customOpts.leverage >= 1 
        ? customOpts.leverage 
        : leverage;
      const configuredMaxLev = (settings as any).autoAdjustLeverageToSl !== false
        ? Math.max(1, Number((settings as any).maxAutoLeverage ?? 20))
        : Math.max(1, Number((settings as any).leverage ?? (settings as any).maxAutoLeverage ?? 20));
      executionAdapter.setMaxAutoLeverage(configuredMaxLev);
      let finalLeverageResolved = isInrProvider 
        ? Math.min(rawLev, executionAdapter.getMaxAllowedLeverage(symbol), configuredMaxLev)
        : Math.min(rawLev, configuredMaxLev);

      let rawQty = calculatedQty;

      const rate = usdtToInrRate || 99.26;
      if (enforceInr) {
        const maxQtyRisk = maxRiskInr / (stopDist * rate);
        const maxQtyMargin = (maxMarginInr * finalLeverageResolved) / (price * rate);
        const maxAllowedQty = Math.min(maxQtyRisk, maxQtyMargin);

        if (rawQty > maxAllowedQty) {
          console.log(`🛡️ [OMS INR Gate] Clamping ${symbol} quantity from ${rawQty.toFixed(4)} to ${maxAllowedQty.toFixed(4)} to strictly enforce Max Margin ₹${maxMarginInr} and Max Risk ₹${maxRiskInr}.`);
          rawQty = maxAllowedQty;
        }
      }

      if (Object.keys(executionAdapter.getExchangeInfoCache()).length === 0) {
        await executionAdapter.loadExchangeInfo();
      }

      let finalQuantityResolved = isInrProvider
        ? executionAdapter.ensureCoinDcxMinQuantity(symbol, rawQty, price)
        : executionAdapter.formatQuantity(symbol, rawQty);

      if (enforceInr && isInrMargin) {
        const projectedMarginInr = (finalQuantityResolved * price * rate) / finalLeverageResolved;
        if (projectedMarginInr > (maxMarginInr + 0.5)) {
          const exchangeMaxLev = executionAdapter.getMaxAllowedLeverage(symbol);
          const configuredMaxLev = Math.max(1, Number((settings as any).maxAutoLeverage ?? 20));
          const maxLev = Math.min(exchangeMaxLev, configuredMaxLev);
          const neededLev = Math.ceil((finalQuantityResolved * price * rate) / maxMarginInr);
          if (neededLev <= maxLev) {
            console.log(`⚡ [OMS INR Gate] Adjusted leverage on ${symbol} from ${finalLeverageResolved}x to ${neededLev}x to keep initial margin under ₹${maxMarginInr} (Projected was ₹${projectedMarginInr.toFixed(2)})`);
            finalLeverageResolved = Math.max(finalLeverageResolved, neededLev);
          } else {
            // Cannot raise leverage above coin's maximum; try clamping quantity if still >= exchange min
            const minQty = executionAdapter.ensureCoinDcxMinQuantity(symbol, 0, price);
            const maxAllowedQty = (maxMarginInr * maxLev) / (price * rate);
            const clampedQty = executionAdapter.formatQuantity(symbol, maxAllowedQty);
            if (clampedQty >= minQty && clampedQty > 0) {
              console.log(`⚡ [OMS INR Gate] Clamped ${symbol} quantity to ${clampedQty} (Lev: ${maxLev}x) to strictly respect ₹${maxMarginInr} margin ceiling`);
              finalQuantityResolved = clampedQty;
              finalLeverageResolved = maxLev;
            } else {
              // Even at maximum leverage and minimum quantity, the trade requires more than maxMarginInr
              const requiredMargin = (minQty * price * rate) / maxLev;
              throw new Error(`Minimum order for ${symbol} requires ₹${requiredMargin.toFixed(2)} margin at max ${maxLev}x leverage, which exceeds strict ₹${maxMarginInr} threshold. Trade blocked to protect capital.`);
            }
          }
        }
      }

      let finalAllocated = isInrMargin
        ? Number(((finalQuantityResolved * price * rate) / finalLeverageResolved).toFixed(2))
        : Number(((finalQuantityResolved * price) / finalLeverageResolved).toFixed(2));

      // Currency-coherent balance for risk manager check: equity is ALREADY in INR (for INR providers) or USDT
      const lastBal = executionAdapter.getLastLiveBalance();
      const effectiveRiskBalance = executionAdapter.getIsLive()
        ? (isInrMargin
            ? Math.max(0, lastBal?.futuresInr ?? lastBal?.availableBalance ?? equity)
            : Math.max(0, lastBal?.walletBalance ?? lastBal?.availableBalance ?? equity))
        : Math.max(0, equity);

      // Capital preservation parity: require sufficient free margin in BOTH Paper and Live modes
      if (equity < finalAllocated * 0.95) {
        throw new Error(`Insufficient free margin for ${symbol}: required ${isInrMargin ? '₹' : '$'}${finalAllocated.toFixed(2)}, available ${isInrMargin ? '₹' : '$'}${equity.toFixed(2)}.`);
      }

      const riskCheck = riskManager.checkEntryAllowed(effectiveRiskBalance, finalAllocated, 0);
      if (!riskCheck.allowed) {
        throw new Error(`Risk manager check disallowed trade for ${symbol}: ${riskCheck.reason}`);
      }
      
      const posId = `sig_${Date.now()}_${Math.random().toString(36).substring(4)}`;
      const strategyPrefix = (customOpts?.strategy || 'GEN').substring(0, 8).replace(/[^a-zA-Z0-9]/g, '');
      
      // Trade Admission Record (Audit Trail)
      if (!isQuotaExhausted()) {
        try {
          await writeBatch(db).set(doc(collection(db, 'trade_admissions')), {
             posId,
             symbol,
             direction,
             requestedPrice: price,
             computedSl: sl,
             computedTp1: tp1,
             confidenceScore: score,
             strategy: customOpts?.strategy || 'ACTIVE_PORTFOLIO',
             marketRegime: customOpts?.marketRegime || 'RANGING',
             allocatedBalance: finalAllocated,
             leverage: finalLeverageResolved,
             quantity: finalQuantityResolved,
             timestamp: Date.now(),
             status: 'APPROVED'
          }).commit();
        } catch (admissionErr: any) {
          if (admissionErr && (admissionErr.code === 'resource-exhausted' || String(admissionErr).includes('resource-exhausted'))) {
            const { markQuotaExhausted } = await import('./firestoreSafe.js');
            markQuotaExhausted();
          }
        }
      }

      // Generate safe, pure ASCII deterministic Client Order IDs (strictly <= 28 chars to be well under Binance's 36-char limit)
      const cleanSym = symbol.replace(/[^a-zA-Z0-9]/g, '').substring(0, 8) || 'COIN';
      const cleanPos = posId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || Date.now().toString().slice(-8);
      const cleanStrat = (strategyPrefix || 'BOT').replace(/[^a-zA-Z0-9]/g, '').substring(0, 4);
      const baseId = `${cleanStrat}_${cleanSym}_${cleanPos}`.substring(0, 26);
      const entryOrderId = `E_${baseId}`.substring(0, 32);
      const stopOrderId = `S_${baseId}`.substring(0, 32);

      let executionState = 'SIGNAL_CREATED';

      let simulatedOrderResult: any = null;
      let liveFillPrice: number | null = null;

      // Determine whether PositionMonitor handles multi-tier partial profit scaling (Fib extensions or partial TP1/TP2)
      const multiTierScalingActive =
        (fibPlan.enabled && fibPlan.tiers.some(t => t.enabled)) ||
        (tp1ClosePct > 0 && tp1ClosePct < 99);

      // Execute on live exchange if live mode is enabled
      if (executionAdapter.getIsLive()) {
        const side = direction === 'LONG' ? 'buy' : 'sell';
        const stopSide = direction === 'LONG' ? 'sell' : 'buy';

        // Pre-check credentials validity before submitting network order
        const activeProvider = executionAdapter.getExchangeProvider();
        const isCoinDcx = activeProvider === 'COINDCX';
        const isCoinSwitch = activeProvider === 'COINSWITCH';
        const validCreds = isCoinDcx
          ? executionAdapter.isValidCoinDcxCredentials
          : isCoinSwitch
          ? executionAdapter.isValidCoinSwitchCredentials
          : executionAdapter.isValidCredentials;
        const credErr = isCoinDcx
          ? executionAdapter.coindcxCredentialError
          : isCoinSwitch
          ? executionAdapter.coinswitchCredentialError
          : executionAdapter.lastCredentialError;
        const providerLabel = isCoinDcx ? 'CoinDCX' : isCoinSwitch ? 'CoinSwitch' : 'Binance';

        if (!validCreds) {
          console.warn(`🛡️ [OMS] Live exchange order BLOCKED for ${symbol}: ${providerLabel} credentials invalid (${credErr || 'unauthorized'}). Never creating phantom live position.`);
          return null;
        } else {
          // Pre-flight check: verify actual live Futures wallet margin before sending network order
          const availFuturesMargin = executionAdapter.getAvailableFuturesMarginInr();
          if (availFuturesMargin !== null && (availFuturesMargin <= 0 || availFuturesMargin < finalAllocated * 0.95)) {
            const msg = executionAdapter.getInsufficientBalanceMessage(finalAllocated);
            executionAdapter.recordInsufficientBalance(msg);
            console.warn(`⚠️ [OMS] Live order skipped for ${symbol}: ${msg}`);
            return null;
          }

          try {
            executionState = 'ORDER_SUBMITTED';
            const filledMarket = await executionAdapter.createMarketOrder(symbol, side, finalQuantityResolved, finalLeverageResolved, entryOrderId);
            
            executionState = 'FILLED';
            const parsedFilledQty = Number(filledMarket?.filled_quantity || filledMarket?.filled || 0);
            const actualFilledQty = parsedFilledQty > 0 ? parsedFilledQty : finalQuantityResolved;
            const parsedFillPrice = Number(filledMarket?.avg_price || filledMarket?.price || 0);
            if (parsedFillPrice > 0) {
              liveFillPrice = parsedFillPrice;
            }
            const parsedFilledLev = Number(filledMarket?.leverage || 0);
            const levChanged = parsedFilledLev > 0 && parsedFilledLev !== finalLeverageResolved;
            if (levChanged) {
              finalLeverageResolved = parsedFilledLev;
            }
            if (actualFilledQty !== finalQuantityResolved || levChanged) {
              finalQuantityResolved = actualFilledQty;
              finalAllocated = isInrMargin
                ? Number(((finalQuantityResolved * (liveFillPrice || price) * rate) / finalLeverageResolved).toFixed(2))
                : Number(((finalQuantityResolved * (liveFillPrice || price)) / finalLeverageResolved).toFixed(2));
            }
            
            // 1. IMMEDIATELY Submit Protective Stop Loss (bracket order) with 2 retries (3 attempts total)
            if (sl && sl > 0) {
              let slPlaced = false;
              let lastSlErr: any = null;
              for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                  await executionAdapter.createStopMarketOrder(symbol, stopSide, actualFilledQty, sl, stopOrderId, finalLeverageResolved);
                  slPlaced = true;
                  console.log(`🛡️ [OMS] Live Protective Stop Loss PLACED: ${symbol} at $${sl} (Lev: ${finalLeverageResolved}x, attempt ${attempt})`);
                  break;
                } catch (slErr) {
                  lastSlErr = slErr;
                  console.warn(`⚠️ [OMS] Stop loss attempt ${attempt}/3 failed for ${symbol}:`, slErr);
                  if (attempt < 3) await new Promise(r => setTimeout(r, 400));
                }
              }

              if (!slPlaced) {
                console.error(`🚨 [OMS CRITICAL] Stop loss failed after 3 attempts on ${symbol}. Flattening position at market immediately.`);
                try {
                  const closeSide = direction === 'LONG' ? 'sell' : 'buy';
                  await executionAdapter.closeMarketPosition(symbol, closeSide, actualFilledQty, `EMG_FLAT_${baseId}`.substring(0, 32), finalLeverageResolved);
                  console.warn(`🛡️ Emergency flatten completed for unhedged ${symbol} position.`);
                } catch (flatErr) {
                  console.error(`🚨 [OMS EMERGENCY] Market flatten failed after unhedged SL failure on ${symbol}:`, flatErr);
                }
                return null;
              }
            }

            // 2. Profit-Runner Parity Bracket Management:
            // When multi-tier Fib / partial TP scaling is enabled, do NOT place a 100%-quantity TP1 order
            // that prematurely kills runners before Fib 2.272 / 3.0 / 4.0 or TP2/TP3!
            // Instead place a ceiling safety TP at the final target (highest Fib tier or TP3) and let
            // PositionMonitor execute the exact same partial scale-outs and profit-locking SL trail as Paper mode.
            if (multiTierScalingActive) {
              const enabledFibTargets = (fibPlan.enabled ? fibPlan.tiers : [])
                .filter(t => t.enabled && t.targetPrice > 0)
                .map(t => t.targetPrice);
              const candidateFinalTargets = [tp3, tp2, ...enabledFibTargets].filter((v): v is number => typeof v === 'number' && v > 0);
              const ceilingTp = candidateFinalTargets.length > 0
                ? (direction === 'LONG' ? Math.max(...candidateFinalTargets) : Math.min(...candidateFinalTargets))
                : tp1;
              if (ceilingTp && ceilingTp > 0) {
                const tpFinalOrderId = `TF_${baseId}`.substring(0, 32);
                try {
                  await executionAdapter.createTakeProfitMarketOrder(symbol, stopSide, actualFilledQty, ceilingTp, tpFinalOrderId, finalLeverageResolved);
                  console.log(`🎯 [OMS] Live Final Ceiling TP PLACED: ${symbol} at $${ceilingTp} (preserving multi-tier Fib/TP runner parity with Paper mode)`);
                } catch (tpErr) {
                  console.warn(`⚠️ [OMS] Warning placing ceiling Take Profit on exchange for ${symbol}:`, tpErr);
                }
              }
            } else {
              // Single-target full exit at TP1
              if (tp1 && tp1 > 0) {
                const tpOrderId = `T1_${baseId}`.substring(0, 32);
                try {
                  await executionAdapter.createTakeProfitMarketOrder(symbol, stopSide, actualFilledQty, tp1, tpOrderId, finalLeverageResolved);
                  console.log(`🎯 [OMS] Live Take Profit 1 PLACED: ${symbol} at $${tp1} (Lev: ${finalLeverageResolved}x)`);
                } catch (tpErr) {
                  console.warn(`⚠️ [OMS] Warning placing Take Profit 1 on exchange for ${symbol}:`, tpErr);
                }
              }
            }
            
            executionState = 'PROTECTION_PLACED';
          } catch (ex: any) {
            const isCredError = ex.message?.includes('-2015') || 
                                ex.message?.includes('Invalid API-key') || 
                                ex.message?.includes('permissions for action') ||
                                ex.message?.includes('Invalid credentials') ||
                                ex.message?.includes('BFF-AUTH-001') ||
                                ex.message?.includes('401');

            const isSymbolStatusError = ex.message?.includes('-4140') ||
                                        ex.message?.includes('Invalid symbol status') ||
                                        ex.message?.includes('not active or TRADING') ||
                                        ex.message?.includes('opening position');

            const isInsufficientBalanceError =
              /INSUFFICIENT_BALANCE|insufficient balance|insufficient margin|margin is insufficient|-2019|not enough balance/i.test(ex.message || '');

            const isMinOrderValueError =
              /MIN_ORDER_VALUE|minimum order value|min.*notional/i.test(ex.message || '');

            if (isCredError) {
              if (isCoinDcx) {
                executionAdapter.isValidCoinDcxCredentials = false;
                executionAdapter.coindcxCredentialError = 'CoinDCX credentials unauthorized';
              } else if (isCoinSwitch) {
                executionAdapter.isValidCoinSwitchCredentials = false;
                executionAdapter.coinswitchCredentialError = 'CoinSwitch credentials unauthorized';
              } else {
                executionAdapter.isValidCredentials = false;
                executionAdapter.lastCredentialError = 'Invalid API-key, IP, or permissions for action (-2015)';
              }
              console.warn(`🛡️ [OMS] Live order rejected by ${providerLabel} due to permissions/credentials for ${symbol}. Aborting without creating phantom position.`);
              return null;
            } else if (isSymbolStatusError) {
              executionAdapter.markSymbolUntradable(symbol, ex.message);
              console.warn(`⚠️ [OMS] Live order rejected for ${symbol}: Symbol is not open for opening positions on exchange (-4140: ${ex.message}). Quarantining symbol.`);
              return null;
            } else if (isInsufficientBalanceError && executionState === 'ORDER_SUBMITTED') {
              const reason = executionAdapter.getInsufficientBalanceMessage(finalAllocated);
              executionAdapter.recordInsufficientBalance(reason);
              executionAdapter.fetchBalance().catch(() => {});
              console.warn(`⚠️ [OMS] Live order skipped for ${symbol}: ${reason}`);
              return null;
            } else if (isMinOrderValueError && executionState === 'ORDER_SUBMITTED') {
              console.warn(`⚠️ [OMS] Live order skipped for ${symbol}: ${ex.message}`);
              return null;
            } else {
              console.error(`🚨 [CRITICAL OMS ERROR] Failed during execution state: ${executionState} for ${symbol}.`, ex);
              // If we filled the entry but failed to place the stop loss, close the filled position to prevent naked exposure.
              if (executionState === 'FILLED') {
                try {
                  const closeSide = direction === 'LONG' ? 'sell' : 'buy';
                  await executionAdapter.closeMarketPosition(symbol, closeSide, finalQuantityResolved, `EMG_${baseId}`.substring(0, 32), finalLeverageResolved);
                  console.warn(`🛡️ Emergency close succeeded for unprotected ${symbol} position.`);
                } catch (closeErr) {
                  console.error(`🚨🚨 FATAL: Emergency close FAILED for ${symbol}. Manual intervention required!`, closeErr);
                }
              }
              throw new Error(`Execution failed at state ${executionState}: ${ex.message}`);
            }
          }
        }
      } else {
        // High-fidelity paper / CoinDCX simulation execution
        const side = direction === 'LONG' ? 'buy' : 'sell';
        const stopSide = direction === 'LONG' ? 'sell' : 'buy';
        simulatedOrderResult = await executionAdapter.createMarketOrder(symbol, side, finalQuantityResolved, finalLeverageResolved, entryOrderId);
        if (sl && sl > 0) {
          await executionAdapter.createStopMarketOrder(symbol, stopSide, finalQuantityResolved, sl, stopOrderId, finalLeverageResolved);
        }
        const targetTp = tp1 || tp2 || tp3;
        if (targetTp && targetTp > 0) {
          const tpOrderId = `T_${baseId}`.substring(0, 32);
          await executionAdapter.createTakeProfitMarketOrder(symbol, stopSide, finalQuantityResolved, targetTp, tpOrderId, finalLeverageResolved);
        }
        executionState = 'PROTECTION_PLACED';
      }
      
      executionState = 'POSITION_ACTIVE';
      
      const filledEntryPrice =
        liveFillPrice && liveFillPrice > 0
          ? liveFillPrice
          : typeof simulatedOrderResult?.avg_price === 'number' && simulatedOrderResult.avg_price > 0
          ? simulatedOrderResult.avg_price
          : price;

      // Phase 3A Deliverable 5 (Logging-Only Telemetry): snapshot signal price, Binance ref price, and fill price
      const entryBinanceRef = priceStream.getPrice(symbol) ?? null;
      const entryObservedFill =
        liveFillPrice && liveFillPrice > 0
          ? liveFillPrice
          : typeof simulatedOrderResult?.avg_price === 'number' && simulatedOrderResult.avg_price > 0
          ? simulatedOrderResult.avg_price
          : null;
      const entryTelemetry = buildEntryTelemetryFields({
        direction,
        signalEntryPrice: price,
        binanceRefPrice: entryBinanceRef,
        actualFillPrice: entryObservedFill,
        actualEntryFeeUsdt: null,
        usdtToInrRate: executionAdapter.getUsdtToInrRate(),
        isInr: isInrMargin,
      });

      const positionData = {
        id: posId,
        symbol,
        direction,
        ...entryTelemetry,
        strategy: customOpts?.strategy || this.getSettings?.()?.activeStrategy || 'TREND_PULLBACK',
        market_regime: (customOpts as any)?.marketRegime || null,
        is_auto_regime: !!(customOpts as any)?.isAutoRegime,
        frequency_preset: (customOpts as any)?.frequencyPreset || 'LOW',
        entry_price: filledEntryPrice,
        current_price: filledEntryPrice,
        quantity: finalQuantityResolved,
        original_quantity: finalQuantityResolved,
        leverage: finalLeverageResolved,
        allocated_balance: finalAllocated,
        original_allocated: finalAllocated,
        tp1,
        tp2,
        tp3,
        tp1ClosePct,
        tp2ClosePct,
        tp3ClosePct,
        tpSource,
        tpMode,
        moveToBeAfterTp1,
        sl,
        initial_sl: sl,
        earlyBeMoved: false,
        realized_pnl: 0,
        size_remaining_pct: 100,
        fibScalingEnabled: fibPlan.enabled,
        fibAnchorMode: fibPlan.anchorMode,
        fibResolvedAnchor: fibPlan.resolvedAnchor,
        fibSwingHigh: fibPlan.swingHigh ?? null,
        fibSwingLow: fibPlan.swingLow ?? null,
        fibScalingOverrideTp: fibPlan.overrideTpPartials,
        fibAutoLockStopLoss: fibPlan.autoLockStopLoss,
        fibSlLockBufferPct: fibPlan.slLockBufferPct,
        fibScaleTiers: fibPlan.tiers,
        entryAtr: safeAtr,
        triggerLevel: (customOpts as any)?.triggerLevel ?? null,
        invalidationLevel: (customOpts as any)?.invalidationLevel ?? null,
        retestTolerance: (customOpts as any)?.retestTolerance ?? null,
        retestArea: (customOpts as any)?.retestArea ?? null,
        lifecycleState: (customOpts as any)?.lifecycleState ?? 'ENTRY_ACTIVE',
        entryMode: (customOpts as any)?.entryMode ?? null,
        retestClassification: (customOpts as any)?.retestClassification ?? null,
        retestDetails: (customOpts as any)?.retestDetails ?? null,
        compression_high: customOpts?.compressionHigh ?? null,
        compression_low: customOpts?.compressionLow ?? null,
        strategyRegimeStatus: (customOpts as any)?.strategyRegimeStatus ?? 'IN_FAVOR',
        strategyRegimeFavorable: (customOpts as any)?.strategyRegimeFavorable ?? true,
        strategyRegimeDetails: (customOpts as any)?.strategyRegimeDetails ?? null,
        macroColor: customOpts?.macroColor ?? 'AMBER',
        macroLabel: (customOpts as any)?.macroLabel ?? null,
        regimeConfidence: customOpts?.regimeConfidence ?? 0,
        confidenceLevel: (customOpts as any)?.confidenceLevel ?? 'Medium',
        tradeQuality: customOpts?.tradeQuality ?? 'Medium',
        strategyPriority: (customOpts as any)?.strategyPriority ?? 'P1',
        rrStruct: (customOpts as any)?.rrStruct ?? '≥3.5',
        structuralRR: (customOpts as any)?.structuralRR ?? 3.5,
        timeStopMinutes: (customOpts as any)?.timeStopMinutes ?? null,
        computedRiskPct: computedRiskPct,
        trailing_stop_active: 0,
        initialTpHit: false,
        extremeSinceEntry: price,
        score_at_entry: score || 80,
        time_open: new Date().toISOString(),
        status: 'OPEN',
        stopStatus: (sl && sl > 0) ? 'CONFIRMED' : 'MISSING',
        execution_state: executionState,
        client_order_id_base: baseId,
        fee_entry: (() => {
          if (typeof simulatedOrderResult?.fee_inr === 'number' && simulatedOrderResult.fee_inr > 0) {
            return Number(simulatedOrderResult.fee_inr.toFixed(2));
          }
          if (isInrMargin) {
            const usdtRateNow = executionAdapter.getUsdtToInrRate();
            const entryNotionalInr = finalQuantityResolved * price * usdtRateNow;
            return Number((entryNotionalInr * coinDcxSimulator.getEffectiveTakerRate()).toFixed(2));
          }
          const takerPct = Number(this.getSettings?.()?.takerFeePct ?? 0.05);
          const gstPct = Number(this.getSettings?.()?.gstPct ?? 18);
          const oneWayRate = (takerPct / 100) * (1 + gstPct / 100);
          return Number((finalAllocated * Math.max(1, finalLeverageResolved) * oneWayRate).toFixed(4));
        })(),
        fee_exit: 0,
        funding_fee: 0,
        accumulated_funding_fee: 0,
        is_coindcx_simulation: isInrProvider && !executionAdapter.getIsLive(),
        coindcx_pair: isCoinDcx ? executionAdapter.toCoinDcxFuturesPair(symbol) : symbol,
        exchange: activeProvider,
        margin_currency: isInrProvider ? marginCurr : 'USDT',
        currency_symbol: isInrMargin ? '₹' : '$'
      };

      // Keep position instantly active in memory/local store
      positionMonitor.addPosition(positionData as any);

      // Phase 3A Deliverable 5 (Strictly Logging-Only, Non-Blocking):
      // Backfill actual CoinSwitch DMA entry fill & fee telemetry into metadata fields only.
      if (executionAdapter.getIsLive() && isCoinSwitch) {
        const telemetryDocId = posId;
        const telemetryLinkId = entryOrderId;
        const telemetrySignalPx = price;
        const telemetryBinanceRef = entryBinanceRef;
        const telemetryDir = direction;
        const telemetryIsInr = isInrMargin;
        setTimeout(() => {
          executionAdapter.fetchCoinSwitchExecutionTelemetry(symbol, { orderLinkId: telemetryLinkId })
            .then((execTel) => {
              if (!execTel) return;
              const enriched = buildEntryTelemetryFields({
                direction: telemetryDir,
                signalEntryPrice: telemetrySignalPx,
                binanceRefPrice: telemetryBinanceRef,
                actualFillPrice: execTel.avgExecPrice,
                actualEntryFeeUsdt: execTel.totalExecFeeUsdt,
                actualEntryFeeRate: execTel.effectiveFeeRate,
                usdtToInrRate: executionAdapter.getUsdtToInrRate(),
                isInr: telemetryIsInr,
              });
              safeUpdateDoc(doc(db, 'positions', telemetryDocId), enriched).catch(() => {});
            })
            .catch(() => {});
        }, 1500);
      }

      if (this.onTradePlaced) {
        try {
          this.onTradePlaced(positionData);
        } catch (cbErr) {
          console.warn('OMS: onTradePlaced callback failed:', cbErr);
        }
      }

      const docRef = doc(db, 'positions', posId);
      await safeSetDoc(docRef, positionData);

      // Trigger 24/7 background Telegram notification asynchronously
      telegramService.notifyTradeOpen({
        ...positionData,
        strategy: positionData.strategy,
        market_regime: positionData.market_regime,
        is_auto_regime: positionData.is_auto_regime,
        frequency_preset: positionData.frequency_preset
      } as any, score).catch(err => {
        console.warn('OMS: Telegram dispatch failed', err);
      });

      // Execution reconciliation check after fill with a 20s safety buffer for exchange ledger propagation
      setTimeout(() => {
        reconciliationWorker.runReconciliation().catch(() => {});
      }, 20000);

      return posId;
    } catch(e) {
      if (e.message && e.message.includes("Risk manager check disallowed trade")) { console.warn(`OMS placeOrder skipped for ${symbol}: ${e.message}`); } else { console.error(`OMS placeOrder error for ${symbol}:`, e); }
      throw e;
    } finally {
      this.processingOrder.delete(symbol);
    }
  }

  public async partialClosePosition(
    posId: string,
    currentPrice: number,
    partialRatio: number = 0.25,
    exitReason: string = 'INITIAL_TP_PARTIAL',
    opts?: {
      customNewSl?: number | null;
      fibScaleTiers?: FibScaleTierState[];
      closeQtyOverride?: number;
      lockStopLoss?: boolean;
    }
  ) {
    if (this.processingPartial.has(posId)) return null;
    this.processingPartial.add(posId);

    try {
      const posRef = doc(db, 'positions', posId);
      let pos: any = null;
      const snapRes = await safeGetDoc(posRef);
      if (snapRes.exists && snapRes.data) {
        pos = snapRes.data;
      } else {
        pos = positionMonitor.getActivePositions().find(p => p.id === posId);
      }
      if (!pos) return null;

      if (pos.status !== 'OPEN' || !pos.quantity || pos.quantity <= 0) return null;
      if (pos.initialTpHit && pos.tp2Hit && exitReason.includes('TP2') && !exitReason.startsWith('FIB_')) return null;

      const originalQty = pos.original_quantity && pos.original_quantity > 0 ? pos.original_quantity : pos.quantity;
      let closeQty = opts?.closeQtyOverride !== undefined && opts.closeQtyOverride > 0
        ? Math.min(pos.quantity, opts.closeQtyOverride)
        : Math.max(0.0001, pos.quantity * partialRatio);

      // In live mode, respect exchange precision and avoid leaving uncloseable dust below minNotional
      if (executionAdapter.getIsLive()) {
        const minNotionalUsd = executionAdapter.getSymbolMinNotional(pos.symbol) || 5;
        const closeNotional = closeQty * currentPrice;
        const remainingNotional = Math.max(0, pos.quantity - closeQty) * currentPrice;
        if (remainingNotional > 0 && remainingNotional < minNotionalUsd) {
          // Remaining slice would be uncloseable dust on exchange -> delegate to full close
          this.processingPartial.delete(posId);
          await this.closePosition(posId, currentPrice, `${exitReason}_DUST_FULL`);
          return null;
        }
        if (closeNotional < minNotionalUsd) {
          const minQtyForNotional = minNotionalUsd / currentPrice;
          if ((pos.quantity - minQtyForNotional) * currentPrice >= minNotionalUsd) {
            closeQty = executionAdapter.formatQuantity(pos.symbol, minQtyForNotional);
          } else {
            // Cannot split above exchange minNotional -> keep open until next tier or full close
            console.warn(`⚠️ [OMS] Skipping live partial close on ${pos.symbol} (${exitReason}): slice $${closeNotional.toFixed(2)} < minNotional $${minNotionalUsd}`);
            return null;
          }
        } else {
          closeQty = executionAdapter.formatQuantity(pos.symbol, closeQty);
        }
      }

      if (closeQty <= 0) return null;
      let remainingQty = Math.max(0, pos.quantity - closeQty);
      const closedFraction = pos.quantity > 0 ? Math.min(1, closeQty / pos.quantity) : 0;
      const closedAllocated = (pos.allocated_balance || 0) * closedFraction;
      const remainingAllocated = Math.max(0, (pos.allocated_balance || 0) - closedAllocated);

      const isLong = pos.direction === 'LONG';
      const isTp2Exit = exitReason.toUpperCase().includes('TP2');
      const roundTripFeePct = Math.max(calcRoundTripFeePct(this.getSettings?.()), 0.16);
      const feeBuffer = pos.entry_price * (roundTripFeePct / 100);
      const beSl = isLong ? pos.entry_price + feeBuffer : pos.entry_price - feeBuffer;

      let newSl = pos.sl || 0;
      if (opts?.customNewSl !== undefined && opts.customNewSl !== null && isFinite(opts.customNewSl) && opts.customNewSl > 0) {
        newSl = isLong
          ? Math.max(pos.sl || 0, opts.customNewSl)
          : (pos.sl && pos.sl > 0 ? Math.min(pos.sl, opts.customNewSl) : opts.customNewSl);
      } else if (opts?.lockStopLoss === false) {
        newSl = pos.sl || 0;
      } else {
        newSl = (isTp2Exit && pos.tp1)
          ? (isLong ? Math.max(pos.sl || 0, pos.tp1) : Math.min(pos.sl || 999999, pos.tp1))
          : (isLong ? Math.max(pos.sl || 0, beSl) : Math.min(pos.sl || 999999, beSl));
      }

      // Live order execution if live mode active
      if (executionAdapter.getIsLive()) {
        try {
          const closeSide = isLong ? 'sell' : 'buy';
          await executionAdapter.closeMarketPosition(pos.symbol, closeSide, closeQty, undefined, pos.leverage);

          // 1. Read actual remaining open quantity from exchange
          const positionsRisk = await executionAdapter.fetchPositionRisk();
          const livePos = positionsRisk.find((p: any) => p.symbol === pos.symbol || p.symbol === pos.symbol.replace(/_/g, ''));
          if (livePos && livePos.positionAmt) {
            const parsedAmt = Math.abs(parseFloat(livePos.positionAmt));
            if (parsedAmt > 0) {
              remainingQty = parsedAmt;
            }
          }

          // 2. Cancel only this symbol's stop order (match by orderId)
          const openOrders = await executionAdapter.fetchOpenOrders(pos.symbol);
          for (const order of openOrders) {
            const isStopOrder = order.type === 'STOP_MARKET' || order.type === 'STOP' || order.stopPrice > 0;
            if (isStopOrder && (order.symbol === pos.symbol || order.symbol === pos.symbol.replace(/_/g, ''))) {
              await executionAdapter.cancelOrder(pos.symbol, order.orderId || order.id);
              console.log(`🛡️ [OMS] Cancelled prior exchange stop order ${order.orderId || order.id} for ${pos.symbol}`);
            }
          }

          // 3. Place updated profit-locking stop for that remaining quantity
          if (remainingQty > 0 && newSl > 0) {
            const beOrderId = `SL_${posId.substring(0, 14)}_${Date.now()}`.substring(0, 32);
            const stopSide = isLong ? 'sell' : 'buy';
            await executionAdapter.createStopMarketOrder(pos.symbol, stopSide, remainingQty, newSl, beOrderId, pos.leverage);
            console.log(`🛡️ [OMS] Placed dynamic profit-lock Stop for remaining qty ${remainingQty} on ${pos.symbol} at $${newSl}`);
          }
        } catch (err) {
          console.warn(`OMS: Live partial close warning on ${pos.symbol}:`, err);
        }
      }

      // Currency-coherent PnL calculation (INR for CoinDCX/CoinSwitch INR margin, USDT otherwise)
      const activeProvider = executionAdapter.getExchangeProvider();
      const isCoinDcx = activeProvider === 'COINDCX';
      const isCoinSwitch = activeProvider === 'COINSWITCH';
      const isInrProvider = isCoinDcx || isCoinSwitch;
      const marginCurr = isCoinSwitch ? 'INR' : executionAdapter.getMarginCurrency();
      const isInrClose = isInrProvider && marginCurr === 'INR';

      let grossPnl = 0;
      let feeEntry = 0;
      let feeExit = 0;
      let fundingFee = 0;
      let totalFees = 0;
      let pnl = 0;
      let pctReturn = 0;
      let actualClosePrice = currentPrice;

      // Pro-rate entry fee strictly by closedFraction so multi-tier partials NEVER double-charge 100% of fee_entry
      const prevRemainingEntryFee = typeof pos.fee_entry === 'number' && Number.isFinite(pos.fee_entry) && pos.fee_entry > 0
        ? pos.fee_entry
        : 0;
      const proratedEntryFee = prevRemainingEntryFee > 0
        ? Number((prevRemainingEntryFee * closedFraction).toFixed(2))
        : 0;
      const remainingEntryFee = prevRemainingEntryFee > 0
        ? Math.max(0, Number((prevRemainingEntryFee - proratedEntryFee).toFixed(2)))
        : 0;

      if (isInrClose) {
        const usdtRate = executionAdapter.getUsdtToInrRate();
        const slicedPos = {
          ...pos,
          quantity: closeQty,
          allocated_balance: closedAllocated,
          ...(prevRemainingEntryFee > 0 ? { fee_entry: proratedEntryFee, fee_entry_prorated: true } : { fee_entry: undefined })
        };
        const simClose = coinDcxSimulator.calculateSimulatedClose(slicedPos, currentPrice, usdtRate, exitReason, {
          applySlippage: !executionAdapter.getIsLive()
        });
        pnl = simClose.netPnlInr;
        grossPnl = simClose.grossPnlInr;
        feeEntry = simClose.entryFeeInr;
        feeExit = simClose.exitFeeInr;
        fundingFee = simClose.fundingFeeInr;
        totalFees = simClose.totalFeesInr;
        pctReturn = simClose.netReturnPct;
        actualClosePrice = simClose.exitPrice;

        if (!executionAdapter.getIsLive()) {
          coinDcxSimulator.updateSimulatedBalance(pnl);
        }
      } else {
        const pnlRes = calcPositionPnl(
          pos.direction,
          pos.entry_price,
          currentPrice,
          closedAllocated,
          pos.leverage || 1,
          this.getSettings?.()
        );
        grossPnl = pnlRes.gross;
        totalFees = pnlRes.fees;
        feeEntry = Number((totalFees / 2).toFixed(4));
        feeExit = Number((totalFees / 2).toFixed(4));
        fundingFee = 0;
        pnl = pnlRes.net;
        pctReturn = pnlRes.netPct;
      }

      const cumulativeRealizedPnl = Number(((pos.realized_pnl || 0) + pnl).toFixed(2));
      const sizeRemainingPct = Math.max(0, Math.min(100, Math.round((remainingQty / Math.max(0.000001, originalQty)) * 100)));
      const slWasImproved = isLong ? newSl > (pos.sl || 0) : (pos.sl > 0 && newSl < pos.sl);

      // Stamp realized PnL & closedQty onto newly hit Fibonacci tiers
      let finalFibTiers = opts?.fibScaleTiers ?? pos.fibScaleTiers;
      if (Array.isArray(finalFibTiers) && exitReason.startsWith('FIB_')) {
        finalFibTiers = finalFibTiers.map((t: FibScaleTierState) => {
          if (t.hit && t.closedQty === undefined) {
            return {
              ...t,
              closedQty: Number(closeQty.toFixed(6)),
              realizedPnl: Number(pnl.toFixed(2))
            };
          }
          return t;
        });
      }

      // Update in-memory monitor immediately so rapid price ticks don't re-trigger
      const memPos = positionMonitor.getActivePositions().find(p => p.id === posId);
      if (memPos) {
        memPos.quantity = remainingQty;
        memPos.allocated_balance = Number(remainingAllocated.toFixed(2));
        if (prevRemainingEntryFee > 0) {
          (memPos as any).fee_entry = remainingEntryFee;
          (memPos as any).fee_entry_prorated = true;
        }
        memPos.sl = newSl;
        memPos.realized_pnl = cumulativeRealizedPnl;
        memPos.size_remaining_pct = sizeRemainingPct;
        memPos.initialTpHit = true;
        if (slWasImproved) memPos.trailing_stop_active = 1;
        if (isTp2Exit) memPos.tp2Hit = true;
        if (Array.isArray(finalFibTiers)) memPos.fibScaleTiers = finalFibTiers;
        writeLocalJson('positions.json', positionMonitor.getActivePositions());
        try { positionMonitor.onPositionsChanged?.(); } catch (_) {}
      }

      await safeUpdateDoc(posRef, {
        quantity: remainingQty,
        allocated_balance: Number(remainingAllocated.toFixed(2)),
        ...(prevRemainingEntryFee > 0 ? { fee_entry: remainingEntryFee, fee_entry_prorated: true } : {}),
        sl: newSl,
        realized_pnl: cumulativeRealizedPnl,
        size_remaining_pct: sizeRemainingPct,
        initialTpHit: true,
        ...(slWasImproved ? { trailing_stop_active: 1 } : {}),
        ...(isTp2Exit ? { tp2Hit: true } : {}),
        ...(Array.isArray(finalFibTiers) ? { fibScaleTiers: finalFibTiers } : {}),
        current_price: actualClosePrice
      });

      const logTag = exitReason.toLowerCase().replace(/[^a-z0-9_]/g, '').substring(0, 18) || 'partial';
      const logId = `${posId}_${logTag}_${Date.now()}`;
      const logRecord = {
        id: logId,
        parent_position_id: posId,
        symbol: pos.symbol,
        direction: pos.direction,
        strategy: pos.strategy || 'BINANCE_COMPOSITE',
        market_regime: pos.market_regime || null,
        strategyRegimeStatus: (pos as any).strategyRegimeStatus || 'IN_FAVOR',
        strategyRegimeFavorable: (pos as any).strategyRegimeFavorable ?? true,
        is_auto_regime: !!pos.is_auto_regime,
        frequency_preset: pos.frequency_preset || 'MEDIUM',
        macroColor: pos.macroColor || 'AMBER',
        macroLabel: pos.macroLabel || null,
        regimeConfidence: pos.regimeConfidence ?? 0,
        confidenceLevel: pos.confidenceLevel || 'Medium',
        tradeQuality: pos.tradeQuality || 'Medium',
        strategyPriority: pos.strategyPriority || 'P1',
        rrStruct: pos.rrStruct || '≥3.5',
        structuralRR: pos.structuralRR || 3.5,
        outcome: 'Partial',
        leverage: pos.leverage || 1,
        score_at_entry: pos.score_at_entry || 80,
        entry_price: pos.entry_price,
        close_price: actualClosePrice,
        profit: pnl,
        gross_profit: grossPnl,
        fee_entry: feeEntry,
        fee_exit: feeExit,
        funding_fee: fundingFee,
        total_fees: totalFees,
        pct_return: pctReturn,
        exit_reason: exitReason,
        closed_quantity: closeQty,
        remaining_quantity: remainingQty,
        size_remaining_pct: sizeRemainingPct,
        allocated_balance: Number(closedAllocated.toFixed(2)),
        margin_currency: isInrClose ? 'INR' : 'USDT',
        currency_symbol: isInrClose ? '₹' : '$',
        time_open: pos.time_open,
        time_close: new Date().toISOString()
      };
      await safeSetDoc(doc(db, 'trade_logs', logId), logRecord);
      appendLocalJsonl('trade_logs.jsonl', logRecord);

      const currentBalance = this.resolveAccountBalance();
      riskManager.recordTradeResult(pnl, currentBalance + pnl);
      this.onTradeClosed?.(pnl, pos, exitReason);

      // Send Telegram alert for partial TP / Fib scale-out
      telegramService.notifyPartialTp({
        id: pos.id,
        symbol: pos.symbol,
        direction: pos.direction,
        entry_price: pos.entry_price,
        allocated_balance: closedAllocated,
        sl: newSl
      }, currentPrice, pnl, pctReturn, closeQty, remainingQty).catch(() => {});

      return { pnl, newSl, remainingQty, sizeRemainingPct };
    } finally {
      this.processingPartial.delete(posId);
    }
  }

  public async closePosition(
    posId: string, 
    currentPrice: number, 
    exitReason: string, 
    extraDiagnostic?: { 
      mfe?: number; 
      mae?: number; 
      lifecycleState?: string; 
      retestStatus?: string; 
      outcomeClassification?: string; 
      triggerLevel?: number; 
      invalidationLevel?: number;
      retestDetails?: string;
      skipExchangeExecution?: boolean;
      executionStateOverride?: string;
      manualCloseCategory?: string | null;
      manualCloseReason?: string | null;
    }
  ) {
    if (this.processingClose.has(posId)) return null;
    this.processingClose.add(posId);

    try {
      const posRef = doc(db, 'positions', posId);
      let pos: any = null;
      const snapRes = await safeGetDoc(posRef);
      if (snapRes.exists && snapRes.data) {
        pos = snapRes.data;
      } else {
        pos = positionMonitor.getActivePositions().find(p => p.id === posId);
      }
    if (!pos) return null;
    
    if (pos.status !== 'OPEN') return null;

    // Immediately remove from active monitoring
    positionMonitor.removePosition(posId);

    // If live exchange mode is active, close live order (unless already closed on exchange via reconciliation)
    let liveCloseFillPrice = currentPrice;
    if (executionAdapter.getIsLive()) {
      if (!extraDiagnostic?.skipExchangeExecution) {
        try {
          const closeSide = pos.direction === 'LONG' ? 'sell' : 'buy';
          const closeRes: any = await executionAdapter.closeMarketPosition(pos.symbol, closeSide, pos.quantity, undefined, pos.leverage);
          const parsedClosePx = Number(closeRes?.avg_price || closeRes?.price || 0);
          if (parsedClosePx > 0) {
            liveCloseFillPrice = parsedClosePx;
          }
        } catch (err) {
          console.warn(`OMS: Live close position warning on ${pos.symbol}:`, err);
        }
      }

      // Capital preservation: cancel any lingering SL/TP orders on exchange so no orphaned order can trigger later
      try {
        const openOrders = await executionAdapter.fetchOpenOrders(pos.symbol);
        for (const order of openOrders) {
          const ordSym = String(order.symbol || '').replace(/_/g, '');
          const posSym = String(pos.symbol || '').replace(/_/g, '');
          if (ordSym === posSym || order.symbol === pos.symbol) {
            await executionAdapter.cancelOrder(pos.symbol, order.orderId || order.id);
          }
        }
      } catch (cancelErr) {
        console.warn(`OMS: Warning cancelling leftover open orders on ${pos.symbol} after close:`, cancelErr);
      }
    }

    const closeProvider = executionAdapter.getExchangeProvider();
    const isCoinDcx = closeProvider === 'COINDCX';
    const isCoinSwitch = closeProvider === 'COINSWITCH';
    const isInrProvider = isCoinDcx || isCoinSwitch;
    const marginCurr = isCoinSwitch ? 'INR' : executionAdapter.getMarginCurrency();
    const isInrClose = isInrProvider && marginCurr === 'INR';
    const isLong = pos.direction === 'LONG';

    let pnl = 0;
    let pctReturn = 0;
    let feeEntry = 0;
    let feeExit = 0;
    let fundingFee = 0;
    let totalFees = 0;
    let grossPnl = 0;
    let actualClosePrice = liveCloseFillPrice;

    if (isInrClose) {
      const usdtRate = executionAdapter.getUsdtToInrRate();
      const simClose = coinDcxSimulator.calculateSimulatedClose(pos, liveCloseFillPrice, usdtRate, exitReason, {
        applySlippage: !executionAdapter.getIsLive()
      });
      pnl = simClose.netPnlInr;
      grossPnl = simClose.grossPnlInr;
      pctReturn = simClose.netReturnPct;
      feeEntry = simClose.entryFeeInr;
      feeExit = simClose.exitFeeInr;
      fundingFee = simClose.fundingFeeInr;
      totalFees = simClose.totalFeesInr;
      actualClosePrice = simClose.exitPrice;

      if (!executionAdapter.getIsLive()) {
        coinDcxSimulator.updateSimulatedBalance(pnl);
      }
    } else {
      const pnlRes = calcPositionPnl(
        pos.direction,
        pos.entry_price,
        currentPrice,
        pos.allocated_balance || 0,
        pos.leverage || 1,
        this.getSettings?.()
      );
      grossPnl = pnlRes.gross;
      totalFees = pnlRes.fees;
      feeEntry = Number((totalFees / 2).toFixed(4));
      feeExit = Number((totalFees / 2).toFixed(4));
      pnl = pnlRes.net;
      pctReturn = pnlRes.netPct;
    }
      
    await safeUpdateDoc(posRef, {
      status: 'CLOSED',
      current_price: actualClosePrice,
      time_close: new Date().toISOString(),
      ...(extraDiagnostic?.executionStateOverride ? { execution_state: extraDiagnostic.executionStateOverride } : {})
    });
    
    const baseSlForR = (pos.initial_sl && pos.initial_sl > 0) ? pos.initial_sl : (pos.sl || 0);
    const riskAmount = Math.abs(pos.entry_price - baseSlForR);
    const realized_r = riskAmount > 0 ? ((isLong ? (actualClosePrice - pos.entry_price) : (pos.entry_price - actualClosePrice)) / riskAmount) : 0;

    let outcome: 'Full 1:3' | 'Partial' | 'Scratch' | 'Loss' = 'Loss';
    const upperReason = (exitReason || '').toUpperCase();
    const scratchThreshold = (pos.allocated_balance || 100) * 0.005;
    if (pnl > 0) {
      if (upperReason.includes('TP3') || upperReason.includes('_FULL') || realized_r >= 2.8) {
        outcome = 'Full 1:3';
      } else if (pnl <= scratchThreshold) {
        outcome = 'Scratch';
      } else {
        outcome = 'Partial';
      }
    } else if (Math.abs(pnl) <= scratchThreshold || upperReason.includes('BE') || upperReason.includes('TRAIL_BE')) {
      outcome = 'Scratch';
    } else {
      outcome = 'Loss';
    }

    const mfeVal = extraDiagnostic?.mfe ?? (pos as any).mfe ?? null;
    const maeVal = extraDiagnostic?.mae ?? (pos as any).mae ?? null;

    // Phase 3A Deliverable 5 (Strictly Logging-Only Execution-Cost Telemetry):
    // Queries CoinSwitch DMA closed-PnL & funding ledger read-only (bounded timeout) to log
    // realized fill price, slippage, Binance/CoinSwitch basis, actual fees, and reconciled PnL.
    // Does NOT modify pnl, grossPnl, totalFees, exitReason, or riskManager accounting.
    const binanceExitRefPrice = priceStream.getPrice(pos.symbol) ?? null;
    const isReconciliationClose = extraDiagnostic?.executionStateOverride === 'CLOSED_BY_RECONCILIATION';
    let dmaClosedTelemetry: Awaited<ReturnType<typeof executionAdapter.fetchCoinSwitchClosedPnlTelemetry>> = null;
    if (executionAdapter.getIsLive() && isCoinSwitch) {
      try {
        const openMs = pos.time_open ? new Date(pos.time_open).getTime() : undefined;
        dmaClosedTelemetry = await Promise.race([
          executionAdapter.fetchCoinSwitchClosedPnlTelemetry(pos.symbol, { sinceMs: openMs }),
          new Promise<null>(resolve => setTimeout(() => resolve(null), 2500)),
        ]);
      } catch {
        dmaClosedTelemetry = null;
      }
    }

    const observedActualExitFill =
      dmaClosedTelemetry && dmaClosedTelemetry.avgExitPrice > 0
        ? dmaClosedTelemetry.avgExitPrice
        : (executionAdapter.getIsLive() && !extraDiagnostic?.skipExchangeExecution && liveCloseFillPrice !== currentPrice && liveCloseFillPrice > 0)
        ? liveCloseFillPrice
        : null;

    const closeTelemetry = buildCloseTelemetryFields({
      direction: pos.direction === 'SHORT' ? 'SHORT' : 'LONG',
      signalExitPrice: currentPrice,
      binanceExitRefPrice,
      actualExitFillPrice: observedActualExitFill,
      actualEntryFillPrice: dmaClosedTelemetry?.avgEntryPrice ?? (pos as any).actual_entry_fill_price ?? null,
      actualEntryFeeUsdt: dmaClosedTelemetry?.openFeeUsdt ?? null,
      actualExitFeeUsdt: dmaClosedTelemetry?.closeFeeUsdt ?? null,
      actualFundingUsdt: dmaClosedTelemetry?.fundingUsdt ?? null,
      exchangeClosedPnlUsdt: dmaClosedTelemetry?.closedPnlUsdt ?? null,
      usdtToInrRate: executionAdapter.getUsdtToInrRate(),
      isInr: isInrClose,
      isLive: executionAdapter.getIsLive(),
      isReconciliationClose,
    });

    const entryTelemetryCarry = {
      signal_entry_price: (pos as any).signal_entry_price ?? pos.entry_price ?? null,
      binance_entry_ref_price: (pos as any).binance_entry_ref_price ?? null,
      actual_entry_fill_price: dmaClosedTelemetry?.avgEntryPrice ?? (pos as any).actual_entry_fill_price ?? null,
      realized_entry_slippage_bps: (pos as any).realized_entry_slippage_bps ?? null,
      binance_coinswitch_entry_basis_bps: (pos as any).binance_coinswitch_entry_basis_bps ?? null,
      actual_exchange_fee_rate_entry: (pos as any).actual_exchange_fee_rate_entry ?? null,
    };

    await safeSetDoc(doc(db, 'trade_logs', posId), {
      id: posId,
      symbol: pos.symbol,
      direction: pos.direction,
      strategy: pos.strategy || this.getSettings?.()?.activeStrategy || 'TREND_PULLBACK',
      market_regime: pos.market_regime || null,
      regimeAtEntry: pos.market_regime || null,
      strategyRegimeStatus: (pos as any).strategyRegimeStatus || 'IN_FAVOR',
      strategyRegimeFavorable: (pos as any).strategyRegimeFavorable ?? true,
      is_auto_regime: !!pos.is_auto_regime,
      frequency_preset: pos.frequency_preset || 'MEDIUM',
      macroColor: pos.macroColor || 'AMBER',
      macroLabel: pos.macroLabel || null,
      regimeConfidence: pos.regimeConfidence ?? 0,
      confidenceLevel: pos.confidenceLevel || 'Medium',
      tradeQuality: pos.tradeQuality || 'Medium',
      strategyPriority: pos.strategyPriority || 'P1',
      rrStruct: pos.rrStruct || '≥3.5',
      structuralRR: pos.structuralRR || 3.5,
      outcome,
      leverage: pos.leverage || 1,
      score_at_entry: pos.score_at_entry || 80,
      entry_price: pos.entry_price,
      close_price: actualClosePrice,
      sl: pos.sl,
      tp1: pos.tp1,
      tp2: pos.tp2,
      tp3: pos.tp3,
      mfe: mfeVal,
      mae: maeVal,
      lifecycleState: extraDiagnostic?.lifecycleState || pos.lifecycleState || null,
      retestStatus: extraDiagnostic?.retestStatus || pos.retestStatus || null,
      outcomeClassification: extraDiagnostic?.outcomeClassification || pos.outcomeClassification || null,
      triggerLevel: extraDiagnostic?.triggerLevel ?? pos.triggerLevel ?? null,
      invalidationLevel: extraDiagnostic?.invalidationLevel ?? pos.invalidationLevel ?? null,
      retestDetails: extraDiagnostic?.retestDetails || pos.retestDetails || null,
      signalCandleTime: pos.signalCandleTime || null,
      profit: pnl,
      gross_profit: grossPnl,
      fee_entry: feeEntry,
      fee_exit: feeExit,
      funding_fee: fundingFee,
      total_fees: totalFees,
      allocated_balance: Number((pos.allocated_balance || 0).toFixed(2)),
      margin_currency: isInrClose ? 'INR' : 'USDT',
      currency_symbol: isInrClose ? '₹' : '$',
      is_simulation: !executionAdapter.getIsLive(),
      coindcx_pair: isCoinDcx ? executionAdapter.toCoinDcxFuturesPair(pos.symbol) : pos.symbol,
      pct_return: pctReturn,
      exit_reason: exitReason,
      manual_close_category: extraDiagnostic?.manualCloseCategory ?? null,
      manual_close_reason: extraDiagnostic?.manualCloseReason ?? null,
      execution_state: extraDiagnostic?.executionStateOverride || (pos as any).execution_state || null,
      ...entryTelemetryCarry,
      ...closeTelemetry,
      time_open: pos.time_open,
      time_close: new Date().toISOString()
    });

    try {
      const riskAmount = Math.abs(pos.entry_price - (pos.sl || 0));
      const realized_r = riskAmount > 0 ? ((isLong ? (actualClosePrice - pos.entry_price) : (pos.entry_price - actualClosePrice)) / riskAmount) : 0;
      const logLine = JSON.stringify({
        id: posId,
        timestamp: new Date().toISOString(),
        time_open: pos.time_open || pos.timestamp,
        time_close: new Date().toISOString(),
        symbol: pos.symbol,
        direction: pos.direction,
        leverage: pos.leverage || 1,
        passed_gates: true,
        reject_reason: null,
        entry_price: pos.entry_price,
        sl: pos.sl,
        close_price: actualClosePrice,
        profit: pnl,
        gross_profit: grossPnl,
        fee_entry: feeEntry,
        fee_exit: feeExit,
        funding_fee: fundingFee,
        total_fees: totalFees,
        allocated_balance: Number((pos.allocated_balance || 0).toFixed(2)),
        margin_currency: isInrClose ? 'INR' : 'USDT',
        currency_symbol: isInrClose ? '₹' : '$',
        is_simulation: !executionAdapter.getIsLive(),
        coindcx_pair: isCoinDcx ? executionAdapter.toCoinDcxFuturesPair(pos.symbol) : pos.symbol,
        pct_return: pctReturn,
        realized_r,
        mfe: mfeVal,
        mae: maeVal,
        exit_reason: exitReason,
        manual_close_category: extraDiagnostic?.manualCloseCategory ?? null,
        manual_close_reason: extraDiagnostic?.manualCloseReason ?? null,
        execution_state: extraDiagnostic?.executionStateOverride || (pos as any).execution_state || null,
        strategy: pos.strategy,
        market_regime: pos.market_regime,
        ...entryTelemetryCarry,
        ...closeTelemetry,
        strategy_version: 'v2.2_regime_gated'
      }) + '\n';
      fs.appendFileSync(path.join(process.cwd(), 'data', 'trade_logs.jsonl'), logLine);
    } catch(e) {}

    const currentBalance = this.resolveAccountBalance();
    riskManager.recordTradeResult(pnl, currentBalance + pnl);
    this.onTradeClosed?.(pnl, pos, exitReason);

    return pnl;
  } finally {
    this.processingClose.delete(posId);
  }
}
}

export const oms = new OMS();

