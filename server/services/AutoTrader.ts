import fs from 'fs';
import path from 'path';
import { db } from '../firebase.js';
import { doc, getDoc, setDoc, collection, query, where, getDocs, deleteDoc } from 'firebase/firestore';
import { oms } from './OMS.js';
import { positionMonitor } from './PositionMonitor.js';
import { isQuotaExhausted, markQuotaExhausted, safeSetDoc, safeDeleteDoc, safeGetDoc, safeGetDocs, isQuotaError, readLocalJson, writeLocalJson } from './firestoreSafe.js';

import { telegramService } from './TelegramService.js';
import { riskManager } from './RiskManager.js';
import { executionAdapter } from './ExecutionAdapter.js';
import { writeSignalAudit, getSignalAudits } from './SignalAuditService.js';
import { heatmapService } from './HeatmapService.js';
import { reconciliationWorker } from './PositionReconciliationWorker.js';
import { priceStream } from './PriceStream.js';
import { coinDcxSimulator } from './CoinDcxSimulator.js';
import { executionAnalyticsService } from './ExecutionAnalyticsService.js';
import { calculateEMA, calculateATR, calculateRSI, calculateADX, calculateBollingerBands, calculateSMA, calculateSlope, classifySlope, evaluate4HHtfBias } from '../../src/utils/indicators.js';
import { HtfBiasData } from '../../src/types.js';
import { evaluateLiquiditySweepReversal } from '../../src/utils/strategies/liquiditySweepReversal.js';
import { evaluateSmcHighProbability } from '../../src/utils/strategies/smcHighProbability.js';
import { evaluateTrendPullback } from '../../src/utils/strategies/trendPullback.js';
import { evaluateMulticoinScalperPro } from '../../src/utils/strategies/multicoinScalperPro.js';
import { evaluateCoilBreakout } from '../../src/utils/strategies/coilBreakout.js';
import { evaluateOrderBlockStrategy } from '../../src/utils/strategies/orderBlockStrategy.js';
import { evaluateVcbStrategy } from '../../src/utils/strategies/vcbStrategy.js';
import { evaluateRangeRegime, checkTwoCandleReversalSetup, Candle } from '../../src/utils/strategies/rangeRegimeStrategy.js';
import { DEFAULTS as RANGE_REGIME_DEFAULTS } from '../../src/utils/strategies/rangeRegime.config.js';
import { dropFormingCandle } from '../../src/utils/candles.js';
import { evaluateRegimeLayer2, evaluateTradeabilityLayer3, evaluateDirectionBias, getRecommendedRegimeDirection, calcRoundTripFeePct } from '../../src/utils/regimeEngine.js';
import { Mode, Habitat, REGIME_MAP } from '../../src/utils/strategies/lsr.config.js';
import { 
  DEFAULT_STRATEGY_BUCKET, 
  classifyBtcMacroRegime,
  classifyMarketRegime, 
  getEligibleBucketStrategies, 
  StrategyBucketItem,
  GlobalMarketRegime,
  MarketBreadthStats,
  RegimeClassificationResult,
  MarketRegimeType,
  STRATEGIES_BY_REGIME,
  filterDeletedStrategies,
  sanitizeRegimeStrategyMatrix
} from '../../src/utils/strategyBucket.js';
import { DEFAULT_SETTINGS, validateSettings, migrateSettings } from '../../src/shared/settingsSchema.js';
import { extractFibSwingAnchors } from '../../src/shared/fibExtensionScaler.js';
import { evaluateSniperEntryPrecision } from '../../src/utils/sniperEntryPrecision.js';
import { isExcludedFromCryptoUniverse, isTokenizedEquityPerp } from '../../src/shared/symbolFilters.js';
import {
  evaluateRangeProximityGuard,
  evaluateBtcCounterSpikeVeto,
  evaluateHighVolWhipsawCushion,
  evaluateMacroMarketFavorability,
  computeSafeMaxRiskInr
} from '../../src/shared/executionGuards.js';
import { analyzeTradeLogAccuracy } from '../../src/shared/tradeLogUtils.js';

export interface ServerBotSettings {
  autoTradeEnabled: boolean;
  autoTradeThreshold: number;
  tradeFrequency?: 'LOW' | 'MEDIUM' | 'HIGH';
  activeStrategy: 'BINANCE_COMPOSITE' | 'DELTA_CLIMAX' | 'VOLATILITY_COMPRESSION' | 'TREND_PULLBACK' | 'EARLY_COIL_BREAKOUT' | 'COIL_BREAKOUT' | 'AUTO_REGIME' | 'LIQUIDITY_SWEEP_REVERSAL' | 'SMC_LIQUIDITY' | 'MULTICOIN_SCALPER_PRO' | string;
  activeStrategies?: string[];
  deletedStrategies?: string[];
  strategySizeMultipliers?: Record<string, number>;
  strategyProbationMinAutoWins?: Record<string, number>;
  customStrategies?: any[];
  strategyBucket?: StrategyBucketItem[];
  useGlobalBtcFilter?: boolean;
  globalFilterSymbol?: 'BTCUSDT' | 'BTC_ETH';
  layer3TradeabilityGateEnabled?: boolean;
  blockLowQualityTrades?: boolean;
  earlyBreakevenAtR?: number;
  fibScalingEnabled?: boolean;
  fibScalingAnchorMode?: 'AUTO' | 'SWING_IMPULSE' | 'RISK_IMPULSE';
  fibScalingOverrideTp?: boolean;
  fibAutoLockStopLoss?: boolean;
  fibSlLockBufferPct?: number;
  fibScaleTiers?: any[];
  maxFeeDragPctOf1R?: number;
  regimeDirectionEnforced?: boolean; // Strictly enforce trades only in the recommended direction by regime
  telegramBotToken: string;
  telegramChatId: string;
  binanceApiKey?: string;
  binanceApiSecret?: string;
  binanceTestnet?: boolean;
  coinswitchApiKey?: string;
  coinswitchApiSecret?: string;
  maxTradeMarginInr?: number;
  maxRiskPerTradeInr?: number;
  enforceInrCapsInLive?: boolean;
  leverage: number;
  autoAdjustLeverageToSl?: boolean;
  slPctOfAllocatedMargin?: number;
  maxAutoLeverage?: number;
  positionSizePct: number;
  accountRiskPct?: number;
  maxConcurrentTrades: number;
  timeframe: string;
  // SMC Strategy Settings
  smcHtfResolution?: '1H' | '4H' | '1D';
  smcStructureLen?: number;
  smcWickRatio?: number;
  smcMinSweepWickPct?: number;
  smcDispAtrMult?: number;
  smcAtrLen?: number;
  smcSweepConfirmWindow?: number;
  smcVolAvgLen?: number;
  smcVolMult?: number;
  smcFvgAfterMssWindow?: number;
  smcObLookback?: number;
  smcUseKillZone?: boolean;
  smcKillZoneStart?: string;
  smcKillZoneEnd?: string;
  smcAtrStopMult?: number;
  smcRrRatio?: number;
  coinCount?: number;
  scanInterval?: number;
  startingBalance?: number;
  demoBalance?: number;
  coindcxSimulationMode?: boolean;
  coindcxDemoBalanceInr?: number;
  coindcxStartingBalanceInr?: number;
  equitySnapshots?: any[];
  theme?: string;
  min24hVolume?: number;
  maxFundingRate?: number;
  maxSpread?: number;
  emaFastPeriod?: number;
  emaSlowPeriod?: number;
  emaTrendPeriod?: number;
  emaCrossLookback?: number;
  rsiPeriod?: number;
  rsiLongMin?: number;
  rsiLongMax?: number;
  rsiShortMin?: number;
  rsiShortMax?: number;
  macdFast?: number;
  macdSlow?: number;
  macdSignal?: number;
  adxPeriod?: number;
  adxTrendThreshold?: number;
  superTrendPeriod?: number;
  superTrendMultiplier?: number;
  volumeMultiplier?: number;
  fibLookback?: number;
  atrPeriod?: number;
  dailyLossLimitPct?: number;
  maxDrawdownPct?: number;
  maxExposurePct?: number;
  maxAccountExposureMultiplier?: number;
  maxConsecutiveLosses?: number;
  minLiqBuffer?: number;
  minStopDistancePct?: number;
  maxStopDistancePct?: number;
  minRRRatio?: number;
  killSwitchActive?: boolean;
  enforceStrictSl?: boolean;
  maxTradesPerDay?: number;
  tradeCooldownMinutes?: number;
  postSlCooldownMinutes?: number;
  antiWhipsawEnabled?: boolean;
  maxConsecutiveLossesPerSymbol?: number;
  consecutiveLossQuarantineMinutes?: number;
  correlationFilterEnabled?: boolean;
  maxCorrelation?: number;
  btcMacroRegimeFilter?: boolean;
  tp1AtrMultiple?: number;
  tp2AtrMultiple?: number;
  tp3FibLevel?: number;
  slAtrMultiple?: number;
  trailingStopActivation?: string;
  trailActivationR?: number;
  timeBasedExitEnabled?: boolean;
  timeBasedExitCandles?: number;
  alertOnNewSignal?: boolean;
  alertOnTradeExecuted?: boolean;
  alertOnTpHit?: boolean;
  alertOnSlHit?: boolean;
  alertOnTsMoved?: boolean;
  alertOnDailyLossLimit?: boolean;
  alertOnRangingDetected?: boolean;
  // Climax Reversal Parameters
  crEnabled?: boolean;
  crClimaxLookback?: number;
  crEmaFast?: number;
  crEmaContext?: number;
  crEmaBaseline?: number;
  crAtrPeriod?: number;
  crMinOverextensionAtr?: number;
  crMinAtrVsAverage?: number;
  crAtrAveragePeriod?: number;
  crMinRejectionWickRatio?: number;
  crMinClimaxRangeRatio?: number;
  crMinStopDistanceAtr?: number;
  crMinRewardRisk?: number;
  // 3Commas Multicoin Scalper PRO (SwissAlgo) Settings
  multicoinProfile?: '5m_SCALP' | '15m_SWING';
  multicoinFilterStables?: boolean;
  multicoinMin24hVolumeUsdt?: number;
  multicoinMaxSpreadPct?: number;
  multicoinMinAtrPct?: number;
  multicoinMaxAtrPct?: number;
  multicoinMaxSingleBarPct?: number;
  multicoinEmaFast?: number;
  multicoinEmaMid?: number;
  multicoinEmaSlow?: number;
  multicoinRequireVwap?: boolean;
  multicoinRsiPeriod?: number;
  multicoinRsiLongMin?: number;
  multicoinRsiLongMax?: number;
  multicoinRsiShortMin?: number;
  multicoinRsiShortMax?: number;
  multicoinMinVolRatio?: number;
  multicoinAdxThreshold?: number;
  multicoinTp1Pct?: number;
  multicoinTp2Pct?: number;
  multicoinSlAtrMult?: number;
  multicoinRiskPerTrade?: number;
  multicoinTimeExitMinutes?: number;
  multicoinUseHtfFilter?: boolean;
  multicoinHtfEmaFast?: number;
  multicoinHtfEmaSlow?: number;
  [key: string]: any;
}

export const DEFAULT_SERVER_SETTINGS: ServerBotSettings = {
  ...DEFAULT_SETTINGS,
  strategyBucket: DEFAULT_STRATEGY_BUCKET,
} as ServerBotSettings;

export const CREDENTIAL_FIELDS = [
  'telegramBotToken',
  'telegramChatId',
  'binanceApiKey',
  'binanceApiSecret',
  'coindcxApiKey',
  'coindcxApiSecret',
  'coinswitchApiKey',
  'coinswitchApiSecret',
  'githubPat',
] as const;

const CREDENTIAL_FIELD_SET = new Set<string>(CREDENTIAL_FIELDS);

/**
 * Prepares a settings payload for Firestore `{ merge: true }` writes.
 * Strips empty/whitespace credential fields unless explicitly cleared, so a default-initialized
 * instance or normal settings update can NEVER erase saved API keys in Firestore.
 */
export function buildFirestoreSettingsPayload(
  settings: Record<string, any>,
  allowEmptyCredentialKeys?: Set<string>
): Record<string, any> {
  const payload: Record<string, any> = {};
  for (const [k, v] of Object.entries(settings)) {
    if (v === undefined) continue;
    if (CREDENTIAL_FIELD_SET.has(k)) {
      const isEmptyStr = typeof v === 'string' && v.trim() === '';
      if (isEmptyStr && !allowEmptyCredentialKeys?.has(k)) {
        continue;
      }
    }
    payload[k] = v;
  }
  return payload;
}

export class AutoTrader {
  private settings: ServerBotSettings = { ...DEFAULT_SERVER_SETTINGS };
  private savedVersion: number = 1;
  private configVersion: number = 1;
  private lastScanAt: number = 0;
  private cycleSettings: ServerBotSettings = { ...DEFAULT_SERVER_SETTINGS };
  private updatedAt: string = new Date().toISOString();
  private pendingFirestoreSettingsSync = false;
  private firestoreSettingsRetryTimer: NodeJS.Timeout | null = null;
  private firestoreSettingsReloadTimer: NodeJS.Timeout | null = null;
  private settingsLoaded = false;
  private settingsLoadedPromise: Promise<ServerBotSettings> | null = null;
  private hasLoadedFromFirestore = false;

  private isRunning = false;
  private loopInterval: NodeJS.Timeout | null = null;
  private klineCache = new Map<string, { time: number; klines: any[] }>();
  private pendingSymbols = new Set<string>();
  private pendingSmcSetups = new Map<string, any>();
  private tradeCooldowns = new Map<string, number>();
  private lastTradedSignal = new Map<string, number>();

  // Capital Protection & Trade Management State
  private symbolLastTradeClose = new Map<string, { closeTime: number; exitReason: string; pnl: number; direction: string }>();
  private symbolLastLoss = new Map<string, { closeTime: number; direction: string; exitReason: string }>();
  private symbolConsecutiveLosses = new Map<string, number>();
  private symbolQuarantineUntil = new Map<string, { until: number; reason: string }>();
  private accountRecentLosses: number[] = [];
  private accountCircuitBreakerUntil = 0;
  private strategyRecentLosses = new Map<string, number[]>();
  private strategyPausedUntil = new Map<string, number>();
  private directionRecentLosses = new Map<'LONG' | 'SHORT', number[]>();
  private directionPausedUntil = new Map<'LONG' | 'SHORT', number>();
  private liveAutomatedWinsByStrategy = new Map<string, number>();
  private regimeHistory = new Map<string, string[]>();
  private lsrHysteresisStates = new Map<string, { prevFavorable: boolean; barsAboveEnter: number }>();
  private cachedTopSymbols: string[] = [];
  private symbolRegimeStates = new Map<string, {
    candidateRegime: MarketRegimeType;
    confirmedRegime: MarketRegimeType | null;
    consecutiveBars: number;
    latchedBarsRemaining: number;
    lastCandleTime: number;
  }>();
  private symbolRegimeClassification = new Map<string, RegimeClassificationResult>();
  private cachedGlobalRegime: GlobalMarketRegime | null = null;
  public lastTargetStrategies: string[] | null = null;
  private lastGlobalRegimeTime = 0;
  private rateLimitedUntil = 0;
  private lastLiquidityRefreshTime = 0;
  private tickerLiquidityMap = new Map<string, { quoteVolume: number; bid: number; ask: number; spreadBps: number; fundingRate?: number; lastPrice?: number; lastPriceTime?: number; lastUpdate: number }>();
  private restTickerPriceCache = new Map<string, number>();
  private restTickerPriceCacheTime = 0;
  private tickerVolumeIsSpotFallback = false;
  private lastLogKey = new Map<string, number>();
  private pendingRegime: MarketRegimeType | null = null;
  private pendingRegimeConsecutiveCycles: number = 0;
  public noTickerSymbols: string[] = [];

  public getNoTickerSymbols(): string[] {
    return this.noTickerSymbols;
  }

  public async getPriceForSymbol(sym: string): Promise<number | undefined> {
    const wsPrice = priceStream.getPrice(sym);
    if (wsPrice && wsPrice > 0) return wsPrice;

    // 1. Cached 24h-ticker lastPrice if age < 60s
    const liq = this.tickerLiquidityMap.get(sym);
    if (liq && liq.lastPrice && liq.lastPrice > 0 && (Date.now() - (liq.lastPriceTime || liq.lastUpdate) < 60000)) {
      return liq.lastPrice;
    }

    // 2. Cached REST /fapi/v1/ticker/price (no symbol param) for 10s
    const now = Date.now();
    if (now - this.restTickerPriceCacheTime > 10000 || this.restTickerPriceCache.size === 0) {
      try {
        const res = await fetch('https://fapi.binance.com/fapi/v1/ticker/price');
        if (res.ok) {
          const list: any = await res.json();
          if (Array.isArray(list)) {
            this.restTickerPriceCache.clear();
            for (const item of list) {
              if (item.symbol && item.price) {
                const p = parseFloat(item.price);
                if (!isNaN(p) && p > 0) {
                  this.restTickerPriceCache.set(item.symbol, p);
                }
              }
            }
            this.restTickerPriceCacheTime = now;
          }
        }
      } catch (e) {}
    }

    const restPrice = this.restTickerPriceCache.get(sym);
    if (restPrice && restPrice > 0) return restPrice;

    return undefined;
  }

  public async refreshLiquidityData(): Promise<void> {
    const now = Date.now();
    if (now - this.lastLiquidityRefreshTime < 15000) return;

    try {
      let usedSpotMirror = false;
      let res = await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr');
      if (!res.ok) {
        const mirrorRes = await fetch('https://data-api.binance.vision/api/v3/ticker/24hr');
        if (mirrorRes.ok) {
          res = mirrorRes;
          usedSpotMirror = true;
        } else {
          const spotRes = await fetch('https://api.binance.com/api/v3/ticker/24hr');
          if (spotRes.ok) {
            res = spotRes;
            usedSpotMirror = true;
          }
        }
      }

      if (res.ok) {
        this.tickerVolumeIsSpotFallback = usedSpotMirror;
        const data: any = await res.json();
        for (const item of data) {
          if (item.symbol) {
            const existing = this.tickerLiquidityMap.get(item.symbol) || { quoteVolume: 0, bid: 0, ask: 0, spreadBps: 0, lastUpdate: 0 };
            existing.quoteVolume = parseFloat(item.quoteVolume || '0');
            if (item.lastPrice) {
              const lp = parseFloat(item.lastPrice);
              if (!isNaN(lp) && lp > 0) {
                existing.lastPrice = lp;
                existing.lastPriceTime = Date.now();
              }
            }
            existing.lastUpdate = Date.now();
            this.tickerLiquidityMap.set(item.symbol, existing);
          }
        }
      }

      let bookRes = await fetch('https://fapi.binance.com/fapi/v1/ticker/bookTicker');
      if (!bookRes.ok) {
        const mirrorBook = await fetch('https://data-api.binance.vision/api/v3/ticker/bookTicker');
        if (mirrorBook.ok) bookRes = mirrorBook;
      }

      if (bookRes.ok) {
        const bookData: any = await bookRes.json();
        for (const b of bookData) {
          if (b.symbol) {
            const bid = parseFloat(b.bidPrice || '0');
            const ask = parseFloat(b.askPrice || '0');
            const mid = (bid + ask) / 2;
            const spreadBps = mid > 0 ? ((ask - bid) / mid) * 10000 : 0;
            const existing = this.tickerLiquidityMap.get(b.symbol) || { quoteVolume: 0, bid: 0, ask: 0, spreadBps: 0, lastUpdate: 0 };
            existing.bid = bid;
            existing.ask = ask;
            existing.spreadBps = spreadBps;
            existing.lastUpdate = Date.now();
            this.tickerLiquidityMap.set(b.symbol, existing);
          }
        }
      }

      try {
        const premRes = await fetch('https://fapi.binance.com/fapi/v1/premiumIndex');
        if (premRes.ok) {
          const premData: any = await premRes.json();
          const list = Array.isArray(premData) ? premData : [premData];
          for (const p of list) {
            if (p.symbol) {
              const existing = this.tickerLiquidityMap.get(p.symbol) || { quoteVolume: 0, bid: 0, ask: 0, spreadBps: 0, lastUpdate: 0 };
              if (p.lastFundingRate !== undefined) {
                existing.fundingRate = parseFloat(p.lastFundingRate || '0');
              }
              existing.lastUpdate = Date.now();
              this.tickerLiquidityMap.set(p.symbol, existing);
            }
          }
        }
      } catch (err) {}

      this.lastLiquidityRefreshTime = Date.now();
    } catch (e) {
      // Graceful non-blocking catch
    }
  }

  /**
   * 2-Candle Regime Hysteresis (Persistent) & Event Regime Latching (Breakout/Exhaustion)
   * with Hard No-Trade Zone Gate (TRANSITION/PANIC/DEAD_VOLUME/UNCLEAR)
   */
  private updateAndCheckRegimeConfirmation(
    symbol: string,
    detectedRegime: MarketRegimeType,
    closedCandleTime: number
  ): { confirmed: boolean; regime: MarketRegimeType | null; reason?: string } {
    let state = this.symbolRegimeStates.get(symbol);
    if (!state) {
      state = {
        candidateRegime: detectedRegime,
        confirmedRegime: null,
        consecutiveBars: 1,
        latchedBarsRemaining: 0,
        lastCandleTime: closedCandleTime
      };
      this.symbolRegimeStates.set(symbol, state);
    }

    const previousConfirmed = state.confirmedRegime;

    // Hard No-Trade Zone (Immediate Veto)
    if (detectedRegime === 'TRANSITION' || detectedRegime === 'PANIC' || detectedRegime === 'DEAD_VOLUME' || detectedRegime === 'UNCLEAR') {
      state.confirmedRegime = null;
      state.latchedBarsRemaining = 0;
      state.consecutiveBars = 0;
      state.candidateRegime = detectedRegime;
      state.lastCandleTime = closedCandleTime;

      if (previousConfirmed && previousConfirmed !== detectedRegime) {
        positionMonitor.handleRegimeTransition(
          symbol,
          previousConfirmed,
          detectedRegime,
          this.cachedGlobalRegime?.macroColor || 'GREEN'
        ).catch(() => {});
      }

      return { 
        confirmed: false, 
        regime: detectedRegime, 
        reason: `Hard Veto: Current regime is in un-tradable state '${detectedRegime}'` 
      };
    }

    const isEventRegime = detectedRegime === 'BREAKOUT_UP' || 
                          detectedRegime === 'BREAKOUT_DOWN' || 
                          detectedRegime === 'EXHAUSTION_UP' || 
                          detectedRegime === 'EXHAUSTION_DOWN';

    if (state.lastCandleTime !== closedCandleTime) {
      // Candle closed: advance bar counter
      state.lastCandleTime = closedCandleTime;

      if (isEventRegime) {
        // Event regimes are 1-bar trigger events: latch for 3 bars to allow strategy execution window
        state.candidateRegime = detectedRegime;
        state.confirmedRegime = detectedRegime;
        state.latchedBarsRemaining = 3;
        state.consecutiveBars = 1;

        if (previousConfirmed && previousConfirmed !== detectedRegime) {
          positionMonitor.handleRegimeTransition(
            symbol,
            previousConfirmed,
            detectedRegime,
            this.cachedGlobalRegime?.macroColor || 'GREEN'
          ).catch(() => {});
        }

        return { confirmed: true, regime: detectedRegime };
      }

      // Check if existing event regime is still latched
      if (state.latchedBarsRemaining > 0) {
        state.latchedBarsRemaining -= 1;
        if (state.latchedBarsRemaining > 0 && state.confirmedRegime) {
          return { confirmed: true, regime: state.confirmedRegime };
        }
      }

      // Persistent regimes (TRENDING_UP, TRENDING_DOWN, RANGING) require 2 closed bars hysteresis
      if (state.candidateRegime === detectedRegime) {
        state.consecutiveBars += 1;
        if (state.consecutiveBars >= 2) {
          state.confirmedRegime = detectedRegime;
          if (previousConfirmed && previousConfirmed !== detectedRegime) {
            positionMonitor.handleRegimeTransition(
              symbol,
              previousConfirmed,
              detectedRegime,
              this.cachedGlobalRegime?.macroColor || 'GREEN'
            ).catch(() => {});
          }
        }
      } else {
        state.candidateRegime = detectedRegime;
        state.consecutiveBars = 1;
        state.confirmedRegime = null;
      }
    } else {
      // Same candle tick
      if (isEventRegime && (!state.confirmedRegime || state.confirmedRegime !== detectedRegime)) {
        state.candidateRegime = detectedRegime;
        state.confirmedRegime = detectedRegime;
        state.latchedBarsRemaining = 3;
        state.consecutiveBars = 1;

        if (previousConfirmed && previousConfirmed !== detectedRegime) {
          positionMonitor.handleRegimeTransition(
            symbol,
            previousConfirmed,
            detectedRegime,
            this.cachedGlobalRegime?.macroColor || 'GREEN'
          ).catch(() => {});
        }

        return { confirmed: true, regime: detectedRegime };
      }
    }

    if (!state.confirmedRegime) {
      return { 
        confirmed: false, 
        regime: null, 
        reason: `Regime Hysteresis Pending: '${state.candidateRegime}' has ${state.consecutiveBars}/2 closed bars` 
      };
    }

    return { confirmed: true, regime: state.confirmedRegime };
  }

  /**
   * Higher-Timeframe (1H) Directional Agreement Filter
   * Higher-Timeframe (4H / 1H) Directional Agreement Gate:
   * Uses 4H SMA/EMA slope logic and price alignment to filter counter-trend trades.
   * Enforces strictly closed bars and data freshness (<300 min for 4H, <75 min for 1H)
   */
  public async checkHtfAgreement(
    symbol: string, 
    direction: 'LONG' | 'SHORT'
  ): Promise<{ passed: boolean; reason?: string; htfBias?: string }> {
    try {
      // Prioritize 4H Higher Timeframe for macro directional bias, fallback to 1H if 4H history is brief
      let htfKlines = await this.getKlines(symbol, '4h');
      let tfUsed = '4H';
      if (!htfKlines || htfKlines.length < 30) {
        htfKlines = await this.getKlines(symbol, '1h');
        tfUsed = '1H';
      }
      if (!htfKlines || htfKlines.length < 30) {
        return { passed: false, reason: `HTF (${tfUsed}) candle history unavailable (<30 bars). Vetoed for data integrity.`, htfBias: 'NEUTRAL' };
      }
      const closedHtf = dropFormingCandle(htfKlines, tfUsed.toLowerCase());
      const lastClosed = closedHtf[closedHtf.length - 1];
      if (!lastClosed) {
        return { passed: false, reason: `HTF (${tfUsed}) closed candle missing. Vetoed for data integrity.`, htfBias: 'NEUTRAL' };
      }
      const TF_MS_MAP: Record<string, number> = {
        '15m': 9e5,
        '30m': 18e5,
        '1h': 36e5,
        '2h': 72e5,
        '4h': 144e5,
        '1d': 864e5
      };
      const tfKey = tfUsed.toLowerCase();
      const tfMs = TF_MS_MAP[tfKey] || (tfKey.includes('4h') ? 144e5 : 36e5);
      const closeTimeRaw = (lastClosed as any).closeTime;
      const openTimeRaw = (lastClosed as any).openTime ?? (lastClosed as any).time;
      const closeMs = closeTimeRaw
        ? (closeTimeRaw > 1e11 ? closeTimeRaw : closeTimeRaw * 1000)
        : (openTimeRaw > 1e11 ? openTimeRaw + tfMs : openTimeRaw * 1000 + tfMs);
      const now = Date.now();
      const staleThresholdMs = tfMs + 15 * 60000;
      if (now - closeMs > staleThresholdMs) {
        const ageMin = ((now - closeMs) / 60000).toFixed(0);
        return { passed: false, reason: `HTF (${tfUsed}) data is stale (${ageMin}m old > ${(staleThresholdMs / 60000).toFixed(0)}m threshold). Vetoed for data integrity.`, htfBias: 'NEUTRAL' };
      }

      // Evaluate 4H HTF bias using SMA/EMA slope logic
      const htfEval = evaluate4HHtfBias(closedHtf, symbol);
      const htfBias = htfEval.bias;

      const htfMode = this.settings.htfAgreementMode ?? 'STRICT';
      if (htfMode === 'OFF') {
        return { passed: true, htfBias };
      }

      if (htfMode === 'STRICT' && htfBias === 'NEUTRAL') {
        return {
          passed: false,
          reason: `HTF (${tfUsed}) trend is NEUTRAL/CHOPPY. All trades vetoed in STRICT mode.`,
          htfBias: 'NEUTRAL'
        };
      }

      if (direction === 'LONG' && htfBias === 'BEARISH') {
        return { 
          passed: false, 
          reason: `HTF (${tfUsed}) trend is BEARISH (Price $${htfEval.price.toFixed(2)} < EMA50 $${htfEval.ema50.toFixed(2)}, Slope ${htfEval.ema50Slope.toFixed(2)}%). Long signals vetoed.`, 
          htfBias 
        };
      }
      if (direction === 'SHORT' && htfBias === 'BULLISH') {
        return { 
          passed: false, 
          reason: `HTF (${tfUsed}) trend is BULLISH (Price $${htfEval.price.toFixed(2)} > EMA50 $${htfEval.ema50.toFixed(2)}, Slope +${htfEval.ema50Slope.toFixed(2)}%). Short signals vetoed.`, 
          htfBias 
        };
      }
      return { passed: true, htfBias };
    } catch (e) {
      return { passed: false, reason: 'HTF fetch exception encountered. Vetoed for safety.', htfBias: 'NEUTRAL' };
    }
  }

  /**
   * Validates setup accuracy (SL and TP placement, R:R ratio, minimum score)
   */
  public validateAccurateSetup(
    signal: { direction: 'LONG' | 'SHORT'; score: number; sl?: number; tp1?: number; tp3?: number; strategy?: string },
    currentPrice: number,
    klines: any[] = []
  ): { accurate: boolean; reason?: string } {
    const minThreshold = this.settings?.autoTradeThreshold || 70;
    if (signal.score < minThreshold) {
      return { 
        accurate: false, 
        reason: `Signal score (${signal.score}) is below minimum threshold (${minThreshold})` 
      };
    }

    if (signal.direction === 'LONG') {
      if (signal.sl !== undefined && signal.sl >= currentPrice) {
        return { 
          accurate: false, 
          reason: `Inaccurate setup: Stop-Loss ($${signal.sl}) must be below current price ($${currentPrice}) for a Long setup.` 
        };
      }
      if (signal.tp1 !== undefined && signal.tp1 <= currentPrice) {
        return { 
          accurate: false, 
          reason: `Inaccurate setup: Take-Profit target ($${signal.tp1}) must be above current price ($${currentPrice}) for a Long setup.` 
        };
      }
    } else if (signal.direction === 'SHORT') {
      if (signal.sl !== undefined && signal.sl <= currentPrice) {
        return { 
          accurate: false, 
          reason: `Inaccurate setup: Stop-Loss ($${signal.sl}) must be above current price ($${currentPrice}) for a Short setup.` 
        };
      }
      if (signal.tp1 !== undefined && signal.tp1 >= currentPrice) {
        return { 
          accurate: false, 
          reason: `Inaccurate setup: Take-Profit target ($${signal.tp1}) must be below current price ($${currentPrice}) for a Short setup.` 
        };
      }
    }

    // Risk : Reward Validation (>= 1.5)
    if (signal.sl !== undefined && (signal.tp1 !== undefined || signal.tp3 !== undefined)) {
      const risk = Math.abs(currentPrice - signal.sl);
      const target = signal.tp3 || signal.tp1 || currentPrice;
      const reward = Math.abs(target - currentPrice);
      const rr = risk > 0 ? reward / risk : 0;
      if (rr < 1.5) {
        return { 
          accurate: false, 
          reason: `Insufficient setup R:R ratio (${rr.toFixed(2)} < 1.5 required). Setup discarded for positive expectancy.` 
        };
      }
    }

    return { accurate: true };
  }

  /**
   * Regime-Aware Structure Invalidation Gate
   * Continuation rules for TRENDING/BREAKOUT; Reversal/Exhaustion rules for EXHAUSTION/RANGING
   */
  private checkStructureValid(
    closedKlines: any[],
    direction: 'LONG' | 'SHORT',
    currentPrice: number,
    regime?: MarketRegimeType
  ): { valid: boolean; reason?: string } {
    if (!closedKlines || closedKlines.length < 30) return { valid: true };
    const lastClosed = closedKlines[closedKlines.length - 1];
    const closes = closedKlines.map(k => k.close);
    const highs = closedKlines.map(k => k.high);
    const lows = closedKlines.map(k => k.low);
    const ema20Series = calculateEMA(closes, 20);
    const ema50Series = calculateEMA(closes, 50);
    const ema20 = ema20Series[ema20Series.length - 1] || currentPrice;
    const ema50 = ema50Series[ema50Series.length - 1] || currentPrice;

    // Calculate real 14-period ATR from closed candles
    let atrSum = 0;
    const len = closedKlines.length;
    for (let i = len - 14; i < len; i++) {
      if (i <= 0) continue;
      atrSum += Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
    }
    const realAtr = Math.max(atrSum / 14, currentPrice * 0.005);
    const overextensionAtr = Math.abs(currentPrice - ema50) / realAtr;

    const isExhaustion = regime === 'EXHAUSTION_UP' || regime === 'EXHAUSTION_DOWN';
    const isRanging = regime === 'RANGING';

    // 1. REVERSAL / EXHAUSTION REGIME STRUCTURE
    if (isExhaustion) {
      // Must not be runaway explosive blow-off beyond 4.0 ATR
      if (overextensionAtr > 4.0) {
        return { valid: false, reason: `Runaway parabolic trend: ${(overextensionAtr).toFixed(2)} ATR from EMA50 exceeds 4.0 ATR safety cap` };
      }
      // Exhaustion requires minimum dislocation (at least 1.3 ATR from EMA50)
      if (overextensionAtr < 1.3) {
        return { valid: false, reason: `Insufficient extension for exhaustion reversal: ${(overextensionAtr).toFixed(2)} ATR < 1.3 ATR` };
      }

      if (direction === 'SHORT') {
        // Fading top: rejection wick on top
        const range = lastClosed.high - lastClosed.low;
        const upperWick = lastClosed.high - Math.max(lastClosed.open, lastClosed.close);
        if (range > 0 && (upperWick / range) < 0.25 && lastClosed.close >= lastClosed.high - (0.15 * range)) {
          return { valid: false, reason: 'Exhaustion structure invalid: No upper rejection wick on top-fade bar' };
        }
      } else if (direction === 'LONG') {
        // Fading bottom: rejection wick on bottom
        const range = lastClosed.high - lastClosed.low;
        const lowerWick = Math.min(lastClosed.open, lastClosed.close) - lastClosed.low;
        if (range > 0 && (lowerWick / range) < 0.25 && lastClosed.close <= lastClosed.low + (0.15 * range)) {
          return { valid: false, reason: 'Exhaustion structure invalid: No lower rejection wick on bottom-fade bar' };
        }
      }
      return { valid: true };
    }

    // 2. RANGE MEAN REVERSION REGIME STRUCTURE
    if (isRanging) {
      if (overextensionAtr > 2.5) {
        return { valid: false, reason: `Range invalidation: Price broke out ${(overextensionAtr).toFixed(2)} ATR from EMA50` };
      }
      return { valid: true };
    }

    // 3. CONTINUATION REGIMES (TRENDING_UP, TRENDING_DOWN, BREAKOUT_UP, BREAKOUT_DOWN)
    if (overextensionAtr > 2.2) {
      return { 
        valid: false, 
        reason: `Overextended from EMA50: ${(overextensionAtr).toFixed(2)} ATR > 2.2 ATR threshold` 
      };
    }

    const recent20 = closedKlines.slice(-20);
    const recentHighs = recent20.map(k => k.high);
    const recentLows = recent20.map(k => k.low);
    const avgVol = recent20.reduce((s, k) => s + (k.volume || 0), 0) / (recent20.length || 1);

    if (direction === 'LONG') {
      const priorLows = recentLows.slice(0, -1);
      const protectedLow = priorLows.length > 0 ? Math.min(...priorLows) : lastClosed.low;
      if (lastClosed.close < protectedLow) {
        return { valid: false, reason: `Structure Invalidation: Closed below protected swing low (${lastClosed.close} < ${protectedLow})` };
      }
      if (lastClosed.close < ema50) {
        return { valid: false, reason: `Structure Invalidation: Closed below 50 EMA (${lastClosed.close} < ${ema50.toFixed(4)})` };
      }
      if (ema20 < ema50) {
        return { valid: false, reason: `Structure Invalidation: Bearish EMA stack (EMA20 < EMA50)` };
      }
      if (lastClosed.close < lastClosed.open && (lastClosed.volume || 0) > avgVol * 2.2) {
        return { valid: false, reason: `Structure Invalidation: Heavy opposing bearish volume spike (${((lastClosed.volume || 0)/avgVol).toFixed(1)}x avg)` };
      }
    } else {
      const priorHighs = recentHighs.slice(0, -1);
      const protectedHigh = priorHighs.length > 0 ? Math.max(...priorHighs) : lastClosed.high;
      if (lastClosed.close > protectedHigh) {
        return { valid: false, reason: `Structure Invalidation: Closed above protected swing high (${lastClosed.close} > ${protectedHigh})` };
      }
      if (lastClosed.close > ema50) {
        return { valid: false, reason: `Structure Invalidation: Closed above 50 EMA (${lastClosed.close} > ${ema50.toFixed(4)})` };
      }
      if (ema20 > ema50) {
        return { valid: false, reason: `Structure Invalidation: Bullish EMA stack (EMA20 > EMA50)` };
      }
      if (lastClosed.close > lastClosed.open && (lastClosed.volume || 0) > avgVol * 2.2) {
        return { valid: false, reason: `Structure Invalidation: Heavy opposing bullish volume spike (${((lastClosed.volume || 0)/avgVol).toFixed(1)}x avg)` };
      }
    }

    return { valid: true };
  }


  /**
   * Capital Preservation Gate
   */
  public checkTradeManagementGate(symbol: string, _proposedDirection?: 'LONG' | 'SHORT', strategy?: string): { allowed: boolean; reason?: string } {
    const now = Date.now();
    // 0. Check Portfolio Chop Circuit Breaker (4 consecutive losses within 2h -> 60m pause)
    if (this.accountCircuitBreakerUntil > now) {
      const remMin = Math.ceil((this.accountCircuitBreakerUntil - now) / 60000);
      return { allowed: false, reason: `Portfolio chop circuit breaker active (${remMin}m remaining after consecutive losses)` };
    }

    // 0b. Check Per-Strategy Loss-Streak Pause (3 consecutive losses within 3h -> 90m strategy-only pause)
    if (strategy) {
      const stratPause = this.strategyPausedUntil.get(strategy) || 0;
      if (stratPause > now) {
        const remMin = Math.ceil((stratPause - now) / 60000);
        return { allowed: false, reason: `Strategy ${strategy} paused for ${remMin}m after 3 consecutive losses` };
      }
    }

    // 1. Check Circuit Breaker Quarantine
    const quarantine = this.symbolQuarantineUntil.get(symbol);
    if (quarantine && now < quarantine.until) {
      const remMin = Math.ceil((quarantine.until - now) / 60000);
      return { allowed: false, reason: `Symbol quarantined for ${remMin}m: ${quarantine.reason}` };
    }

    // 2. Check Post-SL Quarantine Cooldown
    const lastLoss = this.symbolLastLoss.get(symbol);
    const postSlMinutes = Number(this.settings.postSlCooldownMinutes ?? 30);
    if (lastLoss && postSlMinutes > 0) {
      const postSlUntil = lastLoss.closeTime + (postSlMinutes * 60000);
      if (now < postSlUntil) {
        const remMin = Math.ceil((postSlUntil - now) / 60000);
        return { allowed: false, reason: `Post-SL quarantine active (${remMin}m remaining after ${lastLoss.exitReason || 'SL'})` };
      }
    }

    // 3. Check General Trade Cooldown
    const cdUntil = this.tradeCooldowns.get(symbol);
    if (cdUntil && now < cdUntil) {
      const remSec = Math.ceil((cdUntil - now) / 1000);
      return { allowed: false, reason: `Symbol in trade cooldown (${remSec}s remaining)` };
    }

    return { allowed: true };
  }

  public handleTradeClosed(pos: any, exitReason: string, pnl: number, timestamp?: number) {
    if (!pos || !pos.symbol) return;
    const symbol = pos.symbol;
    const now = timestamp || Date.now();
    const upperReason = (exitReason || '').toUpperCase();
    const isLoss = pnl < 0 || upperReason.includes('SL') || upperReason.includes('STOP') || upperReason.includes('LIQ');

    // Record last close info
    this.symbolLastTradeClose.set(symbol, {
      closeTime: now,
      exitReason,
      pnl,
      direction: pos.direction
    });

    // Reset base trade cooldown from exit time: closeTime + tradeCooldownMinutes * 60000
    const cooldownMinutes = Number(this.settings.tradeCooldownMinutes ?? 15);
    this.tradeCooldowns.set(symbol, now + (cooldownMinutes * 60000));

    if (isLoss) {
      console.warn(`🛑 [TradeManagement] ${symbol} closed with LOSS (Reason: ${exitReason}, PnL: ${pnl.toFixed(2)}, Dir: ${pos.direction})`);
      
      this.symbolLastLoss.set(symbol, {
        closeTime: now,
        direction: pos.direction,
        exitReason
      });

      // Increment consecutive losses on this symbol
      const curLosses = (this.symbolConsecutiveLosses.get(symbol) || 0) + 1;
      this.symbolConsecutiveLosses.set(symbol, curLosses);

      const maxConsec = this.settings.maxConsecutiveLossesPerSymbol ?? 2;
      const quarantineMins = this.settings.consecutiveLossQuarantineMinutes ?? 120;

      if (curLosses >= maxConsec) {
        const quarantineUntil = now + (quarantineMins * 60000);
        this.symbolQuarantineUntil.set(symbol, {
          until: quarantineUntil,
          reason: `${curLosses} consecutive stop-outs. Quarantined for ${quarantineMins}m to protect capital.`
        });
        console.error(`🚨 [CIRCUIT BREAKER] Symbol ${symbol} QUARANTINED for ${quarantineMins} minutes (${curLosses} consecutive stop-outs).`);
      }

      // Track portfolio-level rapid consecutive losses (chop protection)
      const twoHoursAgo = now - 2 * 60 * 60 * 1000;
      this.accountRecentLosses = [...this.accountRecentLosses.filter(t => t >= twoHoursAgo), now];
      if (this.accountRecentLosses.length >= 4 && !timestamp) {
        this.accountCircuitBreakerUntil = Math.max(this.accountCircuitBreakerUntil, now + 60 * 60000);
        console.error(`🚨 [PORTFOLIO CIRCUIT BREAKER] 4 consecutive losses within 2h detected. Pausing new entries for 60m to prevent chop bleed.`);
      }

      // Track per-strategy consecutive losses (3 losses in 3h -> pause only that strategy for 90m)
      const stratKey = pos.strategy || 'UNKNOWN';
      const threeHoursAgo = now - 3 * 60 * 60 * 1000;
      const prevStratLosses = (this.strategyRecentLosses.get(stratKey) || []).filter(t => t >= threeHoursAgo);
      prevStratLosses.push(now);
      this.strategyRecentLosses.set(stratKey, prevStratLosses);
      if (prevStratLosses.length >= 3 && !timestamp) {
        const pauseUntil = now + 90 * 60000;
        this.strategyPausedUntil.set(stratKey, Math.max(this.strategyPausedUntil.get(stratKey) || 0, pauseUntil));
        console.error(`🚨 [STRATEGY CIRCUIT BREAKER] ${stratKey} hit ${prevStratLosses.length} consecutive losses in 3h. Pausing ${stratKey} for 90m while other strategies continue.`);
      }

      // Track per-direction turnaround losses (3 losses in same direction within 2.5h -> pause ONLY that direction for 60m)
      const dirKey = pos.direction === 'SHORT' ? 'SHORT' : (pos.direction === 'LONG' ? 'LONG' : null);
      if (dirKey) {
        const twoHalfHoursAgo = now - 2.5 * 60 * 60 * 1000;
        const prevDirLosses = (this.directionRecentLosses.get(dirKey) || []).filter(t => t >= twoHalfHoursAgo);
        prevDirLosses.push(now);
        this.directionRecentLosses.set(dirKey, prevDirLosses);
        if (prevDirLosses.length >= 3 && !timestamp) {
          const dirPauseUntil = now + 60 * 60000;
          this.directionPausedUntil.set(dirKey, Math.max(this.directionPausedUntil.get(dirKey) || 0, dirPauseUntil));
          console.error(`🔄 [TURNAROUND GUARD] ${dirKey} hit ${prevDirLosses.length} losses in 2.5h. Pausing ${dirKey} entries for 60m while keeping opposite direction active.`);
        }
      }

    } else {
      console.log(`✅ [TradeManagement] ${symbol} closed with PROFIT/SCRATCH (PnL: ${pnl.toFixed(2)}). Resetting symbol loss streak.`);
      this.symbolConsecutiveLosses.delete(symbol);
      this.symbolQuarantineUntil.delete(symbol);
      // Only a meaningful win (not a tiny ₹1 TRAIL_BE scratch) resets portfolio/strategy/direction chop streaks
      const meaningfulWinFloor = Math.max(10, Number(this.settings.maxRiskPerTradeInr || 100) * 0.15);
      const isMeaningfulWin = pnl >= meaningfulWinFloor;
      if (isMeaningfulWin) {
        this.accountRecentLosses = [];
        const stratKey = pos.strategy || 'UNKNOWN';
        this.strategyRecentLosses.delete(stratKey);
        this.strategyPausedUntil.delete(stratKey);
        const dirKey = pos.direction === 'SHORT' ? 'SHORT' : (pos.direction === 'LONG' ? 'LONG' : null);
        if (dirKey) {
          this.directionRecentLosses.delete(dirKey);
          this.directionPausedUntil.delete(dirKey);
        }
      }
      // Track live automated wins for probation graduation (e.g. COIL_BREAKOUT graduating from 0.5x once it has live automated wins)
      if (!timestamp && pnl > 0 && !upperReason.includes('MANUAL')) {
        const isLiveClose = pos.is_simulation !== undefined
          ? pos.is_simulation === false
          : executionAdapter.getIsLive();
        if (isLiveClose && pos.strategy) {
          const stratKey = String(pos.strategy);
          const nextWins = (this.liveAutomatedWinsByStrategy.get(stratKey) || 0) + 1;
          this.liveAutomatedWinsByStrategy.set(stratKey, nextWins);
          const required = Number(this.settings.strategyProbationMinAutoWins?.[stratKey] ?? 0);
          if (required > 0 && nextWins === required) {
            console.log(`🎓 [StrategyProbation] ${stratKey} reached ${nextWins}/${required} live automated wins — graduating to full 1.0x size.`);
          }
        }
      }
    }
  }

  public isDirectionPaused(direction: 'LONG' | 'SHORT', nowMs: number = Date.now()): { paused: boolean; remainingMin: number } {
    const until = this.directionPausedUntil.get(direction) || 0;
    if (until > nowMs) {
      return { paused: true, remainingMin: Math.ceil((until - nowMs) / 60000) };
    }
    return { paused: false, remainingMin: 0 };
  }

  public getLiveAutomatedWins(strategy: string): number {
    return this.liveAutomatedWinsByStrategy.get(strategy) || 0;
  }

  public setLiveAutomatedWinsForTest(strategy: string, wins: number): void {
    this.liveAutomatedWinsByStrategy.set(strategy, Math.max(0, Math.floor(wins)));
  }

  /**
   * Per-strategy sizing & probation controller:
   * - TREND_PULLBACK and RANGE_REGIME_V1 run at full 1.0x size by default.
   * - COIL_BREAKOUT (and any strategy configured in strategyProbationMinAutoWins) is cut to 0.5x
   *   (or paused if configured <= 0) until it achieves the required number of live automated wins.
   */
  public getStrategySizeScale(strategy?: string): {
    scale: number;
    paused: boolean;
    liveAutoWins: number;
    requiredAutoWins: number;
    reason: string;
  } {
    const stratKey = String(strategy || '');
    const multMap = this.settings.strategySizeMultipliers || {};
    const probMap = this.settings.strategyProbationMinAutoWins || { COIL_BREAKOUT: 2 };
    const liveAutoWins = this.liveAutomatedWinsByStrategy.get(stratKey) || 0;
    const requiredAutoWins = Number(probMap[stratKey] ?? 0);

    const hasExplicitMult = Object.prototype.hasOwnProperty.call(multMap, stratKey) && Number.isFinite(Number(multMap[stratKey]));
    const configuredMult = hasExplicitMult
      ? Number(multMap[stratKey])
      : (stratKey === 'COIL_BREAKOUT' ? 0.5 : 1.0);

    if (configuredMult <= 0) {
      return {
        scale: 0,
        paused: true,
        liveAutoWins,
        requiredAutoWins,
        reason: `${stratKey} paused via strategySizeMultipliers (0x)`
      };
    }

    if (requiredAutoWins > 0) {
      if (liveAutoWins < requiredAutoWins) {
        const probationScale = Math.min(configuredMult, 0.5);
        return {
          scale: probationScale,
          paused: false,
          liveAutoWins,
          requiredAutoWins,
          reason: `${stratKey} probation ${(probationScale * 100).toFixed(0)}% size (${liveAutoWins}/${requiredAutoWins} live automated wins)`
        };
      }
      // Graduated past probation -> restore full 1.0x size unless user explicitly scaled > 0 & != 0.5
      const graduatedScale = configuredMult === 0.5 ? 1.0 : Math.min(1.0, configuredMult);
      return {
        scale: graduatedScale,
        paused: false,
        liveAutoWins,
        requiredAutoWins,
        reason: `${stratKey} graduated (${liveAutoWins}/${requiredAutoWins} live automated wins)`
      };
    }

    const bounded = Math.min(1.0, Math.max(0.1, configuredMult));
    return {
      scale: bounded,
      paused: false,
      liveAutoWins,
      requiredAutoWins,
      reason: bounded >= 1.0 ? `${stratKey} full 1.0x size` : `${stratKey} configured ${(bounded * 100).toFixed(0)}% size`
    };
  }

  /**
   * Adaptive risk multiplier:
   * - Keeps TREND_PULLBACK and RANGE_REGIME_V1 at full 1.0x size in their normal operating regimes
   *   (no artificial 0.60x slash on RANGE_REGIME_V1 just because macro is RANGING/COMPRESSION/AMBER).
   * - Preserves drawdown/loss-streak defense: 0.60x after 2 losses in 2h, 0.45x after 3+ losses in 2h.
   */
  public getAdaptiveRiskScale(
    macro?: GlobalMarketRegime | null,
    nowMs: number = Date.now(),
    strategy?: string
  ): { scale: number; reason: string } {
    const twoHoursAgo = nowMs - 2 * 60 * 60 * 1000;
    const recentLossCount = this.accountRecentLosses.filter(t => t >= twoHoursAgo).length;
    if (recentLossCount >= 3) {
      return { scale: 0.45, reason: `Chop defense (${recentLossCount} losses in 2h)` };
    }
    if (recentLossCount >= 2) {
      return { scale: 0.60, reason: `Drawdown cushion (${recentLossCount} losses in 2h)` };
    }
    // Core proven strategies stay at full 1.0x size in favorable regimes (only loss-streak defense scales them down)
    if (strategy === 'RANGE_REGIME_V1' || strategy === 'TREND_PULLBACK') {
      return { scale: 1.0, reason: `${strategy} full size (${macro?.regime || 'ACTIVE'})` };
    }
    const isSidewaysOrSplit =
      !macro ||
      macro.macroColor === 'AMBER' ||
      macro.regime === 'RANGING' ||
      macro.recommendedDirection === 'BOTH';
    if (isSidewaysOrSplit) {
      return {
        scale: 0.60,
        reason: `Sideways/split regime (${macro?.regime || 'RANGING'})`
      };
    }
    return { scale: 1.0, reason: 'Aligned trend regime' };
  }

  public loadRecentTradeHistory() {
    try {
      const logsPath = path.join(process.cwd(), 'data', 'trade_logs.jsonl');
      if (!fs.existsSync(logsPath)) return;
      const content = fs.readFileSync(logsPath, 'utf8');
      const lines = content.split('\n').filter(l => l.trim().length > 0);
      const allParsed: any[] = [];
      for (const line of lines) {
        try {
          allParsed.push(JSON.parse(line));
        } catch (e) {}
      }

      // Compute accurate consolidated live automated wins per strategy across full history for probation tracking
      this.liveAutomatedWinsByStrategy.clear();
      const accuracy = analyzeTradeLogAccuracy(allParsed);
      for (const t of accuracy.closedPositions) {
        if (t.executionMode === 'LIVE' && t.closeSource === 'AUTOMATED' && t.profit > 0) {
          this.liveAutomatedWinsByStrategy.set(
            t.strategy,
            (this.liveAutomatedWinsByStrategy.get(t.strategy) || 0) + 1
          );
        }
      }

      const parsed = allParsed.slice(-100);
      // Sort ascending by close time
      parsed.sort((a, b) => new Date(a.time_close || a.timestamp).getTime() - new Date(b.time_close || b.timestamp).getTime());
      
      const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
      for (const log of parsed) {
        const t = new Date(log.time_close || log.timestamp).getTime();
        if (t >= oneDayAgo) {
          this.handleTradeClosed(
            { symbol: log.symbol, direction: log.direction, strategy: log.strategy, is_simulation: log.is_simulation },
            log.exit_reason || 'CLOSE',
            log.profit || 0,
            t
          );
        }
      }
      const winSummary = Array.from(this.liveAutomatedWinsByStrategy.entries())
        .map(([s, w]) => `${s}:${w}`)
        .join(', ') || 'None';
      console.log(`🛡️ [AutoTrader] Loaded recent trade history. Quarantined symbols: ${Array.from(this.symbolQuarantineUntil.keys()).join(', ') || 'None'} | Live Auto Wins: ${winSummary}`);
    } catch (e) {
      console.warn('AutoTrader: Failed to load recent trade history:', e);
    }
  }

  constructor() {
    this.settingsLoadedPromise = this.init();
  }

  public async waitUntilSettingsLoaded(): Promise<ServerBotSettings> {
    if (this.settingsLoaded) return this.settings;
    if (this.settingsLoadedPromise) {
      try {
        await this.settingsLoadedPromise;
      } catch {}
    }
    return this.settings;
  }

  public isEngineActive(): boolean {
    return this.isRunning && (this.settings.autoTradeEnabled !== false);
  }

  public async init(): Promise<ServerBotSettings> {
    await this.loadSettings();
    this.loadRecentTradeHistory();
    priceStream.subscribe((prices, batch) => this.processPendingSMC(prices));
    if (this.settings.autoTradeEnabled !== false) {
      this.startLoop();
    } else {
      this.isRunning = false;
      console.log('🛑 [AutoTrader] Engine initialized in STOPPED mode (autoTradeEnabled is false).');
    }
    this.startLogCleanupSchedule();
    
    // Reconciliation runs every 30 seconds
    setInterval(() => {
      reconciliationWorker.runReconciliation();
    }, 30000);
    return this.settings;
  }

  private startLogCleanupSchedule() {
    // Run once on startup after a small delay
    setTimeout(() => this.cleanupOldLogs(), 10000);
    
    // Then run every 24 hours
    setInterval(() => {
      this.cleanupOldLogs();
    }, 24 * 60 * 60 * 1000);
  }

  private async cleanupOldLogs() {
    if (isQuotaExhausted()) {
      return; // Skip cleanup while write quota is exhausted to prevent errors
    }
    try {
      // Preserve trade_logs permanently so cumulative Realized P&L, win rate, and equity history
      // never drop artificially when older profitable trades pass a rolling cutoff.
      // Only clean up stale CLOSED position documents older than 30 days.
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
      const cutoffDate = new Date(Date.now() - THIRTY_DAYS_MS).toISOString();

      let posDeleted = 0;
      const posRef = collection(db, 'positions');
      const qPos = query(posRef, where('status', '==', 'CLOSED'));
      const posSnap = await safeGetDocs(qPos);
      
      if (posSnap.success && posSnap.docs) {
        for (const docSnap of posSnap.docs) {
          const data = docSnap.data();
          if (data.time_close && data.time_close < cutoffDate) {
            await safeDeleteDoc(doc(db, 'positions', docSnap.id));
            posDeleted++;
          }
        }
      }

      if (posDeleted > 0) {
        console.log(`🧹 [AutoTrader] Cleanup complete. Removed ${posDeleted} closed position records older than 30 days (trade_logs preserved).`);
      }
    } catch (error: any) {
      if (isQuotaError(error)) {
        markQuotaExhausted();
        console.warn('🧹 [AutoTrader] Cleanup postponed: Firestore write quota reached.');
      } else {
        console.warn('⚠️ [AutoTrader] Notice during old logs cleanup:', error?.message || error);
      }
    }
  }

  private applyEnvCredentialFallbacks(target: Record<string, any>) {
    const envMap: Array<[string, string | undefined]> = [
      ['binanceApiKey', process.env.BINANCE_API_KEY],
      ['binanceApiSecret', process.env.BINANCE_API_SECRET],
      ['coindcxApiKey', process.env.COINDCX_API_KEY],
      ['coindcxApiSecret', process.env.COINDCX_API_SECRET],
      ['coinswitchApiKey', process.env.COINSWITCH_API_KEY],
      ['coinswitchApiSecret', process.env.COINSWITCH_API_SECRET],
      ['telegramBotToken', process.env.TELEGRAM_BOT_TOKEN],
      ['telegramChatId', process.env.TELEGRAM_CHAT_ID],
      ['githubPat', process.env.GITHUB_PAT],
    ];
    for (const [field, envVal] of envMap) {
      const cur = typeof target[field] === 'string' ? target[field].trim() : '';
      if (!cur && envVal && envVal.trim() !== '') {
        target[field] = envVal.trim();
      }
    }
  }

  private scheduleFirestoreSettingsReload() {
    if (process.env.VITEST || this.firestoreSettingsReloadTimer) return;
    this.firestoreSettingsReloadTimer = setTimeout(async () => {
      this.firestoreSettingsReloadTimer = null;
      if (this.hasLoadedFromFirestore) return;
      if (isQuotaExhausted()) {
        this.scheduleFirestoreSettingsReload();
        return;
      }
      try {
        const snapRes = await safeGetDoc(doc(db, 'settings', 'bot_config'));
        if (snapRes.success) {
          await this.loadSettings();
        } else {
          this.scheduleFirestoreSettingsReload();
        }
      } catch {
        this.scheduleFirestoreSettingsReload();
      }
    }, 15000);
  }

  public async loadSettings(): Promise<ServerBotSettings> {
    // 1. Load local settings backup first for immediate resilience
    const localSettings = readLocalJson<Partial<ServerBotSettings>>('settings.json', {});
    const hasLocalSettings = Boolean(localSettings && Object.keys(localSettings).length > 0);
    if (hasLocalSettings) {
      this.settings = { ...this.settings, ...localSettings };
    }

    let firestoreReadSucceeded = false;
    let firestoreDocExists = false;
    let isLocalNewer = false;

    // 2. Read authoritative Firestore settings with short cold-start retries (never clobbering cloud on failure)
    if (!isQuotaExhausted()) {
      const maxAttempts = process.env.VITEST ? 1 : 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const snapRes = await safeGetDoc(doc(db, 'settings', 'bot_config'));
          if (snapRes.success) {
            firestoreReadSucceeded = true;
            this.hasLoadedFromFirestore = true;
            if (snapRes.exists && snapRes.data) {
              firestoreDocExists = true;
              const data = snapRes.data as Partial<ServerBotSettings>;
              const localUpdatedAt = Number((localSettings as any)?.settingsUpdatedAt || 0);
              const remoteUpdatedAt = Number((data as any)?.settingsUpdatedAt || 0);
              isLocalNewer = hasLocalSettings && localUpdatedAt > 0 && localUpdatedAt > remoteUpdatedAt;

              if (isLocalNewer) {
                console.log(`🛡️ [AutoTrader] Local settings.json (${new Date(localUpdatedAt).toISOString()}) is newer than Firestore (${remoteUpdatedAt ? new Date(remoteUpdatedAt).toISOString() : 'legacy'}). Preserving local settings and merging any cloud credentials.`);
                // Even when local is newer, NEVER drop non-empty credentials that exist in Firestore if local is blank
                const mergedWithCloudCreds = { ...this.settings };
                for (const credKey of CREDENTIAL_FIELDS) {
                  const localVal = typeof (mergedWithCloudCreds as any)[credKey] === 'string' ? (mergedWithCloudCreds as any)[credKey].trim() : '';
                  const remoteVal = typeof (data as any)[credKey] === 'string' ? (data as any)[credKey].trim() : '';
                  if (!localVal && remoteVal) {
                    (mergedWithCloudCreds as any)[credKey] = (data as any)[credKey];
                  }
                }
                this.settings = mergedWithCloudCreds;
              } else {
                // Merge Firestore data onto current settings, keeping any valid local credentials if Firestore values are empty
                const updated = { ...this.settings };
                for (const [key, val] of Object.entries(data)) {
                  if (val !== undefined && val !== null) {
                    if (
                      CREDENTIAL_FIELD_SET.has(key) &&
                      typeof val === 'string' &&
                      val.trim() === '' &&
                      typeof (updated as any)[key] === 'string' &&
                      (updated as any)[key].trim() !== ''
                    ) {
                      continue;
                    }
                    (updated as any)[key] = val;
                  }
                }
                this.settings = updated;
              }
            }
            break;
          }
        } catch (e) {
          if (attempt === maxAttempts) {
            console.warn('AutoTrader: Could not load settings from Firestore after retries, keeping local/fallback state and scheduling read retry.');
          }
        }
        if (attempt < maxAttempts && !isQuotaExhausted()) {
          await new Promise((r) => setTimeout(r, attempt * 600));
        }
      }
    }

    // 3. Hydrate any missing credentials from server environment secrets if configured
    this.applyEnvCredentialFallbacks(this.settings);

    // 4. Seamlessly migrate legacy strategy IDs & deleted strategies
    if (this.settings.activeStrategies && Array.isArray(this.settings.activeStrategies)) {
      this.settings.activeStrategies = this.settings.activeStrategies.map(s => s === 'SMC_LIQUIDITY' ? 'LIQUIDITY_SWEEP_REVERSAL' : s);
    }
    if (this.settings.activeStrategy === 'SMC_LIQUIDITY') {
      this.settings.activeStrategy = 'LIQUIDITY_SWEEP_REVERSAL';
    }
    if (this.settings.deletedStrategies && Array.isArray(this.settings.deletedStrategies)) {
      const delSet = new Set(this.settings.deletedStrategies);
      if (this.settings.activeStrategies) {
        this.settings.activeStrategies = this.settings.activeStrategies.filter(s => !delSet.has(s));
      }
      if (this.settings.activeStrategy && delSet.has(this.settings.activeStrategy)) {
        this.settings.activeStrategy = (this.settings.activeStrategies && this.settings.activeStrategies[0]) || 'NONE';
      }
      if (this.settings.regimeStrategyMatrix) {
        this.settings.regimeStrategyMatrix = sanitizeRegimeStrategyMatrix(this.settings.regimeStrategyMatrix, this.settings.deletedStrategies);
      }
    }

    const prevSchemaVersion = Number((this.settings as any).schemaVersion || 0);
    this.settings = migrateSettings(this.settings);
    const schemaMigrated = Number((this.settings as any).schemaVersion || 0) !== prevSchemaVersion;

    if (this.settings.deletedStrategies && Array.isArray(this.settings.deletedStrategies) && this.settings.deletedStrategies.length > 0) {
      this.settings.activeStrategies = filterDeletedStrategies(this.settings.activeStrategies || [], this.settings.deletedStrategies);
      if (this.settings.activeStrategy && this.settings.deletedStrategies.includes(this.settings.activeStrategy)) {
        this.settings.activeStrategy = this.settings.activeStrategies[0] || 'NONE';
      }
      if (this.settings.regimeStrategyMatrix) {
        this.settings.regimeStrategyMatrix = sanitizeRegimeStrategyMatrix(this.settings.regimeStrategyMatrix, this.settings.deletedStrategies);
      }
    }

    this.cycleSettings = { ...this.settings };

    // 5. Only persist to disk / Firestore if we actually loaded persisted state (NEVER overwrite Firestore with cold defaults!)
    if (!process.env.VITEST && (firestoreReadSucceeded || hasLocalSettings)) {
      writeLocalJson('settings.json', this.settings);
    }
    if (!process.env.VITEST && firestoreReadSucceeded && !isQuotaExhausted()) {
      const shouldSyncUpward = isLocalNewer || (!firestoreDocExists && hasLocalSettings) || (firestoreDocExists && schemaMigrated);
      if (shouldSyncUpward) {
        try {
          const safePayload = buildFirestoreSettingsPayload(this.settings);
          await safeSetDoc(doc(db, 'settings', 'bot_config'), safePayload, { merge: true });
        } catch (err) {}
      }
    } else if (!process.env.VITEST && !firestoreReadSucceeded) {
      // Transient cold-start read failure: retry reading Firestore instead of overwriting it with defaults!
      this.scheduleFirestoreSettingsReload();
    }

    if (!this.settings.strategyBucket || this.settings.strategyBucket.length === 0) {
      this.settings.strategyBucket = DEFAULT_STRATEGY_BUCKET;
    }
    if (this.settings.telegramBotToken && this.settings.telegramChatId) {
      telegramService.updateConfig(this.settings.telegramBotToken, this.settings.telegramChatId);
    }
    telegramService.updateSettings(this.settings);
    riskManager.setAccountScope(`${this.settings.tradingMode || 'PAPER'}:${this.settings.exchangeProvider || 'COINSWITCH'}`);
    riskManager.updateSettings(this.settings);
    const effectiveMaxAutoLev = this.settings.autoAdjustLeverageToSl !== false
      ? Math.max(1, Number(this.settings.maxAutoLeverage ?? 20))
      : Math.max(1, Number(this.settings.leverage ?? this.settings.maxAutoLeverage ?? 20));
    executionAdapter.setInrRiskCaps(
      Number(this.settings.maxTradeMarginInr || 200),
      Number(this.settings.maxRiskPerTradeInr || 100),
      effectiveMaxAutoLev
    );
    positionMonitor.settings = this.settings;

    // Synchronize Exchange Mode (COINDCX vs COINSWITCH vs BINANCE)
    if (this.settings.exchangeProvider === 'COINDCX') {
      executionAdapter.setExchangeProvider('COINDCX');
      if (this.settings.tradingMode !== 'PAPER' && this.settings.coindcxApiKey && this.settings.coindcxApiSecret) {
        executionAdapter.setCoinDcxMode(true, this.settings.coindcxApiKey, this.settings.coindcxApiSecret, (this.settings.coindcxMarginCurrency || 'INR') as any);
        executionAdapter.fetchBalance().then(bal => {
          if (bal && bal.walletBalance > 0) {
            console.log(`[AutoTrader] Synced CoinDCX INR Futures Wallet: ~$${bal.walletBalance.toFixed(2)} USDT (₹${(bal.inrBalance || bal.walletBalance * 87).toFixed(2)} INR)`);
          }
        }).catch(() => {});
      } else {
        executionAdapter.setCoinDcxMode(false);
      }
    } else if (this.settings.exchangeProvider === 'COINSWITCH') {
      executionAdapter.setExchangeProvider('COINSWITCH');
      if (this.settings.tradingMode === 'LIVE' && this.settings.coinswitchApiKey && this.settings.coinswitchApiSecret) {
        executionAdapter.setCoinSwitchMode(true, this.settings.coinswitchApiKey, this.settings.coinswitchApiSecret);
        executionAdapter.fetchBalance().then(bal => {
          if (bal && bal.walletBalance > 0) {
            console.log(`[AutoTrader] Synced CoinSwitch PRO INR Futures Wallet: ₹${bal.walletBalance.toFixed(2)} INR (~$${(bal.usdtEquivalent || 0).toFixed(2)} USDT)`);
          }
        }).catch(() => {});
      } else {
        executionAdapter.setCoinSwitchMode(false, this.settings.coinswitchApiKey, this.settings.coinswitchApiSecret);
      }
    } else {
      executionAdapter.setExchangeProvider('BINANCE');
      if (this.settings.tradingMode === 'TESTNET' || (this.settings.binanceTestnet && this.settings.tradingMode !== 'PAPER')) {
        if (this.settings.binanceApiKey && this.settings.binanceApiSecret) {
          executionAdapter.unlockLiveMode('I_ACKNOWLEDGE_RISK_AND_ENABLE_LIVE_TRADING');
          executionAdapter.setMode(true, this.settings.binanceApiKey, this.settings.binanceApiSecret, true);
          executionAdapter.fetchBalance().then(bal => {
            if (bal && bal.walletBalance > 0) {
              console.log(`[AutoTrader] Synced Binance Futures Testnet Wallet: $${bal.walletBalance.toFixed(2)} USDT`);
            }
          }).catch(() => {});
        }
      } else if (this.settings.tradingMode === 'LIVE') {
        if (this.settings.binanceApiKey && this.settings.binanceApiSecret) {
          executionAdapter.unlockLiveMode('I_ACKNOWLEDGE_RISK_AND_ENABLE_LIVE_TRADING');
          executionAdapter.setMode(true, this.settings.binanceApiKey, this.settings.binanceApiSecret, false);
        }
      } else {
        executionAdapter.setMode(false);
      }
    }

    coinDcxSimulator.setFeeSchedule(
      Number(this.settings.takerFeePct ?? 0.065),
      Number(this.settings.gstPct ?? 18)
    );

    this.settingsLoaded = true;
    return this.settings;
  }

  public async saveSettings(newSettings: Partial<ServerBotSettings>): Promise<ServerBotSettings> {
    // Ensure initial Firestore/disk hydration completes BEFORE any save mutates state
    if (!this.settingsLoaded) {
      await this.waitUntilSettingsLoaded();
    }
    const updated = { ...this.settings };
    
    // Check if starting balance changed or was set by user
    if (newSettings.startingBalance !== undefined && Number(newSettings.startingBalance) > 0) {
      if (this.settings.startingBalance !== Number(newSettings.startingBalance)) {
        console.log(`💰 [AutoTrader] Starting balance set to $${newSettings.startingBalance}. Synchronizing demoBalance.`);
        updated.startingBalance = Number(newSettings.startingBalance);
        updated.demoBalance = Number(newSettings.startingBalance);
        updated.equitySnapshots = [{ time: new Date().toISOString(), balance: Number(newSettings.startingBalance) }];
        riskManager.reset();
      }
    }

    // E13b: Compute changed keys by comparing each incoming value with current this.settings value (JSON.stringify) BEFORE assigning
    const transientFlags = new Set(['__immediateSave', 'forceClearCredentials']);
    const credentialSetKeys = ['binanceApiKeySet', 'binanceApiSecretSet', 'telegramBotTokenSet', 'coindcxApiKeySet', 'coindcxApiSecretSet', 'coinswitchApiKeySet', 'coinswitchApiSecretSet', 'githubPatSet'];
    const changedKeys: string[] = [];
    for (const [k, v] of Object.entries(newSettings)) {
      if (transientFlags.has(k)) continue;
      if (k.endsWith('Set') && credentialSetKeys.includes(k)) continue;
      if (v !== undefined && v !== null) {
        if (JSON.stringify((this.settings as any)[k]) !== JSON.stringify(v)) {
          changedKeys.push(k);
        }
      }
    }

    for (const [k, v] of Object.entries(newSettings)) {
      if (transientFlags.has(k)) continue;
      if (k.endsWith('Set') && credentialSetKeys.includes(k)) continue;
      if (v !== undefined && v !== null) {
        // Protect credentials from accidental erasure if new value is empty string but existing is set
        const isCredential = CREDENTIAL_FIELD_SET.has(k);
        if (isCredential && typeof v === 'string' && v.trim() === '' && !newSettings.forceClearCredentials) {
          continue;
        }
        (updated as any)[k] = v;
      }
    }

    // E13b: One-time hysteresis bypass only if a CHANGED key matches regime/tradeability list
    const touchesRegimeOrGate = changedKeys.some(k =>
      k.startsWith('regime') ||
      k.startsWith('layer3') ||
      ['maxFeeDragPctOf1R', 'maxSpread', 'takerFeePct', 'gstPct', 'slippageBps', 'min24hVolume', 'autoRegimeStrategySync'].includes(k)
    );
    if (touchesRegimeOrGate) {
      this.lastGlobalRegimeTime = 0;
      this.settings.lastAutoRegimeSwitchTime = 0;
      updated.lastAutoRegimeSwitchTime = 0;
    }

    this.settings = updated;
    this.cycleSettings = { ...this.settings };
    coinDcxSimulator.setFeeSchedule(
      Number(this.settings.takerFeePct ?? 0.065),
      Number(this.settings.gstPct ?? 18)
    );
    if (this.settings.deletedStrategies && Array.isArray(this.settings.deletedStrategies)) {
      const delSet = new Set(this.settings.deletedStrategies);
      if (this.settings.activeStrategies) {
        this.settings.activeStrategies = this.settings.activeStrategies.filter(s => !delSet.has(s));
        this.cycleSettings.activeStrategies = [...this.settings.activeStrategies];
      }
      if (this.settings.activeStrategy && delSet.has(this.settings.activeStrategy)) {
        this.settings.activeStrategy = (this.settings.activeStrategies && this.settings.activeStrategies[0]) || 'NONE';
        this.cycleSettings.activeStrategy = this.settings.activeStrategy;
      }
      if (this.settings.regimeStrategyMatrix) {
        this.settings.regimeStrategyMatrix = sanitizeRegimeStrategyMatrix(this.settings.regimeStrategyMatrix, this.settings.deletedStrategies);
        this.cycleSettings.regimeStrategyMatrix = this.settings.regimeStrategyMatrix;
      }
    }
    if (newSettings.autoTradeEnabled !== undefined) {
      if (newSettings.autoTradeEnabled) {
        this.startLoop();
      } else {
        this.stopLoop();
      }
    }
    if (this.settings.telegramBotToken && this.settings.telegramChatId) {
      telegramService.updateConfig(this.settings.telegramBotToken, this.settings.telegramChatId);
    }
    telegramService.updateSettings(this.settings);
    riskManager.setAccountScope(`${this.settings.tradingMode || 'PAPER'}:${this.settings.exchangeProvider || 'COINSWITCH'}`);
    riskManager.updateSettings(this.settings);
    const effectiveMaxAutoLevOnSave = this.settings.autoAdjustLeverageToSl !== false
      ? Math.max(1, Number(this.settings.maxAutoLeverage ?? 20))
      : Math.max(1, Number(this.settings.leverage ?? this.settings.maxAutoLeverage ?? 20));
    executionAdapter.setInrRiskCaps(
      Number(this.settings.maxTradeMarginInr || 200),
      Number(this.settings.maxRiskPerTradeInr || 100),
      effectiveMaxAutoLevOnSave
    );
    positionMonitor.settings = this.settings;

    // Synchronize Exchange Mode on save (COINDCX vs COINSWITCH vs BINANCE)
    if (this.settings.exchangeProvider === 'COINDCX') {
      executionAdapter.setExchangeProvider('COINDCX');
      if (this.settings.tradingMode !== 'PAPER' && this.settings.coindcxApiKey && this.settings.coindcxApiSecret) {
        executionAdapter.setCoinDcxMode(true, this.settings.coindcxApiKey, this.settings.coindcxApiSecret, (this.settings.coindcxMarginCurrency || 'INR') as any);
      } else {
        executionAdapter.setCoinDcxMode(false);
      }
    } else if (this.settings.exchangeProvider === 'COINSWITCH') {
      executionAdapter.setExchangeProvider('COINSWITCH');
      if (this.settings.tradingMode === 'LIVE' && this.settings.coinswitchApiKey && this.settings.coinswitchApiSecret) {
        executionAdapter.setCoinSwitchMode(true, this.settings.coinswitchApiKey, this.settings.coinswitchApiSecret);
      } else {
        executionAdapter.setCoinSwitchMode(false, this.settings.coinswitchApiKey, this.settings.coinswitchApiSecret);
      }
    } else {
      executionAdapter.setExchangeProvider('BINANCE');
      if (this.settings.tradingMode === 'TESTNET' || (this.settings.binanceTestnet && this.settings.tradingMode !== 'PAPER')) {
        if (this.settings.binanceApiKey && this.settings.binanceApiSecret) {
          executionAdapter.unlockLiveMode('I_ACKNOWLEDGE_RISK_AND_ENABLE_LIVE_TRADING');
          executionAdapter.setMode(true, this.settings.binanceApiKey, this.settings.binanceApiSecret, true);
        }
      } else if (this.settings.tradingMode === 'LIVE') {
        if (this.settings.binanceApiKey && this.settings.binanceApiSecret) {
          executionAdapter.unlockLiveMode('I_ACKNOWLEDGE_RISK_AND_ENABLE_LIVE_TRADING');
          executionAdapter.setMode(true, this.settings.binanceApiKey, this.settings.binanceApiSecret, false);
        }
      } else {
        executionAdapter.setMode(false);
      }
    }

    // Increment config version on successful save
    this.savedVersion++;
    this.updatedAt = new Date().toISOString();
    (this.settings as any).settingsUpdatedAt = Date.now();

    // Always persist locally (skip during vitest unit test runs)
    if (!process.env.VITEST) {
      writeLocalJson('settings.json', this.settings);
    }

    // Safely attempt persistence to Firestore (stripping empty credential strings unless forceClearCredentials is set)
    const allowEmptyKeys = newSettings.forceClearCredentials ? new Set<string>(CREDENTIAL_FIELDS) : undefined;
    const firestorePayload = buildFirestoreSettingsPayload(this.settings, allowEmptyKeys);
    const fsRes = process.env.VITEST
      ? { success: true }
      : await safeSetDoc(doc(db, 'settings', 'bot_config'), firestorePayload, { merge: true });
    if (!fsRes.success) {
      this.pendingFirestoreSettingsSync = true;
      this.scheduleFirestoreSettingsRetry();
    } else {
      this.pendingFirestoreSettingsSync = false;
    }

    return this.settings;
  }

  private scheduleFirestoreSettingsRetry() {
    if (this.firestoreSettingsRetryTimer) return;
    this.firestoreSettingsRetryTimer = setTimeout(async () => {
      this.firestoreSettingsRetryTimer = null;
      if (!this.pendingFirestoreSettingsSync) return;
      if (isQuotaExhausted()) {
        this.scheduleFirestoreSettingsRetry();
        return;
      }
      const res = await safeSetDoc(
        doc(db, 'settings', 'bot_config'),
        buildFirestoreSettingsPayload(this.settings),
        { merge: true }
      );
      if (res.success) {
        this.pendingFirestoreSettingsSync = false;
        console.log('✅ [AutoTrader] Deferred settings/credentials sync to Firestore succeeded.');
      } else {
        this.scheduleFirestoreSettingsRetry();
      }
    }, 30000);
  }

  public async clearProviderCredentials(provider: 'COINDCX' | 'BINANCE' | 'COINSWITCH'): Promise<ServerBotSettings> {
    if (!this.settingsLoaded) {
      await this.waitUntilSettingsLoaded();
    }
    const updated: any = { ...this.settings };
    if (provider === 'COINDCX') {
      updated.coindcxApiKey = '';
      updated.coindcxApiSecret = '';
      if (updated.exchangeProvider === 'COINDCX' && updated.tradingMode !== 'PAPER') {
        updated.tradingMode = 'PAPER';
      }
      executionAdapter.clearCredentials('COINDCX');
    } else if (provider === 'COINSWITCH') {
      updated.coinswitchApiKey = '';
      updated.coinswitchApiSecret = '';
      if (updated.exchangeProvider === 'COINSWITCH' && updated.tradingMode !== 'PAPER') {
        updated.tradingMode = 'PAPER';
      }
      executionAdapter.clearCredentials('COINSWITCH');
    } else {
      updated.binanceApiKey = '';
      updated.binanceApiSecret = '';
      if (updated.exchangeProvider === 'BINANCE' && updated.tradingMode !== 'PAPER') {
        updated.tradingMode = 'PAPER';
      }
      executionAdapter.clearCredentials('BINANCE');
    }

    this.settings = updated;
    this.cycleSettings = { ...this.settings };
    this.savedVersion++;
    this.updatedAt = new Date().toISOString();
    (this.settings as any).settingsUpdatedAt = Date.now();

    if (!process.env.VITEST) {
      writeLocalJson('settings.json', this.settings);
      await safeSetDoc(doc(db, 'settings', 'bot_config'), {
        ...(provider === 'COINDCX'
          ? { coindcxApiKey: '', coindcxApiSecret: '' }
          : provider === 'COINSWITCH'
          ? { coinswitchApiKey: '', coinswitchApiSecret: '' }
          : { binanceApiKey: '', binanceApiSecret: '' }),
        tradingMode: this.settings.tradingMode,
        settingsUpdatedAt: (this.settings as any).settingsUpdatedAt
      }, { merge: true });
    }

    return this.settings;
  }

  public getSettings(): ServerBotSettings {
    if (!this.settings.strategyBucket || this.settings.strategyBucket.length === 0) {
      this.settings.strategyBucket = DEFAULT_STRATEGY_BUCKET;
    }
    return this.settings;
  }

  public getSavedVersion(): number {
    return this.savedVersion;
  }

  public getUpdatedAt(): string {
    return this.updatedAt;
  }

  public getCycleSettings(): ServerBotSettings {
    return this.cycleSettings;
  }

  public getEngineStatus() {
    const maskCredentials = (obj: any) => {
      if (!obj || typeof obj !== 'object') return {};
      const c = { ...obj };
      const secretKeys = ['binanceApiKey', 'binanceApiSecret', 'telegramBotToken', 'coindcxApiKey', 'coindcxApiSecret', 'coinswitchApiKey', 'coinswitchApiSecret', 'githubPat'];
      for (const k of secretKeys) {
        const isSet = Boolean(c[k] && typeof c[k] === 'string' && c[k].trim() !== '' && c[k] !== 'not set' && c[k] !== 'set');
        c[`${k}Set`] = (c[`${k}Set`] !== undefined) ? Boolean(c[`${k}Set`]) : isSet;
        delete c[k];
      }
      return c;
    };

    return {
      configVersion: this.configVersion,
      savedVersion: this.savedVersion,
      lastScanAt: this.lastScanAt,
      timeframe: this.cycleSettings.timeframe || '15m',
      coinCount: this.cycleSettings.coinCount || 50,
      activeStrategies: this.cycleSettings.activeStrategies || [],
      mode: this.cycleSettings.tradingMode || 'LIVE',
      noTickerSymbols: this.noTickerSymbols,
      cycleSettings: maskCredentials(this.cycleSettings)
    };
  }

  public reloadSettings() {
    this.cycleSettings = { ...this.settings };
    this.configVersion = this.savedVersion;
    console.log(`🔄 [AutoTrader] Engine reloaded settings to version v${this.configVersion}`);
    return this.getEngineStatus();
  }

  /**
   * Fetches and computes the detailed 4H HTF Bias for a symbol
   * including SMA/EMA slope logic, price alignment, and trade filtering explanation.
   */
  public async getHtfBiasDetails(symbol: string = 'BTCUSDT'): Promise<HtfBiasData> {
    const cleanSymbol = (symbol || 'BTCUSDT').toUpperCase();
    let klines = await this.getKlines(cleanSymbol, '4h');
    
    // If not in cache or less than 20 candles, fetch fresh
    if (!klines || klines.length < 20) {
      try {
        let res = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${cleanSymbol}&interval=4h&limit=100`);
        if (!res.ok) {
          const mirror = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${cleanSymbol}&interval=4h&limit=100`);
          if (mirror.ok) res = mirror;
        }
        if (res.ok) {
          const raw = await res.json();
          if (Array.isArray(raw)) {
            klines = raw.map((k: any) => ({
              time: Math.floor(k[0] / 1000),
              open: parseFloat(k[1]),
              high: parseFloat(k[2]),
              low: parseFloat(k[3]),
              close: parseFloat(k[4]),
              volume: parseFloat(k[5]),
            }));
            this.klineCache.set(`${cleanSymbol}_4h`, { klines, time: Date.now() });
          }
        }
      } catch (e) {}
    }

    // Evaluate bias using the 4H slope logic on closed candles
    const closedKlines = klines && klines.length > 1 ? klines.slice(0, -1) : (klines || []);
    const biasData = evaluate4HHtfBias(closedKlines, cleanSymbol);

    // If current price is live in priceStream, update price
    const livePrice = priceStream.getPrice(cleanSymbol);
    if (livePrice && livePrice > 0) {
      biasData.price = livePrice;
    }

    // Attach recent audit rejections from Gate 5 / HTF
    try {
      const audits = getSignalAudits(100);
      const htfRejections = audits.filter(a => 
        a.gateResults?.higherTimeframeAligned === 'FAIL' ||
        a.rejectionReasons?.some(r => r.toLowerCase().includes('htf') || r.toLowerCase().includes('gate 5'))
      );
      biasData.recentRejections = {
        count: htfRejections.length,
        latestReasons: htfRejections.slice(0, 5).map(r => 
          `${r.symbol} (${r.direction}): ${r.rejectionReasons.join('; ')}`
        )
      };
    } catch (e) {}

    return biasData;
  }

  /**
   * Records a symbol's classified regime into the cumulative breadth cache
   */
  public recordSymbolRegimeClassification(symbol: string, classification: RegimeClassificationResult) {
    const existing = this.symbolRegimeStates.get(symbol) || {
      candidateRegime: classification.regime,
      confirmedRegime: classification.regime,
      consecutiveBars: 1,
      latchedBarsRemaining: 0,
      lastCandleTime: Date.now()
    };
    existing.candidateRegime = classification.regime;
    existing.confirmedRegime = classification.regime;
    (existing as any).adx = classification.metrics?.adx || 0;
    (existing as any).atrPct = classification.metrics?.atrPct || 0;
    (existing as any).isUptrend = classification.metrics?.isUptrend || false;
    (existing as any).isDowntrend = classification.metrics?.isDowntrend || false;
    (existing as any).isSqueezed = classification.metrics?.isSqueezed || false;
    (existing as any).timestamp = Date.now();
    this.symbolRegimeStates.set(symbol, existing);
    this.symbolRegimeClassification.set(symbol, classification);
  }

  /**
   * Pre-warms the cumulative altcoin breadth across top 100 volume coins
   */
  public async preWarmMarketBreadth(sampleLimit: number = (this.settings.breadthTopN ?? 100)): Promise<MarketBreadthStats> {
    try {
      const symbols = await this.getTopVolumeSymbols(sampleLimit);
      const baseTf = this.settings.timeframe || '15m';
      const now = Date.now();

      const toFetch = symbols.filter(s => {
        const existing = this.symbolRegimeStates.get(s);
        return !existing || !(existing as any).timestamp || (now - (existing as any).timestamp > 180000);
      });

      if (toFetch.length > 0) {
        const batchSize = 5;
        for (let i = 0; i < toFetch.length; i += batchSize) {
          if (Date.now() < this.rateLimitedUntil) {
            break; // Stop pre-warming immediately when Binance rate-limit backoff is active
          }
          const batch = toFetch.slice(i, i + batchSize);
          await Promise.allSettled(batch.map(async (sym) => {
            try {
              const klines = await this.getKlines(sym, baseTf);
              if (klines && klines.length >= 30) {
                const closedKlines = dropFormingCandle(klines, baseTf);
                const closedPrice = closedKlines[closedKlines.length - 1]?.close || priceStream.getPrice(sym) || 1;
                const cls = classifyMarketRegime(closedKlines, closedPrice);
                this.recordSymbolRegimeClassification(sym, cls);
              }
            } catch (e) {}
          }));
          if (i + batchSize < toFetch.length) {
            await new Promise(resolve => setTimeout(resolve, 200));
          }
        }
      }
    } catch (e) {}
    return this.computeCumulativeMarketBreadth(sampleLimit);
  }

  /**
   * Computes the cumulative market breadth and consensus regime across the top volume coins
   */
  public computeCumulativeMarketBreadth(targetCount: number = (this.settings.breadthTopN ?? 100)): MarketBreadthStats {
    const now = Date.now();
    const allEntries: Array<{
      symbol: string;
      regime: MarketRegimeType;
      adx: number;
      isUptrend: boolean;
      isDowntrend: boolean;
      isSqueezed: boolean;
    }> = [];

    for (const [sym, st] of this.symbolRegimeStates.entries()) {
      const ts = (st as any).timestamp;
      if (ts && (now - ts) < 25 * 60 * 1000) {
        allEntries.push({
          symbol: sym,
          regime: st.confirmedRegime || st.candidateRegime,
          adx: (st as any).adx || 0,
          isUptrend: !!(st as any).isUptrend,
          isDowntrend: !!(st as any).isDowntrend,
          isSqueezed: !!(st as any).isSqueezed
        });
      }
    }

    const entries = allEntries.slice(0, targetCount);
    const total = entries.length;
    if (total === 0) {
      return {
        totalCoins: 0,
        rangingCount: 0,
        rangingPct: 0,
        trendingUpCount: 0,
        trendingUpPct: 0,
        trendingDownCount: 0,
        trendingDownPct: 0,
        compressionCount: 0,
        compressionPct: 0,
        transitionCount: 0,
        transitionPct: 0,
        dominantRegime: 'RANGING',
        recommendedStrategies: ['RANGE_REGIME_V1', 'LIQUIDITY_SWEEP_REVERSAL', 'COIL_BREAKOUT'],
        summary: 'Cumulative breadth initializing across top 100 coins...'
      };
    }

    let rangingCount = 0;
    let trendingUpCount = 0;
    let trendingDownCount = 0;
    let compressionCount = 0;
    let transitionCount = 0;
    let panicCount = 0;
    let deadVolCount = 0;

    for (const e of entries) {
      const r = e.regime;
      const isTrending = (r === 'TRENDING_UP' || r === 'BREAKOUT_UP' || (e.isUptrend && e.adx >= 20)) ||
                         (r === 'TRENDING_DOWN' || r === 'BREAKOUT_DOWN' || (e.isDowntrend && e.adx >= 20));

      if (r === 'PANIC') {
        panicCount++;
      } else if (r === 'DEAD_VOLUME') {
        deadVolCount++;
      } else if (r === 'TRENDING_UP' || r === 'BREAKOUT_UP' || (e.isUptrend && e.adx >= 20)) {
        trendingUpCount++;
      } else if (r === 'TRENDING_DOWN' || r === 'BREAKOUT_DOWN' || (e.isDowntrend && e.adx >= 20)) {
        trendingDownCount++;
      } else if (r === 'COMPRESSION') {
        compressionCount++;
      } else if (r === 'RANGING' || r === 'EXHAUSTION_UP' || r === 'EXHAUSTION_DOWN') {
        rangingCount++;
      } else if (r === 'TRANSITION' || r === 'UNCLEAR') {
        if (e.isSqueezed && !isTrending) {
          compressionCount++;
        } else {
          transitionCount++;
        }
      } else {
        rangingCount++;
      }
    }

    const rangingPct = parseFloat(((rangingCount / total) * 100).toFixed(1));
    const trendingUpPct = parseFloat(((trendingUpCount / total) * 100).toFixed(1));
    const trendingDownPct = parseFloat(((trendingDownCount / total) * 100).toFixed(1));
    const compressionPct = parseFloat(((compressionCount / total) * 100).toFixed(1));
    const transitionPct = parseFloat(((transitionCount / total) * 100).toFixed(1));
    const panicTotal = panicCount + deadVolCount;
    const panicPct = parseFloat(((panicTotal / total) * 100).toFixed(1));

    const totalConsolidationCount = rangingCount + transitionCount;
    const totalConsolidationPct = parseFloat(((totalConsolidationCount / total) * 100).toFixed(1));

    let dominantRegime: MarketRegimeType = 'RANGING';
    let recommendedStrategies: string[] = [];
    let summary = '';
    let notTradableReason: string | null = null;

    // Strict market-wide favorability classification: only activate strategies in clean regimes, otherwise stand by
    const chopSharePct = transitionPct + panicPct;
    if (panicPct >= 35) {
      dominantRegime = 'PANIC';
      recommendedStrategies = [];
      notTradableReason = `Market-wide panic/dead volume (${panicPct}% Panic/Dead Volume across Top ${total} Coins) — strategies on standby`;
      summary = `Standby: Panic/Dead Volume (${panicPct}% across Top ${total} Coins)`;
    } else if (chopSharePct >= 38) {
      dominantRegime = 'TRANSITION';
      recommendedStrategies = [];
      notTradableReason = `Unfavorable choppy market (${chopSharePct.toFixed(1)}% Transition/Panic across Top ${total} Coins) — standing by to preserve capital`;
      summary = `Standby: Choppy Transition (${chopSharePct.toFixed(1)}% Disorder across Top ${total} Coins)`;
    } else if (trendingUpPct >= 22 && trendingDownPct >= 22) {
      dominantRegime = 'TRANSITION';
      recommendedStrategies = [];
      notTradableReason = `Split whipsaw market (${trendingUpPct}% Up vs ${trendingDownPct}% Down across Top ${total} Coins) — standing by`;
      summary = `Standby: Split Whipsaw (${trendingUpPct}% Up / ${trendingDownPct}% Down)`;
    } else if (trendingUpPct >= 38 && (trendingUpPct - trendingDownPct) >= 18 && trendingUpPct >= (rangingPct + transitionPct) && chopSharePct < 30) {
      dominantRegime = 'TRENDING_UP';
      recommendedStrategies = STRATEGIES_BY_REGIME.TRENDING_UP;
      summary = `Bullish Trend Consensus (${trendingUpPct}% of Top ${total} Coins Trending Up)`;
    } else if (trendingDownPct >= 38 && (trendingDownPct - trendingUpPct) >= 18 && trendingDownPct >= (rangingPct + transitionPct) && chopSharePct < 30) {
      dominantRegime = 'TRENDING_DOWN';
      recommendedStrategies = STRATEGIES_BY_REGIME.TRENDING_DOWN;
      summary = `Bearish Trend Consensus (${trendingDownPct}% of Top ${total} Coins Trending Down)`;
    } else if (compressionPct >= 30 && chopSharePct < 30) {
      dominantRegime = 'COMPRESSION';
      recommendedStrategies = STRATEGIES_BY_REGIME.COMPRESSION;
      summary = `Volatility Compression Consensus (${compressionPct}% of Top ${total} Coins Coiling)`;
    } else if (rangingPct >= 35 && chopSharePct < 30) {
      dominantRegime = 'RANGING';
      recommendedStrategies = STRATEGIES_BY_REGIME.RANGING;
      summary = `Range Consolidation Consensus (${rangingPct}% Clean Range across Top ${total} Coins)`;
    } else if ((rangingPct + compressionPct) >= 50 && chopSharePct < 20) {
      dominantRegime = compressionPct > rangingPct ? 'COMPRESSION' : 'RANGING';
      recommendedStrategies = STRATEGIES_BY_REGIME[dominantRegime];
      summary = `Low-Chop Consolidation (${rangingPct}% Range, ${compressionPct}% Coil across Top ${total} Coins)`;
    } else {
      dominantRegime = 'TRANSITION';
      recommendedStrategies = [];
      notTradableReason = `Unfavorable mixed breadth (${trendingUpPct}% Up, ${trendingDownPct}% Down, ${rangingPct}% Range, ${compressionPct}% Coil, ${chopSharePct.toFixed(0)}% Chop) — strategies on standby`;
      summary = `Standby: Mixed / Low-Conviction Breadth across Top ${total} Coins`;
    }

    // Never recommend user-deleted strategies
    const deletedList = Array.isArray(this.settings.deletedStrategies) ? this.settings.deletedStrategies : [];
    recommendedStrategies = Array.from(new Set(filterDeletedStrategies(recommendedStrategies, deletedList)));

    return {
      totalCoins: total,
      rangingCount,
      rangingPct,
      trendingUpCount,
      trendingUpPct,
      trendingDownCount,
      trendingDownPct,
      compressionCount,
      compressionPct,
      transitionCount,
      transitionPct,
      panicCount: panicTotal,
      panicPct,
      dominantRegime,
      recommendedStrategies,
      summary,
      notTradableReason
    };
  }

  /**
   * Hybrid Global Market Regime Filter (Cumulative Top 100 Coins + BTC/ETH Benchmark):
   * Assesses overall crypto macro health across all top coins cumulatively.
   */
  public async getGlobalRegime(forceRefresh = false): Promise<GlobalMarketRegime> {
    const now = Date.now();
    if (!forceRefresh && this.cachedGlobalRegime && (now - this.lastGlobalRegimeTime < 45000)) {
      return this.cachedGlobalRegime;
    }

    try {
      const globalSymbol = this.settings.globalFilterSymbol || 'BTCUSDT';
      const btcKlines4H = await this.getKlines('BTCUSDT', '4h');
      const btcKlines1H = await this.getKlines('BTCUSDT', '1h');
      const btcPrice = priceStream.getPrice('BTCUSDT') || (btcKlines4H.length > 0 ? btcKlines4H[btcKlines4H.length - 1].close : 68000);

      // Pre-warm breadth across top 100 volume coins if we have fewer than 95 tracked coins
      let validTrackedCount = 0;
      for (const st of this.symbolRegimeStates.values()) {
        if ((st as any).timestamp && (now - (st as any).timestamp < 25 * 60 * 1000)) validTrackedCount++;
      }
      const targetBreadth = this.settings.breadthTopN ?? 100;
      if (validTrackedCount < Math.floor(targetBreadth * 0.95)) {
        await this.preWarmMarketBreadth(targetBreadth);
      }

      const breadth = this.computeCumulativeMarketBreadth(targetBreadth);

      if (!btcKlines4H || btcKlines4H.length < 25) {
        // Preserve last valid macro regime during temporary Binance 429/network blips instead of wiping breadth to 0%
        if (this.cachedGlobalRegime && (this.cachedGlobalRegime.breadth?.totalCoins ?? 0) >= 8) {
          this.cachedGlobalRegime = {
            ...this.cachedGlobalRegime,
            btcPrice,
            timestamp: now
          };
          this.lastGlobalRegimeTime = now;
          return this.cachedGlobalRegime;
        }
        const fallback: GlobalMarketRegime = {
          regime: breadth.dominantRegime || 'RANGING',
          label: `MACRO: Top ${breadth.totalCoins} Coins – ${breadth.summary}`,
          details: `Cumulative evaluation active (${breadth.rangingPct}% Ranging, ${breadth.trendingUpPct}% Up, ${breadth.trendingDownPct}% Down)`,
          symbol: `TOP_${breadth.totalCoins || targetBreadth}_COINS`,
          timestamp: now,
          isTradable: true,
          macroColor: 'AMBER',
          btcPrice,
          breadth,
          activeStrategies: [...(this.settings.activeStrategies || [])],
          notTradableReason: null
        };
        this.cachedGlobalRegime = fallback;
        this.lastGlobalRegimeTime = now;
        return fallback;
      }

      // Evaluate institutional 3-Layer regime (4H confirmed by 1H) for benchmark anchor
      const klines1HForL3 = btcKlines1H && btcKlines1H.length >= 25 ? btcKlines1H : btcKlines4H;
      const regimeResult = evaluateRegimeLayer2(btcKlines4H, klines1HForL3, this.settings as any);
      const adx = regimeResult.metrics.adx14;
      const atrPercentile = regimeResult.metrics.atrPercentile / 100;

      // Evaluate Layer 1 Direction Bias (1D + 4H) with Cumulative Breadth integration
      const btcKlines1D = await this.getKlines('BTCUSDT', '1d');
      const ethKlines4H = await this.getKlines('ETHUSDT', '4h');
      const biasResult = evaluateDirectionBias(
        btcKlines1D && btcKlines1D.length >= 15 ? btcKlines1D : btcKlines4H,
        btcKlines4H,
        ethKlines4H,
        [],
        0.0001,
        [],
        55,
        btcPrice,
        breadth,
        this.settings as any
      );

      // Derive unified recommended direction by breadth consensus
      const dirEval = getRecommendedRegimeDirection(biasResult, regimeResult, breadth);
      let recommendedDirection = dirEval.recommendedDirection;

      // Evaluate Layer 3 Tradeability Gate (Fee Drag vs 1R Stop Loss)
      const btcSpreadBps = this.tickerLiquidityMap.get('BTCUSDT')?.spreadBps ?? 1.8;
      const tradeability = evaluateTradeabilityLayer3(klines1HForL3, this.settings as any, { spreadBps: btcSpreadBps });
      const isL3GateActive = this.settings.layer3TradeabilityGateEnabled !== false && !(this.settings as any).bypassRegimeTradeabilityGate;
      const maxFeeDrag = this.settings.maxFeeDragPctOf1R ?? 15.0;
      const isNoTrade = isL3GateActive && (tradeability.status === 'NO_TRADE' || tradeability.feeDragShareOf1R > maxFeeDrag);
      let isTradable = !isNoTrade;
      let macroColor: 'GREEN' | 'AMBER' | 'RED' = 'AMBER';
      let finalRegime: MarketRegimeType = 'RANGING';
      let finalLabel = 'MACRO: AMBER – Cumulative Altcoin Range';
      let finalDetails = '';

      // CUMULATIVE TOP 100 COINS + BTC ANCHOR FAVORABILITY CHECK (Only trade in clean favorable regimes, else STANDBY)
      if (breadth.totalCoins >= 8) {
        const favorability = evaluateMacroMarketFavorability({
          totalCoins: breadth.totalCoins,
          trendingUpPct: breadth.trendingUpPct,
          trendingDownPct: breadth.trendingDownPct,
          rangingPct: breadth.rangingPct,
          compressionPct: breadth.compressionPct,
          transitionPct: breadth.transitionPct,
          panicPct: breadth.panicPct ?? 0,
          btcAnchorRegime: regimeResult.primaryRegime,
          btcAdx: adx,
          btcBiasScore: biasResult.totalScore
        });

        finalRegime = favorability.effectiveRegime as MarketRegimeType;
        breadth.dominantRegime = finalRegime;

        if (!favorability.isFavorable) {
          macroColor = 'RED';
          recommendedDirection = 'NEUTRAL';
          isTradable = false;
          breadth.recommendedStrategies = [];
          breadth.notTradableReason = favorability.standbyReason;
          finalLabel = `MACRO: STANDBY – ${favorability.summary}`;
          finalDetails = `Cumulative Consensus across Top ${breadth.totalCoins} Coins: ${favorability.standbyReason || 'Unfavorable market conditions'}. Standing by in cash until a clean regime forms.`;
        } else {
          // Clear any stale standby reason/empty recommendations from breadth-only heuristic
          breadth.notTradableReason = null;
          if (!breadth.recommendedStrategies || breadth.recommendedStrategies.length === 0) {
            const deletedSet = Array.isArray(this.settings.deletedStrategies) ? this.settings.deletedStrategies : [];
            const matrixList = this.settings.regimeStrategyMatrix?.[finalRegime];
            const fallbackStrats = (Array.isArray(matrixList) && matrixList.length > 0)
              ? matrixList
              : (STRATEGIES_BY_REGIME[finalRegime] || []);
            breadth.recommendedStrategies = Array.from(new Set(filterDeletedStrategies(fallbackStrats, deletedSet)));
          }
          breadth.summary = favorability.summary;

          if (finalRegime === 'TRENDING_DOWN') {
            macroColor = 'RED';
            recommendedDirection = 'SHORT';
            finalLabel = `MACRO: RED – Cumulative Downtrend (${breadth.trendingDownPct}% of Top ${breadth.totalCoins} Coins Trending Down)`;
            finalDetails = `Cumulative Consensus across Top ${breadth.totalCoins} Coins: ${favorability.summary} (${breadth.trendingDownPct}% Down vs ${breadth.trendingUpPct}% Up). Directional Bias: SHORT. Active Strategies: ${breadth.recommendedStrategies.join(', ')}.`;
          } else if (finalRegime === 'TRENDING_UP') {
            macroColor = 'GREEN';
            recommendedDirection = 'LONG';
            finalLabel = `MACRO: GREEN – Cumulative Uptrend (${breadth.trendingUpPct}% of Top ${breadth.totalCoins} Coins Trending Up)`;
            finalDetails = `Cumulative Consensus across Top ${breadth.totalCoins} Coins: ${favorability.summary} (${breadth.trendingUpPct}% Up vs ${breadth.trendingDownPct}% Down). Directional Bias: LONG. Active Strategies: ${breadth.recommendedStrategies.join(', ')}.`;
          } else if (finalRegime === 'COMPRESSION') {
            macroColor = 'AMBER';
            recommendedDirection = favorability.recommendedDirection === 'NEUTRAL' ? 'BOTH' : favorability.recommendedDirection;
            finalLabel = `MACRO: PURPLE – Cumulative Compression (${breadth.compressionPct}% of Top ${breadth.totalCoins} Coins Coiling)`;
            finalDetails = `Cumulative Consensus across Top ${breadth.totalCoins} Coins: Broad volatility contraction (${breadth.compressionPct}% Squeezed). Directional Bias: ${recommendedDirection}. Active Strategies: ${breadth.recommendedStrategies.join(', ')}.`;
          } else {
            macroColor = 'AMBER';
            recommendedDirection = favorability.recommendedDirection === 'NEUTRAL' ? 'BOTH' : favorability.recommendedDirection;
            finalLabel = `MACRO: AMBER – Cumulative Range (${breadth.rangingPct}% of Top ${breadth.totalCoins} Coins Ranging)`;
            finalDetails = `Cumulative Consensus across Top ${breadth.totalCoins} Coins: ${breadth.rangingCount} Clean Ranging (${breadth.rangingPct}%), ${breadth.transitionCount} Transition (${breadth.transitionPct}%). Directional Bias: ${recommendedDirection}. Active Strategies: ${breadth.recommendedStrategies.join(', ')}.`;
          }
        }

        // BTC 1H Fast-Turnaround Detector: unlock two-sided trading early when BTC 1H momentum flips
        // against a lagging breadth/1D consensus so the bot catches reversals early instead of staying stuck in stale-direction entries.
        if ((recommendedDirection === 'LONG' || recommendedDirection === 'SHORT') && klines1HForL3 && klines1HForL3.length >= 25) {
          const closed1H = dropFormingCandle(klines1HForL3, '1h');
          const c1h = closed1H.map(k => k.close);
          if (c1h.length >= 22) {
            const ema9_1h = calculateEMA(c1h, 9);
            const ema21_1h = calculateEMA(c1h, 21);
            const lastClose1h = c1h[c1h.length - 1];
            const prev3Close1h = c1h[Math.max(0, c1h.length - 4)];
            const prev6Close1h = c1h[Math.max(0, c1h.length - 7)];
            const ret3Pct = prev3Close1h > 0 ? ((lastClose1h - prev3Close1h) / prev3Close1h) * 100 : 0;
            const ret6Pct = prev6Close1h > 0 ? ((lastClose1h - prev6Close1h) / prev6Close1h) * 100 : 0;
            const e9 = ema9_1h[ema9_1h.length - 1];
            const e21 = ema21_1h[ema21_1h.length - 1];
            const btcFlipBearish = recommendedDirection === 'LONG' && (
              (e9 < e21 && lastClose1h < e21 && ret3Pct <= -0.6) ||
              (lastClose1h < e9 && ret3Pct <= -0.85) ||
              (lastClose1h < e21 && ret6Pct <= -1.25) ||
              (lastClose1h < e21 && ret3Pct <= -1.0 && breadth.trendingDownPct > breadth.trendingUpPct)
            );
            const btcFlipBullish = recommendedDirection === 'SHORT' && (
              (e9 > e21 && lastClose1h > e21 && ret3Pct >= 0.6) ||
              (lastClose1h > e9 && ret3Pct >= 0.85) ||
              (lastClose1h > e21 && ret6Pct >= 1.25) ||
              (lastClose1h > e21 && ret3Pct >= 1.0 && breadth.trendingUpPct > breadth.trendingDownPct)
            );
            if (btcFlipBearish || btcFlipBullish) {
              const flipDir = btcFlipBearish ? 'BEARISH' : 'BULLISH';
              recommendedDirection = 'BOTH';
              macroColor = 'AMBER';
              finalDetails += ` · Early Turnaround Alert: BTC 1H flipped ${flipDir} (${ret3Pct >= 0 ? '+' : ''}${ret3Pct.toFixed(2)}% / 3h, ${ret6Pct >= 0 ? '+' : ''}${ret6Pct.toFixed(2)}% / 6h), unlocking two-sided trading`;
            }
          }
        }

        finalDetails += ` · BTC Anchor: ${regimeResult.primaryRegime} (ADX ${adx.toFixed(1)}) · Recommended Direction: ${recommendedDirection}`;
      } else {
        // Fallback to BTC anchor if altcoin breadth is still populating
        if (regimeResult.primaryRegime === 'COMPRESSION') {
          finalRegime = 'COMPRESSION';
          finalLabel = 'MACRO: PURPLE – Volatility Compression';
          finalDetails = `Institutional 4H Compression (${regimeResult.regimeAgeDurationStr}, ADX ${adx.toFixed(1)}, BBW ${regimeResult.metrics.bbBandwidthPercentile.toFixed(0)}th %ile). Favor Coil Breakout.`;
          macroColor = 'AMBER';
        } else if (regimeResult.primaryRegime === 'TREND') {
          const isUptrend = regimeResult.metrics.emaAlignment.includes('BULLISH');
          finalRegime = isUptrend ? 'TRENDING_UP' : 'TRENDING_DOWN';
          finalLabel = `MACRO: GREEN – ${isUptrend ? 'Uptrend' : 'Downtrend'}`;
          finalDetails = `Institutional 4H Trend Regime (ADX ${adx.toFixed(1)}). Trend Pullback & Order Block favored.`;
          macroColor = 'GREEN';
        } else if (regimeResult.primaryRegime === 'EXPANSION') {
          finalRegime = 'BREAKOUT_UP';
          finalLabel = 'MACRO: AMBER – High Volatility Expansion';
          finalDetails = `Institutional 4H Expansion/Climax (ATR% ${regimeResult.metrics.atrPercentile.toFixed(0)}th %ile). Order Block / Climax Reversal favored.`;
          macroColor = 'AMBER';
        } else {
          finalRegime = 'RANGING';
          finalLabel = 'MACRO: AMBER – Range Chop';
          finalDetails = `Institutional 4H Range Chop (ADX ${adx.toFixed(1)}). Liquidity Sweep Reversal favored.`;
          macroColor = 'AMBER';
        }
      }

      let ethPrice: number | undefined = undefined;
      if (globalSymbol === 'BTC_ETH') {
        ethPrice = priceStream.getPrice('ETHUSDT') || (ethKlines4H.length > 0 ? ethKlines4H[ethKlines4H.length - 1].close : 3500);
      }

      if (!isL3GateActive) {
        finalDetails += ` · Layer 3 Gate: Bypassed by User`;
      } else if (!isTradable) {
        finalDetails += ` · ⚠️ Layer 3 Gate: ${tradeability.lowEdgeReason}`;
      } else {
        finalDetails += ` · Layer 3 Gate: Passed (${tradeability.feeDragShareOf1R.toFixed(1)}% Fee Drag)`;
      }

      const notTradableReason = !isTradable ? (breadth.notTradableReason || tradeability.lowEdgeReason || 'Market condition not tradable') : null;

      // Compute realistic macro regime confidence (0-100) so LSR and downstream gates never starve on undefined/0
      const rawRegimeConf = Number((regimeResult as any)?.confidence ?? dirEval?.confidence ?? 0);
      const breadthDominancePct = Math.max(
        breadth.rangingPct || 0,
        breadth.compressionPct || 0,
        breadth.trendingUpPct || 0,
        breadth.trendingDownPct || 0
      );
      const computedMacroConf = isTradable
        ? Math.min(95, Math.max(64, Math.round(rawRegimeConf > 0 ? Math.max(rawRegimeConf, 55 + breadthDominancePct * 0.4) : 64 + breadthDominancePct * 0.35)))
        : Math.min(55, Math.max(30, Math.round(rawRegimeConf || 40)));

      const result: GlobalMarketRegime = {
        regime: finalRegime,
        label: finalLabel,
        details: finalDetails,
        symbol: `TOP_${breadth.totalCoins || 100}_COINS`,
        timestamp: now,
        isTradable,
        macroColor,
        recommendedDirection,
        confidence: computedMacroConf,
        directionBiasScore: biasResult.totalScore,
        directionBiasLabel: biasResult.label,
        btcPrice,
        ethPrice,
        adx,
        atrPercentile,
        breadth,
        activeStrategies: [...(this.settings.activeStrategies || [])],
        notTradableReason
      };

      this.cachedGlobalRegime = result;
      this.lastGlobalRegimeTime = now;
      return result;
    } catch (e) {
      console.warn('AutoTrader getGlobalRegime error:', e);
      return {
        regime: 'RANGING',
        label: 'Global Altcoin Consensus',
        details: 'Cumulative top coins evaluation active',
        symbol: 'TOP_100_COINS',
        timestamp: now,
        isTradable: true,
        macroColor: 'AMBER',
        activeStrategies: [...(this.settings.activeStrategies || [])],
        notTradableReason: null
      };
    }
  }

  public updateDemoBalance(pnl: number) {
    const current = this.settings.demoBalance !== undefined ? this.settings.demoBalance : (this.settings.startingBalance || 10000);
    this.settings.demoBalance = current + pnl;
    this.settings.equitySnapshots = this.settings.equitySnapshots || [];
    this.settings.equitySnapshots.push({ time: new Date().toISOString(), balance: this.settings.demoBalance });
    if (this.settings.equitySnapshots.length > 2000) {
      this.settings.equitySnapshots = this.settings.equitySnapshots.slice(-2000);
    }
    this.saveSettings(this.settings).catch(() => {});
  }

  public resetCircuitBreakers() {
    this.accountCircuitBreakerUntil = 0;
    this.accountRecentLosses = [];
    this.strategyRecentLosses.clear();
    this.strategyPausedUntil.clear();
    this.directionRecentLosses.clear();
    this.directionPausedUntil.clear();
    this.symbolQuarantineUntil.clear();
    this.symbolConsecutiveLosses.clear();
    this.symbolLastLoss.clear();
    console.log('🔄 [AutoTrader] Reset all portfolio, strategy, direction loss streaks, quarantine records, and circuit breakers.');
  }

  public getEffectiveAccountEquity(): number {
    const isInrExchange =
      this.settings.exchangeProvider === 'COINDCX' ||
      this.settings.exchangeProvider === 'COINSWITCH' ||
      executionAdapter.isInrProvider();
    if (executionAdapter.getIsLive()) {
      // Capital preservation: NEVER fabricate a paper fallback balance in Live mode when real balance is ₹0 or unfetched
      const liveBal = executionAdapter.getLastLiveBalance();
      if (liveBal) {
        return Math.max(0, Number(liveBal.availableBalance ?? 0));
      }
      return 0;
    }
    const openAllocated = positionMonitor
      .getActivePositions()
      .reduce((sum, p) => sum + (Number(p.allocated_balance) || 0), 0);
    if (isInrExchange) {
      const sim = coinDcxSimulator.getSimulatedWallet(openAllocated);
      if (sim && Number.isFinite(sim.availableBalance)) {
        return Math.max(0, sim.availableBalance);
      }
      const fallbackPaper = this.settings.coindcxDemoBalanceInr || this.settings.coindcxStartingBalanceInr || 2500;
      return Math.max(0, fallbackPaper - openAllocated);
    }
    const baseDemo = (this.settings.demoBalance !== undefined && this.settings.demoBalance > 0)
      ? this.settings.demoBalance
      : (this.settings.startingBalance || 1000);
    return Math.max(0, baseDemo - openAllocated);
  }

  private processPendingSMC(prices: Map<string, number>) {
    if (!this.isEngineActive()) return;
    const now = Date.now();
    for (const [symbol, setup] of this.pendingSmcSetups.entries()) {
      if (now > setup.expiryTime) {
        console.log(`🤖 [SMC] Setup for ${symbol} expired.`);
        this.pendingSmcSetups.delete(symbol);
        continue;
      }

      const price = prices.get(symbol);
      if (!price) continue;

      let triggered = false;
      if (setup.direction === 'LONG' && price <= setup.entryPrice && price >= setup.sl) {
          triggered = true;
      } else if (setup.direction === 'SHORT' && price >= setup.entryPrice && price <= setup.sl) {
          triggered = true;
      }

      if (triggered) {
          console.log(`⚡ [SMC] Retracement confirmed for ${symbol}! Tapped FVG zone. Executing...`);
          this.pendingSmcSetups.delete(symbol);
          
          if (!this.isEngineActive()) {
            console.log(`🛑 [SMC] Trade execution blocked for ${symbol}: Engine is stopped.`);
            continue;
          }

          if (this.settings.killSwitchActive || riskManager.getRiskStatus().killSwitchActive) {
            console.log(`🛑 [SMC] Trade execution blocked for ${symbol}: Emergency Kill Switch active.`);
            continue;
          }

          const activePositions = positionMonitor.getActivePositions();
          if (activePositions.some(p => p.symbol === symbol) || this.pendingSymbols.has(symbol)) {
            console.log(`🛑 [SMC] Setup for ${symbol} skipped: Position already active or pending.`);
            continue;
          }

          // Anti-Whipsaw & Trade Management Check
          const smcGate = this.checkTradeManagementGate(symbol, setup.direction);
          if (!smcGate.allowed) {
            console.log(`🛡️ [SMC] Setup for ${symbol} blocked by Trade Management: ${smcGate.reason}`);
            continue;
          }

          // Spread Check
          const liq = this.tickerLiquidityMap.get(symbol);
          const spreadPct = liq && liq.spreadBps ? (liq.spreadBps / 100) : 0;
          const maxSpread = this.settings.maxSpread ?? 0.2;
          if (spreadPct > maxSpread) {
            console.log(`🚫 [SMC] Setup for ${symbol} rejected: Spread too wide (${spreadPct.toFixed(3)}% > ${maxSpread.toFixed(3)}%)`);
            this.tradeCooldowns.set(symbol, Date.now() + 60000);
            continue;
          }

          // Min RR Check
          if (setup.sl && setup.tp1) {
            const riskDist = Math.abs(price - setup.sl);
            const rewardDist = Math.abs(setup.tp1 - price);
            const rr = riskDist > 0 ? (rewardDist / riskDist) : 0;
            const minRR = this.settings.minRRRatio ?? 1.5;
            if (rr < minRR) {
              console.log(`🚫 [SMC] Setup for ${symbol} rejected: R:R (${rr.toFixed(2)}) is below minimum required (${minRR})`);
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              continue;
            }
          }

          // Enforce Strict Risk parameter
          const accountEquity = this.getEffectiveAccountEquity();
          const riskPct = this.settings.accountRiskPct ? (this.settings.accountRiskPct / 100) : 0.015; // default 1.5%
          const userTargetAlloc = accountEquity * ((this.settings.positionSizePct || 10) / 100);
          const remainingExposure = riskManager.getRemainingExposure(accountEquity);
          const maxAllocation = Math.min(userTargetAlloc, remainingExposure);
          
          if (maxAllocation <= 0) {
              console.log(`🛡️ [SMC] Setup for ${symbol} skipped: Portfolio exposure limit reached.`);
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              continue;
          }

          const safeSize = riskManager.calculateSafePositionSize(
              accountEquity,
              price,
              setup.sl,
              setup.direction,
              { 
                maxLeverage: this.settings.leverage || 1, 
                maxAllocation,
                minLiqBuffer: this.settings.minLiqBuffer,
                maxAccountExposureMultiplier: this.settings.maxAccountExposureMultiplier,
                minStopDistancePct: this.settings.minStopDistancePct !== undefined ? (this.settings.minStopDistancePct > 1 ? this.settings.minStopDistancePct / 100 : this.settings.minStopDistancePct) : undefined,
                maxStopDistancePct: this.settings.maxStopDistancePct !== undefined ? (this.settings.maxStopDistancePct > 1 ? this.settings.maxStopDistancePct / 100 : this.settings.maxStopDistancePct) : undefined,
                maxMarginInr: Number(this.settings.maxTradeMarginInr || 200),
                maxRiskInr: Number(this.settings.maxRiskPerTradeInr || 100),
                usdtToInrRate: executionAdapter.getUsdtToInrRate(),
                isMarginInr:
                  this.settings.exchangeProvider === 'COINSWITCH' ||
                  executionAdapter.getExchangeProvider() === 'COINSWITCH' ||
                  ((this.settings.exchangeProvider === 'COINDCX' || executionAdapter.getExchangeProvider() === 'COINDCX') &&
                    (this.settings.coindcxMarginCurrency === 'INR' || !this.settings.coindcxMarginCurrency))
              },
              riskPct
          );
          
          if (safeSize.rejected || safeSize.contracts <= 0) {
              console.log(`🚫 [SMC] Setup for ${symbol} rejected by RiskManager: ${safeSize.reason}`);
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              continue;
          }

          const riskCheck = riskManager.checkEntryAllowed(accountEquity, safeSize.allocatedBalance, activePositions.length);
          if (!riskCheck.allowed) {
              console.log(`🛡️ [SMC] Trade blocked by RiskManager for ${symbol}: ${riskCheck.reason}`);
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              continue;
          }

          const smcStopDist = Math.abs(price - setup.sl);
          const smcStopPct = price > 0 ? (smcStopDist / price) * 100 : 0;
          if (smcStopPct > 2.5) {
            console.warn(`🛡️ [SMC] Order skipped for ${symbol}: Stop loss distance (${smcStopPct.toFixed(2)}%) exceeds 2.5% ceiling.`);
            this.tradeCooldowns.set(symbol, Date.now() + 60000);
            continue;
          }

          oms.placeOrder(symbol, setup.direction, price, setup.score, 0, {
             strategy: 'LIQUIDITY_SWEEP_REVERSAL',
             marketRegime: 'Liquidity Hunt / FVG Reversal',
             qty: safeSize.contracts,
             allocatedBalance: safeSize.allocatedBalance,
             leverage: safeSize.leverage,
             sl: setup.sl,
             tp1: setup.tp1
          }).catch((err) => {
             if (err.message && (err.message.includes("-2015") || err.message.includes("Invalid API-key") || err.message.includes("permissions for action"))) {
               console.warn(`🛡️ [SMC] Order execution notice for ${symbol}: Exchange credentials invalid or unauthorized (-2015).`);
             } else if (err.message && (err.message.includes("Stop loss distance") || err.message.includes("exceeds maximum allowed threshold"))) {
               console.warn(`🛡️ [SMC] Order skipped for ${symbol}: ${err.message}`);
             } else {
               console.error(`SMC error opening ${symbol}:`, err);
             }
             this.tradeCooldowns.set(symbol, Date.now() + 60000);
          });
      }
    }
  }

  public getScanIntervalSec(): number {
    return 5;
  }

  public startLoop() {
    this.isRunning = true;
    this.settings.autoTradeEnabled = true;
    if (this.loopInterval) clearInterval(this.loopInterval);
    // Background autonomous scan every 5 seconds for sniper execution
    this.loopInterval = setInterval(() => {
      this.runScanCycle();
    }, this.getScanIntervalSec() * 1000);
    console.log('▶️ [AutoTrader] Engine STARTED. Autonomous scanning & new trade execution active.');
  }

  public stopLoop() {
    this.isRunning = false;
    this.settings.autoTradeEnabled = false;
    if (this.loopInterval) {
      clearInterval(this.loopInterval);
      this.loopInterval = null;
    }
    this.pendingSymbols.clear();
    this.pendingSmcSetups.clear();
    console.log('🛑 [AutoTrader] Engine STOPPED. All new trade execution halted.');
  }

  private isScanning = false;

  public async runScanCycle() {
    if (!this.isEngineActive()) return;
    if (this.isScanning) return;
    
    
    if (priceStream.isStale) {
      console.warn("🛡️ [AutoTrader] Skipping cycle: Market Data is STALE. Failing closed.");
      return;
    }
    
    this.isScanning = true;
    executionAnalyticsService.beginScanCycle();
    const cycleStartMs = performance.now();
    let symbolsEvaluatedCount = 0;
    let entriesOpenedForTelemetry = 0;
    let activeStrategiesForTelemetry: string[] = [];

    // Snapshot cycle settings once at start of cycle
    this.cycleSettings = { ...this.settings };
    this.configVersion = this.savedVersion;
    this.lastScanAt = Date.now();
    this.pruneInMemoryCaches();

    try {
      const activePositions = positionMonitor.getActivePositions();
      const openCount = activePositions.length;
      const maxTrades = this.cycleSettings.maxConcurrentTrades ?? 5;
      
      if (openCount >= maxTrades) {
        return; // Max concurrent trade limit reached
      }

      if (this.cycleSettings.killSwitchActive || riskManager.getRiskStatus().killSwitchActive) {
        this.logScanResult('GLOBAL', 'NEUTRAL', false, 'Emergency Kill Switch Active: New executions halted', 0, 0, 0, 0, {
          stage: 'PRE_SCAN',
          rejectionReasons: ['Emergency Kill Switch Active']
        });
        return;
      }

      // High-availability market scanning proceeds using dual mirrors (fapi + data-api)

      // Refresh real-time 24h volume & bookTicker spread data
      await this.refreshLiquidityData();

      // Autonomous Background Regime Strategy Alignment (Guarded by 10-minute stability lock, except on 3 consecutive confirmed cycles)
      if (this.cycleSettings.autoRegimeStrategySync) {
        try {
          const now = Date.now();
          const cooldownMs = 10 * 60 * 1000;
          const lastSwitch = this.cycleSettings.lastAutoRegimeSwitchTime || 0;
          const timeSinceSwitch = now - lastSwitch;
          const macro = await this.getGlobalRegime();
          const currentApplied = this.cycleSettings.lastAutoRegimeApplied || 'RANGING';

          // (a) TRANSITION/UNCLEAR dominant regime -> keep current activeStrategies, do not map to RANGING
          const isTransitionOrUnclear = macro.regime === 'TRANSITION' || macro.regime === 'UNCLEAR';

          // (b) require the new regime to persist 3 consecutive cycles before switching (replace the hasRegimeChanged cooldown bypass)
          if (!isTransitionOrUnclear && macro.regime !== currentApplied) {
            if (this.pendingRegime === macro.regime) {
              this.pendingRegimeConsecutiveCycles++;
            } else {
              this.pendingRegime = macro.regime;
              this.pendingRegimeConsecutiveCycles = 1;
            }
          } else {
            this.pendingRegime = null;
            this.pendingRegimeConsecutiveCycles = 0;
          }

          const isConfirmedRegimeChange = this.pendingRegimeConsecutiveCycles >= 3;

          let targetStrats: string[] = [];
          let source = 'STRATEGIES_BY_REGIME';
          const notTradableReason = !macro.isTradable
            ? (macro.notTradableReason || macro.details || 'Market condition not tradable')
            : null;

          const deletedSet = Array.isArray(this.cycleSettings.deletedStrategies) ? this.cycleSettings.deletedStrategies : [];
          const curList = filterDeletedStrategies(
            this.cycleSettings.activeStrategies || [this.cycleSettings.activeStrategy || ''],
            deletedSet
          );

          if (!macro.isTradable) {
            targetStrats = [];
            source = 'SAFETY_LOCKOUT';
          } else if (isTransitionOrUnclear) {
            // Stand aside cleanly during unconfirmed transition / unclear market regimes
            targetStrats = [];
            source = 'STAND_ASIDE (TRANSITION/UNCLEAR)';
          } else {
            // (c) read settings.regimeStrategyMatrix if present, else STRATEGIES_BY_REGIME (strict 1-to-1 regime matching — no weak hybrid leaks)
            const matrix = this.cycleSettings.regimeStrategyMatrix;
            if (matrix && Array.isArray(matrix[macro.regime]) && matrix[macro.regime].length > 0) {
              targetStrats = [...matrix[macro.regime]];
              source = 'settings.regimeStrategyMatrix';
            } else if (macro.breadth && macro.breadth.recommendedStrategies && macro.breadth.recommendedStrategies.length > 0) {
              targetStrats = [...macro.breadth.recommendedStrategies];
              source = 'breadth.recommendedStrategies';
            } else if (macro.regime && STRATEGIES_BY_REGIME[macro.regime as MarketRegimeType]) {
              targetStrats = [...STRATEGIES_BY_REGIME[macro.regime as MarketRegimeType]];
              source = 'STRATEGIES_BY_REGIME';
            } else {
              targetStrats = curList;
              source = 'CURRENT_ACTIVE_FALLBACK';
            }
          }

          // (e) write 'VCB' instead of 'VOLATILITY_COMPRESSION' into activeStrategies and NEVER resurrect deletedStrategies
          targetStrats = Array.from(
            new Set(
              filterDeletedStrategies(
                targetStrats.map(s => s === 'VOLATILITY_COMPRESSION' ? 'VCB' : s),
                deletedSet
              )
            )
          );

          console.log(`[AutoTrader] Strategy matrix source: ${source} for regime ${macro.regime} (pending persistence count: ${this.pendingRegimeConsecutiveCycles}/3)`);

          this.lastTargetStrategies = [...targetStrats];

          const isAligned = targetStrats.length === curList.length && targetStrats.every(s => curList.includes(s));
          const lastTargetKey = (this.cycleSettings as any).lastAutoTargetKey || '';
          const currentTargetKey = !macro.isTradable ? 'NOT_TRADABLE' : targetStrats.join(',');
          const hasTargetChanged = lastTargetKey !== currentTargetKey;

          if (!this.cycleSettings.lastAutoRegimeSwitchTime || timeSinceSwitch >= cooldownMs || isConfirmedRegimeChange || (!macro.isTradable && !isAligned)) {
            if (!isAligned || hasTargetChanged || isConfirmedRegimeChange) {
              const summaryText = !macro.isTradable
                ? `Safety Lockout: ${notTradableReason}`
                : (macro.breadth?.summary || macro.label || macro.regime);
              console.log(`⚡ [AutoTrader] Auto-Regime Sync [Source: ${source}]: ${!macro.isTradable ? 'Safety Lockout: Deactivating all strategies' : `Aligning active strategies to [${targetStrats.join(', ')}]`} based on ${summaryText}`);
              this.settings.activeStrategies = targetStrats;
              this.settings.activeStrategy = (targetStrats[0] || 'NONE') as any;
              this.settings.lastAutoRegimeApplied = macro.regime;
              (this.settings as any).lastAutoTargetKey = currentTargetKey;
              (this.settings as any).notTradableReason = notTradableReason;
              this.settings.lastAutoRegimeSwitchTime = now;
              this.cycleSettings.activeStrategies = targetStrats;
              this.cycleSettings.activeStrategy = (targetStrats[0] || 'NONE') as any;
              this.pendingRegime = null;
              this.pendingRegimeConsecutiveCycles = 0;
              this.saveSettings({
                activeStrategies: targetStrats,
                activeStrategy: (targetStrats[0] || 'NONE') as any,
                lastAutoRegimeApplied: macro.regime,
                lastAutoTargetKey: currentTargetKey,
                notTradableReason: notTradableReason,
                lastAutoRegimeSwitchTime: now
              }).catch(() => {});
            }
          }
        } catch (e) {}
      }

      // Enforce Layer 3 Tradeability Gate before opening any new trades (even when Auto-Regime Sync is OFF)
      const isL3GateEnforced = this.cycleSettings.layer3TradeabilityGateEnabled !== false && !(this.cycleSettings as any).bypassRegimeTradeabilityGate;
      if (isL3GateEnforced) {
        try {
          const macroGate = await this.getGlobalRegime();
          if (macroGate && !macroGate.isTradable) {
            const blockMsg = macroGate.notTradableReason || 'Layer 3 Tradeability Gate blocked trading: Fee drag exceeds threshold relative to current market volatility.';
            this.logScanResult('GLOBAL', 'NEUTRAL', false, `Layer 3 Tradeability Gate Active: ${blockMsg}`, 0, 0, 0, 0, {
              strategy: 'PRE_SCAN',
              stage: 'PRE_SCAN',
              rejectionReasons: [blockMsg]
            });
            return;
          }
        } catch (e) {}
      }

      // 1. Fetch top volume futures tickers (Top coins limit from settings)
      const scanLimit = this.cycleSettings.coinCount ?? 50;
      const topSymbols = await this.getTopVolumeSymbols(scanLimit);
      this.cachedTopSymbols = topSymbols;

      // J1: Filter out symbols with no live price (WS -> cached 24h ticker -> REST /fapi/v1/ticker/price)
      const noTickerList: string[] = [];
      const validSymbols: string[] = [];
      const symbolPrices = new Map<string, number>();
      for (const sym of topSymbols) {
        const p = await this.getPriceForSymbol(sym);
        if (!p || p <= 0) {
          noTickerList.push(sym);
        } else {
          validSymbols.push(sym);
          symbolPrices.set(sym, p);
        }
      }
      this.noTickerSymbols = noTickerList;

      if (noTickerList.length > 0) {
        const first10 = noTickerList.slice(0, 10).join(', ');
        const noTickerMsg = `Price stream unavailable: ${noTickerList.length} symbols: ${first10}`;
        this.logScanResult('GLOBAL', 'NEUTRAL', false, noTickerMsg, 0, 0, 0, 0, {
          strategy: 'PRE_SCAN',
          stage: 'PRE_SCAN',
          rejectionReasons: [noTickerMsg]
        });
      }

      let entriesOpenedThisCycle = 0;
      const MAX_NEW_ENTRIES_PER_CYCLE = 2;
      const pendingCycleSymbols: { symbol: string; direction: 'LONG' | 'SHORT'; strategy: string }[] = [];

      for (const symbol of validSymbols) {
        if (entriesOpenedThisCycle >= MAX_NEW_ENTRIES_PER_CYCLE) {
          break; // Prevent burst-opening 4–5 correlated trades on a single fakeout candle
        }
        const deletedStrats = this.cycleSettings.deletedStrategies || [];
        const rawActiveList = Array.isArray(this.cycleSettings.activeStrategies)
          ? this.cycleSettings.activeStrategies
          : ((this.cycleSettings as any).enabledStrategies && Array.isArray((this.cycleSettings as any).enabledStrategies))
          ? (this.cycleSettings as any).enabledStrategies
          : (this.cycleSettings.activeStrategy && this.cycleSettings.activeStrategy !== 'NONE' ? [this.cycleSettings.activeStrategy] : []);
        const activeList = rawActiveList.map((s: string) => {
          if (s === 'SMC_LIQUIDITY_SWEEP' || s === 'SMC_LIQUIDITY') return 'LIQUIDITY_SWEEP_REVERSAL';
          if (s === 'EARLY_COIL_BREAKOUT') return 'COIL_BREAKOUT';
          return s;
        }).filter((s: string) => !deletedStrats.includes(s));

        if (activeList.length === 0) {
          continue;
        }
        activeStrategiesForTelemetry = activeList;
        
        const baseTf = this.cycleSettings.timeframe || '15m';
        const currentPrice = symbolPrices.get(symbol) || (await this.getPriceForSymbol(symbol)) || 0;

        // Check active positions or in-flight order submissions
        if (activePositions.some(p => p.symbol === symbol) || this.pendingSymbols.has(symbol)) {
          this.logScanResult(symbol, 'NEUTRAL', false, 'DUPLICATE_POSITION: Position already active or pending order in flight', currentPrice || 0, 0, 0, 0, {
            strategy: 'PRE_SCAN',
            stage: 'PRE_SCAN',
            rejectionReasons: ['DUPLICATE_POSITION: Position already active or pending order in flight']
          });
          continue;
        }

        // Trade cooldown check
        const cdUntil = this.tradeCooldowns.get(symbol);
        if (cdUntil && Date.now() < cdUntil) {
          const remSec = Math.ceil((cdUntil - Date.now()) / 1000);
          this.logScanResult(symbol, 'NEUTRAL', false, `COOLDOWN: Symbol in trade cooldown (${remSec}s remaining)`, currentPrice || 0, 0, 0, 0, {
            strategy: 'PRE_SCAN',
            stage: 'PRE_SCAN',
            rejectionReasons: [`COOLDOWN: Symbol in trade cooldown (${remSec}s remaining)`]
          });
          continue;
        }

        // Verify symbol is actively tradable for opening positions on exchange
        if (!executionAdapter.isSymbolTradable(symbol)) {
          this.logScanResult(symbol, 'NEUTRAL', false, 'Symbol is not actively tradable for opening positions on exchange', currentPrice || 0, 0, 0, 0, {
            strategy: 'PRE_SCAN',
            stage: 'PRE_SCAN',
            rejectionReasons: ['Symbol is not tradable on exchange']
          });
          continue;
        }

        // Capital Preservation & Trade Management Gate (quarantine, post-SL cooldown, circuit breaker)
        const mgmtGate = this.checkTradeManagementGate(symbol);
        if (!mgmtGate.allowed) {
          this.logScanResult(symbol, 'NEUTRAL', false, mgmtGate.reason || 'Blocked by Trade Management / Circuit Breaker', currentPrice || 0, 0, 0, 0, {
            strategy: 'PRE_SCAN',
            stage: 'PRE_SCAN',
            rejectionReasons: [mgmtGate.reason || 'Blocked by Trade Management']
          });
          continue;
        }

        if (!currentPrice || currentPrice <= 0) {
          continue;
        }

        // 24h Volume Gate (Default $25M USDT Futures floor; scaled to 0.10x Spot-equivalent when falling back to Binance Spot mirror)
        const rawMin24hVol = this.cycleSettings.min24hVolume ?? 25_000_000;
        const min24hVol = this.tickerVolumeIsSpotFallback ? Math.round(rawMin24hVol * 0.10) : rawMin24hVol;
        const liq = this.tickerLiquidityMap.get(symbol);
        const quoteVol = liq?.quoteVolume || 0;
        if (!this.cycleSettings.disabledGates?.min24hVolume && min24hVol > 0 && quoteVol > 0 && quoteVol < min24hVol) {
          const symRegime = this.symbolRegimeClassification.get(symbol)?.label || this.symbolRegimeStates.get(symbol)?.confirmedRegime || this.cachedGlobalRegime?.regime || 'RANGING';
          this.logScanResult(symbol, 'NEUTRAL', false, `24h volume ($${(quoteVol / 1e6).toFixed(1)}M) below minimum ($${(min24hVol / 1e6).toFixed(1)}M)`, currentPrice, 0, 0, 0, {
            strategy: 'PRE_SCAN_VOLUME_GATE',
            stage: 'PRE_SCAN',
            marketRegime: symRegime,
            gateResults: { volumeValid: 'FAIL' },
            rejectionReasons: [`24h volume ($${(quoteVol / 1e6).toFixed(1)}M) below minimum ($${(min24hVol / 1e6).toFixed(1)}M)`]
          });
          continue;
        }

        // Spread Check Gate
        const spreadPct = liq && liq.spreadBps ? (liq.spreadBps / 100) : 0;
        const maxSpread = this.cycleSettings.maxSpread ?? 0.2;
        if (!this.cycleSettings.disabledGates?.maxSpread && spreadPct > maxSpread) {
          const symRegime = this.symbolRegimeClassification.get(symbol)?.label || this.symbolRegimeStates.get(symbol)?.confirmedRegime || this.cachedGlobalRegime?.regime || 'RANGING';
          this.logScanResult(symbol, 'NEUTRAL', false, `Spread too wide (${spreadPct.toFixed(3)}% > ${maxSpread.toFixed(3)}%)`, currentPrice, 0, 0, 0, {
            strategy: 'PRE_SCAN_SPREAD_GATE',
            stage: 'PRE_SCAN',
            marketRegime: symRegime,
            gateResults: { spreadValid: 'FAIL' },
            rejectionReasons: [`Spread too wide (${spreadPct.toFixed(3)}% > ${maxSpread.toFixed(3)}%)`]
          });
          continue;
        }

        // Funding Rate Check Gate
        if (!this.cycleSettings.disabledGates?.maxFundingRate && this.cycleSettings.maxFundingRate !== undefined && liq?.fundingRate !== undefined) {
          const fundingPct = Math.abs(liq.fundingRate * 100);
          if (fundingPct > this.cycleSettings.maxFundingRate) {
            const symRegime = this.symbolRegimeClassification.get(symbol)?.label || this.symbolRegimeStates.get(symbol)?.confirmedRegime || this.cachedGlobalRegime?.regime || 'RANGING';
            this.logScanResult(symbol, 'NEUTRAL', false, `Funding rate too high (${fundingPct.toFixed(3)}% > ${this.cycleSettings.maxFundingRate}%)`, currentPrice, 0, 0, 0, {
              strategy: 'PRE_SCAN_FUNDING_GATE',
              stage: 'PRE_SCAN',
              marketRegime: symRegime,
              rejectionReasons: [`Funding rate too high (${fundingPct.toFixed(3)}% > ${this.cycleSettings.maxFundingRate}%)`]
            });
            continue;
          }
        }

        // 2. Fetch base klines on user-selected execution timeframe (e.g. 15m)
        const klines = await this.getKlines(symbol, baseTf);
        if (!klines || klines.length < 51) {
          this.logScanResult(symbol, 'NEUTRAL', false, `Insufficient closed candle history (${klines?.length || 0} < 51 bars)`, currentPrice, 0, 0, 0, {
            strategy: 'PRE_SCAN',
            stage: 'PRE_SCAN',
            rejectionReasons: [`Insufficient closed candle history (${klines?.length || 0} < 51 bars)`]
          });
          continue;
        }

        // Phase 2 Item 13: Strategies receive closed candles only (drop the forming candle)
        const closedKlines = dropFormingCandle(klines, baseTf);

        // 3. Technical evaluation (includes per-symbol regime check)
        symbolsEvaluatedCount++;
        const signal = await this.evaluateSignal(symbol, closedKlines, currentPrice);
        
        // Prevent re-trading the same closed signal candle
        const signalCandleTime = (signal as any)?.signalTime || 0;
        const lastTraded = this.lastTradedSignal.get(symbol) || 0;
        if (signalCandleTime > 0 && signalCandleTime === lastTraded) {
          continue;
        }
        
        // Forward logging for Binance vs Delta Comparison (Disabled to prevent memory leak/OOM from un-awaited fetches)
        // this.logBinanceVsDelta(symbol, klines, currentPrice);

        const stratKey = (signal as any)?.strategy || '';
        const stratScoreThreshold = (this.cycleSettings.strategyScoreThresholds?.[stratKey]) ?? this.cycleSettings.autoTradeThreshold ?? 75;

        if (signal) {
           const passes = signal.score >= stratScoreThreshold;
           if (!passes) {
             this.logScanResult(symbol, signal.direction, false, signal.reason || `Score below strategy threshold (${signal.score} < ${stratScoreThreshold})`, currentPrice, signal.sl, signal.tp1, signal.score, {
               strategy: stratKey,
               stage: 'STRATEGY',
               marketRegime: (signal as any).marketRegime,
               strategyRegimeStatus: (signal as any).strategyRegimeStatus,
               strategyRegimeFavorable: (signal as any).strategyRegimeFavorable,
               structuralRR: (signal as any).structuralRR
             });
           }
        }
        
        if (signal && signal.score >= stratScoreThreshold) {

          const currentPositions = positionMonitor.getActivePositions();
          const currentTotal = currentPositions.length + this.pendingSymbols.size;
          if (currentTotal >= maxTrades) {
            executionAnalyticsService.recordGateBlock(stratKey, symbol, signal.direction, `MAX_CONCURRENT: Max open trades reached (${currentTotal}/${maxTrades})`, signal.score);
            this.logScanResult(symbol, signal.direction, false, `MAX_CONCURRENT: Max open trades reached (${currentTotal}/${maxTrades})`, currentPrice, signal.sl, signal.tp1, signal.score, {
              strategy: stratKey,
              stage: 'AUTOTRADER',
              marketRegime: (signal as any).marketRegime,
              rejectionReasons: [`MAX_CONCURRENT: Max open trades limit reached (${currentTotal}/${maxTrades})`]
            });
            continue;
          }

          // Per-strategy concurrency diversification: when 2+ strategies are active and maxTrades >= 3,
          // prevent any single strategy from monopolizing all concurrent portfolio slots.
          if (activeList.length >= 2 && maxTrades >= 3 && stratKey) {
            const maxPerStrategy = Math.max(2, maxTrades - 1);
            const openForStrategy =
              currentPositions.filter(p => p.strategy === stratKey).length +
              pendingCycleSymbols.filter(p => p.strategy === stratKey).length;
            if (openForStrategy >= maxPerStrategy) {
              executionAnalyticsService.recordGateBlock(stratKey, symbol, signal.direction, `STRATEGY_DIVERSITY_CAP: ${stratKey} at ${openForStrategy}/${maxPerStrategy} slots`, signal.score);
              this.logScanResult(symbol, signal.direction, false, `STRATEGY_DIVERSITY_CAP: ${stratKey} already holds ${openForStrategy}/${maxPerStrategy} slots — reserving remaining capacity for other active strategies`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: stratKey,
                stage: 'AUTOTRADER',
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`STRATEGY_DIVERSITY_CAP: ${stratKey} at ${openForStrategy}/${maxPerStrategy} slots`]
              });
              continue;
            }
          }

          // Min RR Check Gate (Respects user setting minRRRatio / tpMinRiskRewardRatio, not signal's own expected RR)
          if (!this.cycleSettings.disabledGates?.minRR && signal.sl && (signal.tp3 || signal.tp1)) {
            const riskDist = Math.abs(currentPrice - signal.sl);
            const targetPrice = signal.tp3 || signal.tp1;
            const rewardDist = Math.abs(targetPrice - currentPrice);
            const rr = riskDist > 0 ? (rewardDist / riskDist) : 0;
            const userMinRR = Number(this.cycleSettings.minRRRatio) || Number(this.cycleSettings.tpMinRiskRewardRatio) || 2.0;
            if (rr < (userMinRR - 1e-9)) {
              executionAnalyticsService.recordGateBlock(stratKey, symbol, signal.direction, `R:R ratio (${rr.toFixed(2)}) below minimum (${userMinRR})`, signal.score);
              this.logScanResult(symbol, signal.direction, false, `R:R ratio (${rr.toFixed(2)}) below minimum (${userMinRR})`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: stratKey,
                stage: 'GATE',
                marketRegime: (signal as any).marketRegime,
                structuralRR: rr,
                rejectionReasons: [`R:R ratio ${rr.toFixed(2)} < required min ${userMinRR}`]
              });
              continue;
            }
          }

          // Same-Direction Correlation Filter Gate (default ON unless explicitly disabled)
          const livePositionsForCorr = [
            ...positionMonitor.getActivePositions().map(p => ({ symbol: p.symbol, direction: p.direction })),
            ...pendingCycleSymbols
          ];
          const corrEnabled = !this.cycleSettings.disabledGates?.correlation && this.cycleSettings.correlationFilterEnabled !== false;
          if (corrEnabled && livePositionsForCorr.length > 0) {
            const sameDirPositions = livePositionsForCorr.filter(p => p.symbol !== symbol && (!p.direction || p.direction === signal.direction));

            // Hard directional stacking cap: never stack >2 positions in the same direction (prevents 3x correlated wipeouts on one macro reversal)
            if (sameDirPositions.length >= 2) {
              executionAnalyticsService.recordGateBlock(stratKey, symbol, signal.direction, `Directional stacking cap: already ${sameDirPositions.length} ${signal.direction} positions open`, signal.score);
              this.logScanResult(symbol, signal.direction, false, `Directional stacking cap: max 2 same-direction (${signal.direction}) positions allowed (${sameDirPositions.map(p => p.symbol).join(', ')})`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: stratKey,
                stage: 'GATE',
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Directional stacking cap: max 2 ${signal.direction} positions`]
              });
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              continue;
            }

            // Major-beta cluster cap on small accounts (< ₹5,000): never stack BTC+SOL+LTC same-direction shorts/longs simultaneously
            const MAJOR_BETA_CLUSTER = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'LTCUSDT', 'BCHUSDT', 'BNBUSDT', 'XRPUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'DOTUSDT']);
            const effEq = this.getEffectiveAccountEquity();
            if (MAJOR_BETA_CLUSTER.has(symbol) && effEq > 0 && effEq < 5000) {
              const existingMajorSameDir = sameDirPositions.find(p => MAJOR_BETA_CLUSTER.has(p.symbol));
              if (existingMajorSameDir) {
                executionAnalyticsService.recordGateBlock(stratKey, symbol, signal.direction, `Major-beta cluster cap: ${existingMajorSameDir.symbol} ${signal.direction} already open`, signal.score);
                this.logScanResult(symbol, signal.direction, false, `Major-beta cluster cap: avoiding correlated ${signal.direction} stack (${symbol} alongside ${existingMajorSameDir.symbol})`, currentPrice, signal.sl, signal.tp1, signal.score, {
                  strategy: stratKey,
                  stage: 'GATE',
                  marketRegime: (signal as any).marketRegime,
                  rejectionReasons: [`Major-beta cluster cap with ${existingMajorSameDir.symbol}`]
                });
                this.tradeCooldowns.set(symbol, Date.now() + 60000);
                continue;
              }
            }

            // Compute structural return correlation over 1H bars (48h) with a stricter 0.65 cap (15m bars understate macro beta during coils)
            const maxCorr = Math.min(0.65, this.cycleSettings.maxCorrelation ?? 0.65);
            const candidate1h = await this.getKlines(symbol, '1h');
            const use1hCorr = candidate1h && candidate1h.length >= 30;
            const candidateCloses = (use1hCorr ? candidate1h : klines).map(k => k.close);
            let correlatedWith = '';
            let highestCorr = 0;
            for (const pos of sameDirPositions) {
              const posKlines = await this.getKlines(pos.symbol, use1hCorr ? '1h' : baseTf);
              if (posKlines && posKlines.length >= 30) {
                const lookback = use1hCorr ? 48 : 30;
                const c1 = candidateCloses.slice(-lookback);
                const c2 = posKlines.slice(-lookback).map(k => k.close);
                const r1: number[] = [];
                const r2: number[] = [];
                for (let i = 1; i < Math.min(c1.length, c2.length); i++) {
                  r1.push((c1[i] - c1[i - 1]) / c1[i - 1]);
                  r2.push((c2[i] - c2[i - 1]) / c2[i - 1]);
                }
                if (r1.length >= 20) {
                  const m1 = r1.reduce((a, b) => a + b, 0) / r1.length;
                  const m2 = r2.reduce((a, b) => a + b, 0) / r2.length;
                  let num = 0, den1 = 0, den2 = 0;
                  for (let i = 0; i < r1.length; i++) {
                    const d1 = r1[i] - m1;
                    const d2 = r2[i] - m2;
                    num += d1 * d2;
                    den1 += d1 * d1;
                    den2 += d2 * d2;
                  }
                  const corr = (den1 > 0 && den2 > 0) ? (num / Math.sqrt(den1 * den2)) : 0;
                  if (corr > maxCorr) {
                    correlatedWith = pos.symbol;
                    highestCorr = corr;
                    break;
                  }
                }
              }
            }
            if (correlatedWith) {
              executionAnalyticsService.recordGateBlock(stratKey, symbol, signal.direction, `Correlation veto: ${highestCorr.toFixed(2)} with ${correlatedWith}`, signal.score);
              this.logScanResult(symbol, signal.direction, false, `Correlation veto: ${highestCorr.toFixed(2)} with same-direction ${correlatedWith} exceeds cap (${maxCorr})`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: stratKey,
                stage: 'GATE',
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Correlation veto with ${correlatedWith}`]
              });
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              continue;
            }
          }

          const macro = await this.getGlobalRegime();
          const signalStrat = (signal as any).strategy || '';
          const btcFilterList = this.cycleSettings.btcFilterStrategies || ['TREND_PULLBACK', 'ORDER_BLOCK', 'COIL_BREAKOUT', 'VCB', 'MULTICOIN_SCALPER_PRO'];
          const appliesBtcFilter = btcFilterList.includes(signalStrat) || signalStrat === 'VCB' || signalStrat === 'COIL_BREAKOUT';
          // Only true mean-reversion strategies may bypass Gate 4A / Gate 5 in range regimes.
          // Breakout strategies (COIL_BREAKOUT, VCB) MUST obey macro direction & 4H HTF alignment so they never short bottoms of bullish pullbacks.
          const isBidirectionalStrat =
            signalStrat === 'RANGE_REGIME_V1' ||
            signalStrat === 'RANGE_REGIME' ||
            signalStrat === 'LIQUIDITY_SWEEP_REVERSAL';
          const isRangeOrCompressionMacro = macro.regime === 'RANGING' || macro.regime === 'COMPRESSION';

          // Trade Quality Gate: Block Low-quality setups (historically 71% of volume with weak PF/WR)
          const sigQuality = (signal as any).tradeQuality;
          if (this.cycleSettings.blockLowQualityTrades !== false && sigQuality === 'Low') {
            executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, `Quality Gate Failed: Low quality setup`, signal.score);
            this.logScanResult(
              symbol,
              signal.direction,
              false,
              `Quality Gate Failed: Setup rated Low quality (requires Medium or High confluence)`,
              currentPrice,
              signal.sl,
              signal.tp1,
              signal.score,
              {
                strategy: signalStrat || 'ACTIVE_PORTFOLIO',
                stage: 'GATE',
                marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                tradeQuality: sigQuality,
                rejectionReasons: ['Trade Quality Gate: Low quality setup skipped to preserve win rate and profit factor']
              }
            );
            continue;
          }

          // Tokenized Equity / Sector Perp Tightening (DO NOT BLOCK — require high conviction, volume expansion & 1H trend alignment)
          const isEquityPerp = isTokenizedEquityPerp(symbol);
          if (isEquityPerp) {
            const equityMinScore = Math.max(88, Number(this.cycleSettings.autoTradeThreshold || 75) + 8);
            const sigScore = Number(signal.score || 0);
            let equityRejectReason: string | null = null;

            if (sigScore < equityMinScore) {
              equityRejectReason = `Tokenized Equity Guard: ${symbol} score ${sigScore} < required ${equityMinScore}`;
            } else {
              // Require active volume expansion (>= 1.25x 20-bar median volume) to avoid thin off-hours stock-perp fakeouts
              const closedEqBars = dropFormingCandle(klines, this.settings.timeframe || '15m');
              if (closedEqBars.length >= 22) {
                const vols = closedEqBars.slice(-22, -2).map(b => Number(b.volume || 0)).sort((a, b) => a - b);
                const medVol = vols[Math.floor(vols.length / 2)] || 0;
                const recentPeakVol = Math.max(
                  Number(closedEqBars[closedEqBars.length - 1]?.volume || 0),
                  Number(closedEqBars[closedEqBars.length - 2]?.volume || 0)
                );
                if (medVol > 0 && recentPeakVol < medVol * 1.25) {
                  equityRejectReason = `Tokenized Equity Guard: ${symbol} off-hours thin volume (${(recentPeakVol / medVol).toFixed(2)}x < 1.25x median)`;
                }
              }

              // Require 1H EMA20 directional alignment so stock perps only trade WITH the 1H trend
              if (!equityRejectReason) {
                const htfEq = await this.getKlines(symbol, '1H');
                const htfClosed = dropFormingCandle(htfEq || [], '1h');
                if (htfClosed.length >= 22) {
                  const htfCloses = htfClosed.map(c => c.close);
                  const ema20 = calculateEMA(htfCloses, 20);
                  const lastClose = htfCloses[htfCloses.length - 1];
                  const lastEma20 = ema20[ema20.length - 1];
                  const prevEma20 = ema20[Math.max(0, ema20.length - 4)];
                  const opposing1H =
                    (signal.direction === 'LONG' && (lastClose < lastEma20 || lastEma20 < prevEma20)) ||
                    (signal.direction === 'SHORT' && (lastClose > lastEma20 || lastEma20 > prevEma20));
                  if (opposing1H) {
                    equityRejectReason = `Tokenized Equity Guard: ${symbol} ${signal.direction} conflicts with 1H EMA20 trend`;
                  }
                }
              }
            }

            if (equityRejectReason) {
              executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, equityRejectReason, signal.score);
              this.logScanResult(
                symbol,
                signal.direction,
                false,
                equityRejectReason,
                currentPrice,
                signal.sl,
                signal.tp1,
                signal.score,
                {
                  strategy: signalStrat || 'ACTIVE_PORTFOLIO',
                  stage: 'GATE',
                  marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                  rejectionReasons: [equityRejectReason]
                }
              );
              continue;
            }
          }

          // Per-Direction Turnaround Guard: pause a direction temporarily after 3 losses in 2.5h while allowing the opposite direction
          const dirPause = this.isDirectionPaused(signal.direction);
          if (dirPause.paused) {
            executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, `Turnaround Guard: ${signal.direction} paused (${dirPause.remainingMin}m left)`, signal.score);
            this.logScanResult(
              symbol,
              signal.direction,
              false,
              `Turnaround Guard: ${signal.direction} entries paused for ${dirPause.remainingMin}m after 3 rapid ${signal.direction} losses (opposite direction remains active)`,
              currentPrice,
              signal.sl,
              signal.tp1,
              signal.score,
              {
                strategy: signalStrat || 'ACTIVE_PORTFOLIO',
                stage: 'GATE',
                marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                rejectionReasons: [`Turnaround Guard: ${signal.direction} paused (${dirPause.remainingMin}m remaining)`]
              }
            );
            continue;
          }

          // Regime Recommended Direction Gate (Strict Rule: Only take trades in the recommended direction by regime)
          if (!this.cycleSettings.disabledGates?.regimeDirection && this.cycleSettings.regimeDirectionEnforced !== false) {
            if (appliesBtcFilter && macro.recommendedDirection && (macro.recommendedDirection === 'LONG' || macro.recommendedDirection === 'SHORT') && (!isBidirectionalStrat || !isRangeOrCompressionMacro)) {
              if (signal.direction !== macro.recommendedDirection) {
                executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, `Gate 4 Failed: Direction conflicts with ${macro.recommendedDirection}`, signal.score);
                this.logScanResult(
                  symbol,
                  signal.direction,
                  false,
                  `Gate 4 Failed: Signal direction (${signal.direction}) conflicts with Regime Recommended Direction (${macro.recommendedDirection})`,
                  currentPrice,
                  signal.sl,
                  signal.tp1,
                  signal.score,
                  {
                    strategy: signalStrat || 'ACTIVE_PORTFOLIO',
                    stage: 'GATE',
                    marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                    gateResults: { directionAllowed: 'FAIL' },
                    rejectionReasons: [`Direction veto: ${signal.direction} opposes Regime Recommended Direction ${macro.recommendedDirection} (${macro.details || ''})`]
                  }
                );
                continue;
              }
            }

            // BTC Macro Bias Drift Guard: block counter-trend trades whenever macro bias is strongly
            // bearish (<= -30) or strongly bullish (>= +30) across ALL strategies (even bidirectional ones),
            // UNLESS signal.direction is explicitly endorsed by live breadth consensus (recommendedDirection)
            // or a live turnaround has explicitly unlocked two-sided trading (prevents Gate 4A vs Gate 4B deadlock).
            const hasExplicitRegimeDir = macro.recommendedDirection === 'LONG' || macro.recommendedDirection === 'SHORT';
            const explicitlyEndorsedByRegime = macro.recommendedDirection === signal.direction;
            const breadthUp = macro.breadth?.trendingUpPct ?? 0;
            const breadthDown = macro.breadth?.trendingDownPct ?? 0;
            const liveTurnaroundUnlocked =
              macro.recommendedDirection === 'BOTH' && (
                (macro.details || '').includes('Early Turnaround Alert') ||
                (signal.direction === 'LONG' && breadthUp >= 18 && (breadthUp - breadthDown) >= 10) ||
                (signal.direction === 'SHORT' && breadthDown >= 18 && (breadthDown - breadthUp) >= 10)
              );
            const bypassLaggingBiasGuard = explicitlyEndorsedByRegime || liveTurnaroundUnlocked;
            const strongBiasBlocksCounterTrend =
              !bypassLaggingBiasGuard &&
              typeof macro.directionBiasScore === 'number' &&
              ((macro.directionBiasScore <= -30 && signal.direction === 'LONG') ||
               (macro.directionBiasScore >= 30 && signal.direction === 'SHORT')) &&
              (signal.score || 0) < 96;
            const moderateBiasBlocksCounterTrend =
              !bypassLaggingBiasGuard &&
              !hasExplicitRegimeDir &&
              typeof macro.directionBiasScore === 'number' &&
              ((macro.directionBiasScore <= -25 && signal.direction === 'LONG') ||
               (macro.directionBiasScore >= 25 && signal.direction === 'SHORT'));

            if (this.cycleSettings.useGlobalBtcFilter !== false && (strongBiasBlocksCounterTrend || moderateBiasBlocksCounterTrend)) {
              executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, `Gate 4B Failed: Counter-trend ${signal.direction} blocked`, signal.score);
              this.logScanResult(
                symbol,
                signal.direction,
                false,
                `Gate 4B Failed: Counter-trend ${signal.direction} blocked against BTC macro bias (${(macro.directionBiasScore ?? 0).toFixed(0)} / ${macro.directionBiasLabel || 'BIASED'})`,
                currentPrice,
                signal.sl,
                signal.tp1,
                signal.score,
                {
                  strategy: signalStrat || 'ACTIVE_PORTFOLIO',
                  stage: 'GATE',
                  marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                  gateResults: { directionAllowed: 'FAIL' },
                  rejectionReasons: [`BTC Macro Drift Guard: ${signal.direction} conflicts with BTC bias score ${(macro.directionBiasScore ?? 0).toFixed(0)}`]
                }
              );
              continue;
            }
          }

          // Per-Symbol Higher-Timeframe (4H HTF) Directional Agreement (Decoupled from regimeDirectionEnforced)
          const htfMode = this.settings.htfAgreementMode ?? 'STRICT';
          if (htfMode !== 'OFF' && !this.settings.disabledGates?.htfAgreement && (!isBidirectionalStrat || !isRangeOrCompressionMacro)) {
            const htfCheck = await this.checkHtfAgreement(symbol, signal.direction);
            if (!htfCheck.passed) {
              executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, `Gate 5 Failed: ${htfCheck.reason}`, signal.score);
              this.logScanResult(
                symbol,
                signal.direction,
                false,
                `Gate 5 Failed: ${htfCheck.reason}`,
                currentPrice,
                signal.sl,
                signal.tp1,
                signal.score,
                {
                  strategy: (signal as any).strategy || 'ACTIVE_PORTFOLIO',
                  stage: 'GATE',
                  marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                  gateResults: { higherTimeframeAligned: 'FAIL' },
                  rejectionReasons: [htfCheck.reason || 'HTF trend alignment failed']
                }
              );
              continue;
            }
          }

          // Live BTC 15m/1H Counter-Spike Veto: pause altcoin SHORTs during active BTC surges (and LONGs during BTC flushes)
          if (this.cycleSettings.useGlobalBtcFilter !== false) {
            const [btc15mRaw, btc1hRaw] = await Promise.all([
              this.getKlines('BTCUSDT', '15m'),
              this.getKlines('BTCUSDT', '1H')
            ]);
            const btc15mClosed = dropFormingCandle(btc15mRaw || [], '15m');
            const btc1hClosed = dropFormingCandle(btc1hRaw || [], '1h');
            const btcLive = priceStream.getPrice('BTCUSDT');
            const btcSpikeCheck = evaluateBtcCounterSpikeVeto({
              symbol,
              direction: signal.direction,
              btcCandles15m: btc15mClosed,
              btcCandles1h: btc1hClosed,
              btcLivePrice: btcLive
            });
            if (!btcSpikeCheck.allowed) {
              executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, `${btcSpikeCheck.code}: ${btcSpikeCheck.reason}`, signal.score);
              this.logScanResult(
                symbol,
                signal.direction,
                false,
                btcSpikeCheck.reason || 'BTC Counter-Spike Veto triggered',
                currentPrice,
                signal.sl,
                signal.tp1,
                signal.score,
                {
                  strategy: signalStrat || 'ACTIVE_PORTFOLIO',
                  stage: 'GATE',
                  marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                  rejectionReasons: [btcSpikeCheck.reason || 'BTC Counter-Spike Veto triggered']
                }
              );
              continue;
            }
          }

          // Anti-Bottom-Short / Anti-Top-Long 24H Range Proximity Guard (for continuation/scalp/breakout strategies)
          if (signal.sl && currentPrice > 0) {
            const sym1hRaw = await this.getKlines(symbol, '1H');
            const sym1hClosed = dropFormingCandle(sym1hRaw || [], '1h');
            const closedBarsForVol = dropFormingCandle(klines, this.settings.timeframe || '15m');
            let relVol15m = 1.0;
            if (closedBarsForVol.length >= 22) {
              const vols = closedBarsForVol.slice(-21, -1).map(b => Number(b.volume || 0)).sort((a, b) => a - b);
              const medVol = vols[Math.floor(vols.length / 2)] || 0;
              const lastVol = Number(closedBarsForVol[closedBarsForVol.length - 1]?.volume || 0);
              if (medVol > 0) relVol15m = lastVol / medVol;
            }
            const rangeProxCheck = evaluateRangeProximityGuard({
              direction: signal.direction,
              strategy: signalStrat || stratKey,
              entryPrice: currentPrice,
              stopLoss: signal.sl,
              candles1h: sym1hClosed,
              relVol15m
            });
            if (!rangeProxCheck.allowed) {
              executionAnalyticsService.recordGateBlock(signalStrat || stratKey, symbol, signal.direction, `${rangeProxCheck.code}: ${rangeProxCheck.reason}`, signal.score);
              this.logScanResult(
                symbol,
                signal.direction,
                false,
                rangeProxCheck.reason || '24H Range Proximity Guard rejected entry',
                currentPrice,
                signal.sl,
                signal.tp1,
                signal.score,
                {
                  strategy: signalStrat || 'ACTIVE_PORTFOLIO',
                  stage: 'GATE',
                  marketRegime: (signal as any).marketRegime || macro?.label || 'RANGING',
                  rejectionReasons: [rangeProxCheck.reason || '24H Range Proximity Guard rejected entry']
                }
              );
              continue;
            }
          }

          // If live exchange execution is active, verify exchange credentials are valid before attempting execution
          const isCoinDcxProvider = this.settings.exchangeProvider === 'COINDCX' || executionAdapter.getExchangeProvider() === 'COINDCX';
          const isCoinSwitchProvider = this.settings.exchangeProvider === 'COINSWITCH' || executionAdapter.getExchangeProvider() === 'COINSWITCH';
          const validExchangeCreds = isCoinDcxProvider
            ? executionAdapter.isValidCoinDcxCredentials
            : isCoinSwitchProvider
            ? executionAdapter.isValidCoinSwitchCredentials
            : executionAdapter.isValidCredentials;
          const exchangeCredError = isCoinDcxProvider
            ? executionAdapter.coindcxCredentialError
            : isCoinSwitchProvider
            ? executionAdapter.coinswitchCredentialError
            : executionAdapter.lastCredentialError;
          const activeProviderName = isCoinDcxProvider ? 'CoinDCX' : isCoinSwitchProvider ? 'CoinSwitch' : 'Binance';

          if (executionAdapter.getIsLive() && !validExchangeCreds) {
            console.warn(`🛡️ [AutoTrader] Execution paused for ${symbol}: ${activeProviderName} API credentials invalid (${exchangeCredError || 'Unauthorized'}). Update API keys in Settings or switch to Paper mode.`);
            this.logScanResult(symbol, signal.direction, false, `Exchange Credentials Invalid: ${exchangeCredError || 'Rejected API key'}`, currentPrice, signal.sl, signal.tp1, signal.score, {
              strategy: (signal as any).strategy || 'ACTIVE_PORTFOLIO',
              marketRegime: (signal as any).marketRegime || 'LIVE_POSITION',
              rejectionReasons: [`Exchange Credentials Invalid: ${exchangeCredError || 'Rejected API key'}`]
            });
            continue;
          }

          // Pre-flight Live Futures Margin Guard: skip order submission when Futures wallet has ₹0 margin (e.g. funds sitting in Spot)
          if (executionAdapter.getIsLive()) {
            const availFutures = executionAdapter.getAvailableFuturesMarginInr();
            const inInsufficientCooldown = executionAdapter.lastInsufficientBalanceAt > 0 && (Date.now() - executionAdapter.lastInsufficientBalanceAt) < 60000;
            if ((availFutures !== null && availFutures <= 0) || inInsufficientCooldown) {
              // Refresh live balance at most once every 60s so trading resumes automatically once Futures wallet is funded
              if (Date.now() - executionAdapter.getLastBalanceFetchedAt() > 60000) {
                executionAdapter.fetchBalance().catch(() => {});
              }
              const marginReason = executionAdapter.lastInsufficientBalanceReason || executionAdapter.getInsufficientBalanceMessage();
              this.logScanResult(symbol, signal.direction, false, marginReason, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: (signal as any).strategy || 'ACTIVE_PORTFOLIO',
                marketRegime: (signal as any).marketRegime || 'LIVE_POSITION',
                rejectionReasons: [marginReason]
              });
              continue;
            }
          }

          this.pendingSymbols.add(symbol);
          console.log(`🤖 [24/7 AutoTrader] Triggering Autonomous Trade on ${symbol} (${signal.direction}) @ $${currentPrice} [Score: ${signal.score}]`);

          // Calculate trade parameters based on effective live or paper balance
          const dummyBalance = this.getEffectiveAccountEquity();
          // Size multiplier scaling (e.g. Range Regime / Order Block grade/tier sizing)
          const sizeMultiplier = typeof (signal as any).sizeMultiplier === 'number' && (signal as any).sizeMultiplier > 0
            ? (signal as any).sizeMultiplier
            : 1;

          // Target allocation percentage: respects accountRiskPct if user configured higher risk
          const baseAllocPct = Number(this.settings.positionSizePct || 10) * sizeMultiplier;
          const targetAllocPct = Math.max(
            baseAllocPct,
            Number(this.settings.accountRiskPct || 1.5)
          );
          let allocatedBalance = dummyBalance * (Math.min(100, targetAllocPct) / 100);
          let leverage = this.settings.leverage || 1;
          
          // Exchange minNotional check (respects contract-specific minimum, e.g. $50 for BTC, $20 for ETH, $5 for alts)
          const isCoinDcxInr =
            isCoinSwitchProvider ||
            (isCoinDcxProvider && (this.settings.coindcxMarginCurrency === 'INR' || !this.settings.coindcxMarginCurrency));
          const liveRate = executionAdapter.getUsdtToInrRate();
          const minNotionalUsd = executionAdapter.getSymbolMinNotional(symbol);
          const maxMarginAllowed = Number(this.settings.maxTradeMarginInr || 200);

          if (isCoinDcxInr) {
            // Strict cap on allocated balance to never exceed maxTradeMarginInr (₹200)
            allocatedBalance = Math.min(allocatedBalance, maxMarginAllowed);
            const minNotionalInr = minNotionalUsd * liveRate;
            if ((allocatedBalance * leverage) < minNotionalInr) {
              const configuredMaxAutoLev = Math.max(1, Number(this.settings.maxAutoLeverage ?? 20));
              const maxLev = Math.min(executionAdapter.getMaxAllowedLeverage(symbol), configuredMaxAutoLev);
              const neededLev = Math.ceil(minNotionalInr / allocatedBalance);
              if (neededLev <= maxLev) {
                leverage = neededLev;
              } else {
                leverage = maxLev;
              }
            }
          } else {
            // Identical minNotional parity across Paper and Live modes
            if (minNotionalUsd > 0 && (allocatedBalance * leverage) < minNotionalUsd) {
              allocatedBalance = Math.min(dummyBalance, minNotionalUsd / leverage);
            }
          }
          let quantity = (allocatedBalance * leverage) / currentPrice;

          const finalStrat = (signal as any).strategy || (this.settings.activeStrategy === 'AUTO_REGIME' ? (activeList[0] || 'TREND_PULLBACK') : this.settings.activeStrategy);
          const marketRegime = (signal as any).marketRegime || null;
          const isAutoRegime = this.settings.activeStrategy === 'AUTO_REGIME' || !!(signal as any).isAutoRegime;

          // Per-Strategy Probation & Sizing Multiplier (TREND_PULLBACK & RANGE_REGIME_V1 = 1.0x full size; COIL_BREAKOUT = 0.5x until live auto wins, or paused at 0x)
          const strategySizing = this.getStrategySizeScale(finalStrat);
          if (strategySizing.paused || strategySizing.scale <= 0) {
            executionAnalyticsService.recordGateBlock(finalStrat, symbol, signal.direction, `STRATEGY_PAUSED: ${strategySizing.reason}`, signal.score);
            this.logScanResult(symbol, signal.direction, false, strategySizing.reason, currentPrice, signal.sl, signal.tp1, signal.score, {
              strategy: finalStrat,
              marketRegime: (signal as any).marketRegime,
              stage: 'GATE',
              rejectionReasons: [strategySizing.reason]
            });
            this.pendingSymbols.delete(symbol);
            continue;
          }

          // Adaptive Sideways/Chop Risk Scaling (keeps TREND_PULLBACK & RANGE_REGIME_V1 at 1.0x unless loss-streak defense triggers)
          // Tokenized equity perps additionally apply 0.75x sizing scale, 1.65% SL floor, and 15x leverage cap to survive thin gap wicks.
          const adaptiveRisk = this.getAdaptiveRiskScale(macro, Date.now(), finalStrat);
          const equitySizeMult = isEquityPerp ? 0.75 : 1.0;
          const combinedRiskScale = adaptiveRisk.scale * strategySizing.scale * equitySizeMult;
          const effectiveSizeMultiplier = sizeMultiplier * combinedRiskScale;
          const baseMaxMarginInr = Number(this.settings.maxTradeMarginInr || 200);
          const baseMaxRiskInr = Number(this.settings.maxRiskPerTradeInr || 100);
          const effectiveMaxMarginInr = combinedRiskScale < 1 ? Math.max(40, Math.round(baseMaxMarginInr * combinedRiskScale)) : baseMaxMarginInr;
          const liveEquityInr = isCoinDcxInr ? dummyBalance : (dummyBalance * liveRate);
          const effectiveMaxRiskInr = computeSafeMaxRiskInr(
            baseMaxRiskInr,
            liveEquityInr,
            Number(this.settings.dailyLossLimitPct || 5),
            combinedRiskScale
          );
          if (combinedRiskScale < 1 || effectiveMaxRiskInr < baseMaxRiskInr) {
            const reasons: string[] = [];
            if (strategySizing.scale < 1) reasons.push(strategySizing.reason);
            if (adaptiveRisk.scale < 1) reasons.push(adaptiveRisk.reason);
            if (isEquityPerp) reasons.push('Equity Perp 0.75x cushion');
            const scaleReason = reasons.join(' + ') || adaptiveRisk.reason;
            console.log(`⚖️ [AdaptiveSizing] ${symbol} (${finalStrat}) scaled to ${(combinedRiskScale * 100).toFixed(0)}% risk (Max Margin ₹${effectiveMaxMarginInr}, Safe Max Risk ₹${effectiveMaxRiskInr} vs cfg ₹${baseMaxRiskInr}) — ${scaleReason}`);
          }

          // High-Volatility Whipsaw Cushion: widen structural SL floor (1.80% crypto / 1.95% equity perps)
          // and proportionally lower auto-leverage ceiling (15x / 12x) during 2.2%+ 4H BTC whipsaws so INR risk stays identical.
          const btc4hRawForVol = await this.getKlines('BTCUSDT', '4H');
          const btc4hClosedForVol = dropFormingCandle(btc4hRawForVol || [], '4h');
          const configuredMaxAutoLev = Math.max(1, Number(this.settings.maxAutoLeverage ?? 20));
          const whipsawCushion = evaluateHighVolWhipsawCushion(btc4hClosedForVol, isEquityPerp, configuredMaxAutoLev);

          // Structural Minimum Stop-Loss Floor (1.35% crypto / 1.65% equity perps; widened to 1.80%/1.95% in high-vol whipsaws)
          if (signal.sl && currentPrice > 0) {
            const cfgMinSlRaw = Number(this.settings.minStopDistancePct ?? 1.35);
            const cfgMinSlPct = cfgMinSlRaw > 1 ? cfgMinSlRaw / 100 : cfgMinSlRaw;
            const minStructuralSlPct = Math.min(0.0235, Math.max(whipsawCushion.minSlPct, cfgMinSlPct));
            const curSlDistPct = Math.abs(currentPrice - signal.sl) / currentPrice;
            if (curSlDistPct > 0 && curSlDistPct < minStructuralSlPct) {
              const widenedDist = currentPrice * minStructuralSlPct;
              const prevSl = signal.sl;
              signal.sl = signal.direction === 'LONG'
                ? Number((currentPrice - widenedDist).toFixed(6))
                : Number((currentPrice + widenedDist).toFixed(6));
              // Preserve healthy >= 1.8R TP1 when SL is widened so payoff ratio stays positive after fees
              if (signal.tp1 && Math.abs(signal.tp1 - currentPrice) < widenedDist * 1.8) {
                signal.tp1 = signal.direction === 'LONG'
                  ? Number((currentPrice + widenedDist * 2.0).toFixed(6))
                  : Number((currentPrice - widenedDist * 2.0).toFixed(6));
              }
              if (signal.tp2 && Math.abs(signal.tp2 - currentPrice) < widenedDist * 3.0) {
                signal.tp2 = signal.direction === 'LONG'
                  ? Number((currentPrice + widenedDist * 3.2).toFixed(6))
                  : Number((currentPrice - widenedDist * 3.2).toFixed(6));
              }
              if (signal.tp3 && Math.abs(signal.tp3 - currentPrice) < widenedDist * 4.2) {
                signal.tp3 = signal.direction === 'LONG'
                  ? Number((currentPrice + widenedDist * 4.5).toFixed(6))
                  : Number((currentPrice - widenedDist * 4.5).toFixed(6));
              }
              console.log(`🛡️ [StructuralSLFloor] Widened tight ${symbol} SL from $${prevSl} (${(curSlDistPct * 100).toFixed(2)}%) -> $${signal.sl} (${(minStructuralSlPct * 100).toFixed(2)}%)${whipsawCushion.isHighVolWhipsaw ? ` [${whipsawCushion.reason}]` : ''}`);
            }
          }

          // Dynamic Margin & Leverage Calibration (auto-adjusted to SL, capped at 20x crypto / 15x equity or whipsaw / 12x equity whipsaw)
          const useAutoLeverage = this.settings.autoAdjustLeverageToSl !== false;
          const symbolMaxAutoLev = whipsawCushion.maxAutoLeverageCap;
          if (signal.sl && useAutoLeverage) {
            const sizeResult = riskManager.calculateSlCalibratedPositionSize(
              dummyBalance,
              currentPrice,
              signal.sl,
              signal.direction,
              {
                marginAllocationPct: Math.min(100, Number(this.settings.positionSizePct || 10) * effectiveSizeMultiplier),
                slPctOfAllocatedMargin: Number(this.settings.slPctOfAllocatedMargin ?? 100),
                maxLeverage: symbolMaxAutoLev,
                // Enforce exact exchange minNotional in BOTH Paper and Live modes for 1-to-1 execution parity
                minNotional: executionAdapter.getSymbolMinNotional(symbol),
                maxMarginInr: effectiveMaxMarginInr,
                maxRiskInr: effectiveMaxRiskInr,
                usdtToInrRate: executionAdapter.getUsdtToInrRate(),
                isMarginInr: isCoinDcxInr
              }
            );

            if (sizeResult.rejected || sizeResult.contracts <= 0) {
              executionAnalyticsService.recordGateBlock(finalStrat, symbol, signal.direction, `Risk Manager: ${sizeResult.reason}`, signal.score);
              console.log(`[AutoTrader] Dynamic SL calibrated sizing rejected for ${symbol}: ${sizeResult.reason}`);
              this.logScanResult(symbol, signal.direction, false, `Risk Manager: ${sizeResult.reason}`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: (signal as any).strategy,
                marketRegime: (signal as any).marketRegime,
                stage: 'AUTOTRADER',
                rejectionReasons: [`Risk Manager: ${sizeResult.reason}`]
              });
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              this.pendingSymbols.delete(symbol);
              continue;
            }

            quantity = sizeResult.contracts;
            leverage = sizeResult.leverage;
            allocatedBalance = sizeResult.allocatedBalance;
          } else if (signal.sl) {
            const riskPct = (Number(this.settings.accountRiskPct) || 1.5) / 100;
            const userTargetAlloc = dummyBalance * (Math.min(100, targetAllocPct) / 100);
            const remainingExposure = riskManager.getRemainingExposure(dummyBalance);
            const maxAllocation = remainingExposure > 0 ? Math.min(userTargetAlloc, remainingExposure) : userTargetAlloc;

            if (maxAllocation <= 0) {
              console.log(`🛡️ [AutoTrader] Sizing skipped for ${symbol}: Maximum exposure limit reached.`);
              this.logScanResult(symbol, signal.direction, false, 'Risk Manager: Maximum exposure limit reached', currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: (signal as any).strategy,
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: ['Risk Manager: Maximum exposure limit reached']
              });
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              this.pendingSymbols.delete(symbol);
              continue;
            }

            const sizeResult = riskManager.calculateSafePositionSize(
              dummyBalance,
              currentPrice,
              signal.sl,
              signal.direction,
              { 
                maxLeverage: this.settings.leverage || 1, 
                maxAllocation,
                minLiqBuffer: this.settings.minLiqBuffer,
                maxAccountExposureMultiplier: this.settings.maxAccountExposureMultiplier,
                minStopDistancePct: this.settings.minStopDistancePct !== undefined ? (this.settings.minStopDistancePct > 1 ? this.settings.minStopDistancePct / 100 : this.settings.minStopDistancePct) : undefined,
                maxStopDistancePct: this.settings.maxStopDistancePct !== undefined ? (this.settings.maxStopDistancePct > 1 ? this.settings.maxStopDistancePct / 100 : this.settings.maxStopDistancePct) : undefined,
                maxMarginInr: effectiveMaxMarginInr,
                maxRiskInr: effectiveMaxRiskInr,
                usdtToInrRate: executionAdapter.getUsdtToInrRate(),
                isMarginInr: isCoinDcxInr
              },
              riskPct
            );

            if (sizeResult.rejected || sizeResult.contracts <= 0) {
              console.log(`[AutoTrader] Dynamic risk sizing rejected for ${symbol}: ${sizeResult.reason}`);
              this.logScanResult(symbol, signal.direction, false, `Risk Manager: ${sizeResult.reason}`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: (signal as any).strategy,
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Risk Manager: ${sizeResult.reason}`]
              });
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
              this.pendingSymbols.delete(symbol);
              continue;
            }

            quantity = sizeResult.contracts;
            leverage = sizeResult.leverage;
            allocatedBalance = sizeResult.allocatedBalance;
          }

          // Check risk manager before placing order to avoid uncaught errors and tight retry loops
          const activePositionsNow = positionMonitor.getActivePositions();
          const riskCheck = riskManager.checkEntryAllowed(dummyBalance, allocatedBalance, activePositionsNow.length + entriesOpenedThisCycle);
          if (!riskCheck.allowed) {
            executionAnalyticsService.recordGateBlock(finalStrat, symbol, signal.direction, `Risk Manager: ${riskCheck.reason}`, signal.score);
            console.log(`🛡️ [RiskManager] Entry blocked for ${symbol}: ${riskCheck.reason}`);
            this.logScanResult(symbol, signal.direction, false, `Risk Manager: ${riskCheck.reason}`, currentPrice, signal.sl, signal.tp1, signal.score, {
              strategy: (signal as any).strategy,
              marketRegime: (signal as any).marketRegime,
              rejectionReasons: [`Risk Manager: ${riskCheck.reason}`]
            });
            this.tradeCooldowns.set(symbol, Date.now() + 60000);
            this.pendingSymbols.delete(symbol);
            continue;
          }

          // Per-Strategy Concurrency Cap: prevent MULTICOIN_SCALPER_PRO from filling all portfolio slots at once
          if (finalStrat === 'MULTICOIN_SCALPER_PRO') {
            const openScalperCount = activePositionsNow.filter(p => p.strategy === 'MULTICOIN_SCALPER_PRO').length
              + pendingCycleSymbols.filter(p => p.strategy === 'MULTICOIN_SCALPER_PRO').length;
            const maxScalperSlots = Math.min(2, maxTrades);
            if (openScalperCount >= maxScalperSlots) {
              executionAnalyticsService.recordGateBlock(finalStrat, symbol, signal.direction, `STRATEGY_DIVERSITY_CAP: Scalper concurrency cap (${openScalperCount}/${maxScalperSlots})`, signal.score);
              this.logScanResult(symbol, signal.direction, false, `Scalper concurrency cap reached (${openScalperCount}/${maxScalperSlots} active)`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: finalStrat,
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Scalper concurrency cap reached (${openScalperCount}/${maxScalperSlots})`]
              });
              this.pendingSymbols.delete(symbol);
              continue;
            }
          }

          // Directional Trade Management, Strategy Loss-Streak Pause & Anti-Whipsaw Gate
          const dirGateCheck = this.checkTradeManagementGate(symbol, signal.direction, finalStrat);
          if (!dirGateCheck.allowed) {
            executionAnalyticsService.recordGateBlock(finalStrat, symbol, signal.direction, `Trade Management: ${dirGateCheck.reason}`, signal.score);
            console.warn(`🛡️ [TradeManagement] Entry blocked for ${symbol} (${signal.direction}, ${finalStrat}): ${dirGateCheck.reason}`);
            this.logScanResult(symbol, signal.direction, false, `Trade Management: ${dirGateCheck.reason}`, currentPrice, signal.sl, signal.tp1, signal.score, {
              strategy: finalStrat,
              marketRegime: (signal as any).marketRegime,
              rejectionReasons: [`Trade Management: ${dirGateCheck.reason}`]
            });
            this.pendingSymbols.delete(symbol);
            continue;
          }

          if (!this.isEngineActive()) {
            console.log(`🛑 [AutoTrader] Trade execution blocked for ${symbol}: Engine is stopped.`);
            this.pendingSymbols.delete(symbol);
            continue;
          }

          // Pre-execution Setup Accuracy Validation: protect against live price slip violating SL/TP
          if (signal.sl) {
            if (signal.direction === 'LONG' && signal.sl >= currentPrice) {
              console.warn(`🛡️ [AutoTrader] Execution skipped for ${symbol}: Long SL ($${signal.sl}) >= live entry price ($${currentPrice}).`);
              this.logScanResult(symbol, signal.direction, false, `Inaccurate setup: Long SL ($${signal.sl}) >= entry ($${currentPrice})`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: finalStrat,
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Long SL ($${signal.sl}) >= entry ($${currentPrice})`]
              });
              this.pendingSymbols.delete(symbol);
              continue;
            }
            if (signal.direction === 'SHORT' && signal.sl <= currentPrice) {
              console.warn(`🛡️ [AutoTrader] Execution skipped for ${symbol}: Short SL ($${signal.sl}) <= live entry price ($${currentPrice}).`);
              this.logScanResult(symbol, signal.direction, false, `Inaccurate setup: Short SL ($${signal.sl}) <= entry ($${currentPrice})`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: finalStrat,
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Short SL ($${signal.sl}) <= entry ($${currentPrice})`]
              });
              this.pendingSymbols.delete(symbol);
              continue;
            }

            // Live Stop Distance Gate: ensure price slip / late chasing does not exceed maximum stop percentage
            const liveStopDist = Math.abs(currentPrice - signal.sl);
            const liveStopPct = currentPrice > 0 ? (liveStopDist / currentPrice) * 100 : 0;
            const maxAllowedStopPct = Number(this.settings.maxStopPct || 2.5);

            if (liveStopPct > maxAllowedStopPct) {
              console.warn(`🛡️ [AutoTrader] Execution skipped for ${symbol}: Stop loss distance (${liveStopPct.toFixed(2)}%) exceeds maximum allowed ceiling (${maxAllowedStopPct}%).`);
              this.logScanResult(symbol, signal.direction, false, `Stop too wide: ${liveStopPct.toFixed(2)}% > max ${maxAllowedStopPct}%`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: finalStrat,
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Stop loss distance (${liveStopPct.toFixed(2)}%) exceeds max allowed (${maxAllowedStopPct}%)`]
              });
              this.pendingSymbols.delete(symbol);
              continue;
            }
          }
          if (signal.tp1) {
            if (signal.direction === 'LONG' && signal.tp1 <= currentPrice) {
              console.warn(`🛡️ [AutoTrader] Execution skipped for ${symbol}: Long TP1 ($${signal.tp1}) <= live entry price ($${currentPrice}).`);
              this.pendingSymbols.delete(symbol);
              continue;
            }
            if (signal.direction === 'SHORT' && signal.tp1 >= currentPrice) {
              console.warn(`🛡️ [AutoTrader] Execution skipped for ${symbol}: Short TP1 ($${signal.tp1}) >= live entry price ($${currentPrice}).`);
              this.pendingSymbols.delete(symbol);
              continue;
            }
          }

          // Sniper Entry Precision Gate (5m micro-confirmation, anti-chase extension, live fee-to-1R drag)
          if (signal.sl && currentPrice > 0) {
            const candles5m = await this.getKlines(symbol, '5m');
            const latestSignalClose = closedKlines.length > 0 ? closedKlines[closedKlines.length - 1].close : currentPrice;
            const rtFeePct = calcRoundTripFeePct(this.settings);
            const sniperCheck = evaluateSniperEntryPrecision({
              direction: signal.direction,
              strategy: finalStrat,
              currentPrice,
              stopLoss: signal.sl,
              signalAtr: signal.atr || 0,
              signalClose: latestSignalClose,
              triggerLevel: (signal as any).triggerLevel,
              candles5m,
              roundTripFeePct: rtFeePct,
              maxFeeDragPctOf1R: Number(this.settings.maxFeeDragPctOf1R ?? 25)
            });

            if (!sniperCheck.allowed) {
              executionAnalyticsService.recordGateBlock(
                finalStrat,
                symbol,
                signal.direction,
                `SNIPER_PRECISION (${sniperCheck.rejectCode}): ${sniperCheck.reason}`,
                signal.score
              );
              console.warn(`🎯 [SniperPrecision] Entry skipped for ${symbol} (${signal.direction}, ${finalStrat}): ${sniperCheck.reason}`);
              this.logScanResult(symbol, signal.direction, false, `Sniper Precision: ${sniperCheck.reason}`, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: finalStrat,
                marketRegime: (signal as any).marketRegime,
                rejectionReasons: [`Sniper Precision [${sniperCheck.rejectCode}]: ${sniperCheck.reason}`]
              });
              this.pendingSymbols.delete(symbol);
              continue;
            }
          }

          entriesOpenedThisCycle++;
          entriesOpenedForTelemetry = entriesOpenedThisCycle;
          pendingCycleSymbols.push({ symbol, direction: signal.direction, strategy: finalStrat });

          const fibAnchors = extractFibSwingAnchors(closedKlines, Number(this.cycleSettings.fibLookback || 50));
          const orderDispatchStartMs = performance.now();
          const signalEvalLatencyMs = Number((signal as any).evalLatencyMs ?? 0);

          oms.placeOrder(symbol, signal.direction, currentPrice, signal.score, signal.atr, {
            qty: quantity,
            leverage,
            allocatedBalance,
            sl: signal.sl,
            tp1: signal.tp1,
            tp2: signal.tp2,
            tp3: signal.tp3,
            tp1ClosePct: (signal as any).tp1ClosePct,
            tp2ClosePct: (signal as any).tp2ClosePct,
            tp3ClosePct: (signal as any).tp3ClosePct,
            fibSwingHigh: fibAnchors?.swingHigh,
            fibSwingLow: fibAnchors?.swingLow,
            strategy: finalStrat,
            marketRegime,
            strategyRegimeStatus: 'IN_FAVOR',
            strategyRegimeFavorable: true,
            isAutoRegime,
            frequencyPreset: this.settings.tradeFrequency || 'MEDIUM',
            compressionHigh: (signal as any).compressionHigh,
            compressionLow: (signal as any).compressionLow,
            macroColor: (signal as any).macroColor,
            macroLabel: (signal as any).macroLabel,
            regimeConfidence: (signal as any).regimeConfidence,
            confidenceLevel: (signal as any).confidenceLevel,
            tradeQuality: (signal as any).tradeQuality,
            strategyPriority: (signal as any).strategyPriority,
            rrStruct: (signal as any).rrStruct,
            structuralRR: (signal as any).structuralRR,
            triggerLevel: (signal as any).triggerLevel,
            invalidationLevel: (signal as any).invalidationLevel,
            retestTolerance: (signal as any).retestTolerance,
            retestArea: (signal as any).retestArea,
            lifecycleState: (signal as any).lifecycleState,
            entryMode: (signal as any).entryMode,
            retestClassification: (signal as any).retestClassification,
            retestDetails: (signal as any).retestDetails
          })
          .then(async (posId) => {
            const dispatchMs = performance.now() - orderDispatchStartMs;
            if (posId) {
              executionAnalyticsService.recordOrderExecution(
                finalStrat,
                symbol,
                signal.direction,
                signalEvalLatencyMs,
                dispatchMs,
                signalEvalLatencyMs + dispatchMs,
                true
              );
              this.logScanResult(symbol, signal.direction, true, '', currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: finalStrat,
                marketRegime: (signal as any).marketRegime,
                strategyRegimeStatus: 'IN_FAVOR',
                regimeConfidence: (signal as any).regimeConfidence,
                tradeQuality: (signal as any).tradeQuality,
                strategyPriority: (signal as any).strategyPriority,
                structuralRR: (signal as any).structuralRR
              });
              await positionMonitor.refreshOpenPositions();
              this.tradeCooldowns.set(symbol, Date.now());
              if ((signal as any).signalTime) {
                  this.lastTradedSignal.set(symbol, (signal as any).signalTime);
              }
            } else {
              const skipReason = executionAdapter.lastInsufficientBalanceReason || 'OMS: Order skipped by exchange pre-flight guard';
              executionAnalyticsService.recordOrderExecution(
                finalStrat,
                symbol,
                signal.direction,
                signalEvalLatencyMs,
                dispatchMs,
                signalEvalLatencyMs + dispatchMs,
                false,
                skipReason
              );
              this.logScanResult(symbol, signal.direction, false, skipReason, currentPrice, signal.sl, signal.tp1, signal.score, {
                strategy: finalStrat,
                marketRegime: (signal as any).marketRegime,
                stage: 'AUTOTRADER',
                rejectionReasons: [skipReason]
              });
              this.tradeCooldowns.set(symbol, Date.now() + 60000);
            }
          })
          .catch((err) => {
            const dispatchMs = performance.now() - orderDispatchStartMs;
            const errMsg = err?.message || String(err);
            executionAnalyticsService.recordOrderExecution(
              finalStrat,
              symbol,
              signal.direction,
              signalEvalLatencyMs,
              dispatchMs,
              signalEvalLatencyMs + dispatchMs,
              false,
              errMsg
            );
            this.logScanResult(symbol, signal.direction, false, `OMS: ${errMsg}`, currentPrice, signal.sl, signal.tp1, signal.score, {
              strategy: finalStrat,
              marketRegime: (signal as any).marketRegime,
              stage: 'AUTOTRADER',
              rejectionReasons: [`OMS: ${errMsg}`]
            });
            if (err.message && err.message.includes("Risk manager check disallowed trade")) { 
              console.log(`AutoTrader skipped ${symbol}: ${err.message}`); 
            } else if (err.message && /INSUFFICIENT_BALANCE|insufficient balance|insufficient margin|-2019/i.test(err.message)) {
              console.warn(`⚠️ [AutoTrader] Live trade skipped for ${symbol}: ${err.message}`);
            } else if (err.message && (err.message.includes("-2015") || err.message.includes("Invalid API-key") || err.message.includes("permissions for action"))) {
              console.warn(`🛡️ [AutoTrader] Order execution notice for ${symbol}: Exchange credentials invalid or unauthorized (-2015).`);
            } else if (err.message && (err.message.includes("-4140") || err.message.includes("Invalid symbol status") || err.message.includes("opening position"))) {
              console.warn(`⚠️ [AutoTrader] Skipped trade for ${symbol}: Exchange symbol status invalid for opening positions (-4140).`);
            } else if (err.message && (err.message.includes("Stop loss distance") || err.message.includes("exceeds maximum allowed threshold"))) {
              console.warn(`🛡️ [AutoTrader] Skipped trade for ${symbol}: ${err.message}`);
            } else { 
              console.error(`AutoTrader error opening ${symbol}:`, err); 
            }
            this.tradeCooldowns.set(symbol, Date.now() + 60000);
          })
          .finally(() => {
            this.pendingSymbols.delete(symbol);
          });
        }
      }
    } catch (e) {
      console.warn('AutoTrader scan cycle error:', e);
    } finally {
      if (symbolsEvaluatedCount > 0 || activeStrategiesForTelemetry.length > 0) {
        executionAnalyticsService.recordScanCycle(
          performance.now() - cycleStartMs,
          symbolsEvaluatedCount,
          activeStrategiesForTelemetry,
          entriesOpenedForTelemetry
        );
      }
      this.isScanning = false;
    }
  }

  private getCooldownMs(tf: string): number {
    switch(tf) {
      case '1m': return 60000;
      case '5m': return 300000;
      case '15m': return 900000;
      case '30m': return 1800000;
      case '1H': return 3600000;
      case '2H': return 7200000;
      case '4H': return 14400000;
      case '1D': return 86400000;
      default: return 900000;
    }
  }

  public getTradeExecutionStatus() {
    const isEngineRunning = this.isEngineActive();
    const isAutoTradeEnabled = this.settings.autoTradeEnabled !== false;
    const balance = this.getEffectiveAccountEquity();
    const risk = riskManager.getRiskStatus(balance);
    const activePositions = positionMonitor.getActivePositions();
    const openCount = activePositions.length;
    const maxTrades = this.settings.maxConcurrentTrades || 5;

    const activeList = (this.settings.activeStrategies && this.settings.activeStrategies.length > 0)
      ? this.settings.activeStrategies.filter(s => s !== 'NONE')
      : (this.settings.activeStrategy && this.settings.activeStrategy !== 'NONE' ? [this.settings.activeStrategy] : []);

    if (!this.cachedGlobalRegime) {
      this.getGlobalRegime().catch(() => {});
    }
    const macro = this.cachedGlobalRegime;
    const macroColor = macro?.macroColor || (macro?.breadth && macro.breadth.trendingDownPct > macro.breadth.trendingUpPct ? 'RED' : 'AMBER');
    const isMacroTradable = macro ? macro.isTradable : true;
    const isFeedStale = Boolean(priceStream.isStale);
    const isLive = this.settings.tradingMode === 'LIVE' || this.settings.tradingMode === 'TESTNET' || (!this.settings.binanceTestnet && (this.settings as any).liveTradingActive);
    const hasLiveKeys = !isLive || (this.settings.exchangeProvider === 'COINDCX'
      ? Boolean(this.settings.coindcxApiKey && this.settings.coindcxApiSecret)
      : this.settings.exchangeProvider === 'COINSWITCH'
      ? Boolean(this.settings.coinswitchApiKey && this.settings.coinswitchApiSecret)
      : Boolean(this.settings.binanceApiKey && this.settings.binanceApiSecret));

    const now = Date.now();
    const quarantinedList = Array.from(this.symbolQuarantineUntil.entries())
      .filter(([_, q]) => q.until > now)
      .map(([sym, q]) => ({
        symbol: sym,
        reason: q.reason,
        remainingMinutes: Math.ceil((q.until - now) / 60000)
      }));

    const postSlMinutes = this.settings.postSlCooldownMinutes ?? 30;
    const postSlMs = postSlMinutes * 60000;
    const postSlList = Array.from(this.symbolLastLoss.entries())
      .filter(([_, l]) => (now - l.closeTime) < postSlMs)
      .map(([sym, l]) => ({
        symbol: sym,
        lastDirection: l.direction,
        exitReason: l.exitReason,
        remainingMinutes: Math.ceil((postSlMs - (now - l.closeTime)) / 60000)
      }));

    const isCircuitBreakerTripped = this.accountCircuitBreakerUntil > now;
    const circuitBreakerRemainingMinutes = isCircuitBreakerTripped
      ? Math.ceil((this.accountCircuitBreakerUntil - now) / 60000)
      : 0;

    const guardrails = [
      {
        id: 'ENGINE_STATUS',
        label: 'Engine Master Switch',
        passed: isEngineRunning && isAutoTradeEnabled,
        metric: isEngineRunning ? 'RUNNING' : 'STOPPED',
        reason: 'Master trading engine is stopped. Autonomous scanning and trade execution are paused.',
        actionType: 'START_ENGINE' as const
      },
      {
        id: 'ACTIVE_STRATEGIES',
        label: 'Active Strategy Assignment',
        passed: activeList.length > 0,
        metric: activeList.length > 0 ? `${activeList.length} Active (${activeList.join(', ')})` : '0 Active (Stand Aside)',
        reason: 'No trading strategies active in your portfolio. Both Trend-Pullback and SMC are inactive.',
        actionType: 'ACTIVATE_STRATEGIES' as const
      },
      {
        id: 'KILL_SWITCH',
        label: 'Emergency Risk Kill-Switch',
        passed: !this.settings.killSwitchActive && !risk.killSwitchActive,
        metric: (this.settings.killSwitchActive || risk.killSwitchActive) ? 'ENGAGED' : 'DISARMED',
        reason: 'Emergency master kill-switch is engaged. All automated trade entries are locked out.',
        actionType: 'RESET_KILL_SWITCH' as const
      },
      {
        id: 'DAILY_LOSS_LIMIT',
        label: 'Daily Loss Circuit Breaker',
        passed: risk.currentDailyLossPct > risk.dailyLossLimitPct,
        metric: `${risk.currentDailyLossPct.toFixed(2)}% / limit: ${risk.dailyLossLimitPct.toFixed(2)}%`,
        reason: `Risk Circuit Breaker Tripped: Daily loss has reached ${risk.currentDailyLossPct.toFixed(2)}% (limit: ${risk.dailyLossLimitPct.toFixed(2)}%). Trading is halted until daily reset.`,
        actionType: 'RESET_CIRCUIT_BREAKER' as const
      },
      {
        id: 'MAX_DRAWDOWN',
        label: 'Max Account Drawdown Guard',
        passed: risk.currentDrawdownPct < risk.maxDrawdownPct,
        metric: `${risk.currentDrawdownPct.toFixed(2)}% / max: ${risk.maxDrawdownPct.toFixed(2)}%`,
        reason: `Risk Circuit Breaker Tripped: Account drawdown reached ${risk.currentDrawdownPct.toFixed(2)}% (limit: ${risk.maxDrawdownPct.toFixed(2)}%). Reset circuit breakers to resume.`,
        actionType: 'RESET_CIRCUIT_BREAKER' as const
      },
      {
        id: 'CONSECUTIVE_LOSS_LIMIT',
        label: 'Consecutive Loss Limit',
        passed: risk.consecutiveLosses < risk.maxConsecutiveLosses,
        metric: `${risk.consecutiveLosses} / max: ${risk.maxConsecutiveLosses} Losses`,
        reason: `Circuit Breaker Tripped: ${risk.consecutiveLosses} consecutive losses reached (limit: ${risk.maxConsecutiveLosses}). Trading halted for cool-off.`,
        actionType: 'RESET_CIRCUIT_BREAKER' as const
      },
      {
        id: 'POSITION_CAPACITY',
        label: 'Concurrent Positions Capacity',
        passed: openCount < maxTrades,
        metric: `${openCount} / ${maxTrades} Open Positions`,
        reason: `Maximum concurrent open positions reached (${openCount}/${maxTrades}). Waiting for positions to close before opening new trades.`,
        actionType: 'VIEW_POSITIONS' as const
      },
      {
        id: 'MARKET_FEED',
        label: 'Live Price Data Stream',
        passed: !isFeedStale,
        metric: isFeedStale ? 'STALE (>15s gap)' : 'LIVE STREAMING',
        reason: 'Binance WebSocket price stream is stale. Trade executions held until live feed recovers.',
        actionType: 'RECONNECT_FEED' as const
      },
      {
        id: 'LIVE_CREDENTIALS',
        label: 'Exchange Bot Credentials',
        passed: isLive
          ? (this.settings.exchangeProvider === 'COINDCX'
              ? (!!this.settings.coindcxApiKey && !!this.settings.coindcxApiSecret && executionAdapter.isValidCoinDcxCredentials)
              : this.settings.exchangeProvider === 'COINSWITCH'
              ? (!!this.settings.coinswitchApiKey && !!this.settings.coinswitchApiSecret && executionAdapter.isValidCoinSwitchCredentials)
              : (!!this.settings.binanceApiKey && !!this.settings.binanceApiSecret && executionAdapter.isValidCredentials))
          : true,
        metric: !isLive
          ? 'PAPER MODE (Simulated)'
          : this.settings.exchangeProvider === 'COINDCX'
          ? (!this.settings.coindcxApiKey || !this.settings.coindcxApiSecret
              ? 'MISSING COINDCX KEYS'
              : !executionAdapter.isValidCoinDcxCredentials
              ? 'INVALID COINDCX KEYS'
              : 'COINDCX INR FUTURES CONNECTED')
          : this.settings.exchangeProvider === 'COINSWITCH'
          ? (!this.settings.coinswitchApiKey || !this.settings.coinswitchApiSecret
              ? 'MISSING COINSWITCH KEYS'
              : !executionAdapter.isValidCoinSwitchCredentials
              ? 'INVALID COINSWITCH KEYS'
              : 'COINSWITCH PRO FUTURES CONNECTED')
          : !this.settings.binanceApiKey || !this.settings.binanceApiSecret
          ? 'MISSING API KEYS'
          : !executionAdapter.isValidCredentials
          ? 'INVALID API KEY (-2015)'
          : (this.settings.tradingMode === 'TESTNET' || (this.settings.binanceTestnet && this.settings.tradingMode !== 'PAPER'))
          ? 'TESTNET CONNECTED'
          : 'LIVE CONNECTED',
        reason: isLive && this.settings.exchangeProvider === 'COINDCX' && !executionAdapter.isValidCoinDcxCredentials
          ? `CoinDCX rejected API credentials: ${executionAdapter.coindcxCredentialError || 'Invalid credentials'}. Please update your CoinDCX API Key and Secret in Settings.`
          : isLive && this.settings.exchangeProvider === 'COINSWITCH' && !executionAdapter.isValidCoinSwitchCredentials
          ? `CoinSwitch PRO rejected API credentials: ${executionAdapter.coinswitchCredentialError || 'Invalid credentials'}. Please update your CoinSwitch API Key and Secret in Settings.`
          : isLive && !executionAdapter.isValidCredentials
          ? `Binance rejected API credentials: ${executionAdapter.lastCredentialError || 'Invalid API-key, IP, or permissions (-2015)'}. Please update your API Key and Secret in Settings.`
          : 'Live Trading Mode is enabled, but Exchange API Key or Secret is missing in Bot Credentials.',
        actionType: 'ADD_CREDENTIALS' as const
      },
      ...(isLive ? (() => {
        const liveBal = executionAdapter.getLastLiveBalance();
        const availFut = executionAdapter.getAvailableFuturesMarginInr();
        const hasMargin = availFut === null ? true : availFut > 0;
        const currSym = executionAdapter.isInrMarginActive() ? '₹' : '$';
        return [{
          id: 'LIVE_FUTURES_MARGIN',
          label: 'Live Futures Margin Wallet',
          passed: hasMargin,
          metric: hasMargin
            ? (availFut !== null ? `${currSym}${availFut.toFixed(2)} AVAILABLE` : 'CHECKING WALLET...')
            : `${currSym}0.00 FUTURES${liveBal?.spotInr ? ` (Spot: ₹${liveBal.spotInr.toFixed(2)})` : ''}`,
          reason: executionAdapter.getInsufficientBalanceMessage(),
          actionType: 'ADD_CREDENTIALS' as const
        }];
      })() : []),
      {
        id: 'LAYER3_TRADEABILITY',
        label: 'Layer 3: Tradeability Gate',
        passed: this.settings.layer3TradeabilityGateEnabled === false || Boolean((this.settings as any).bypassRegimeTradeabilityGate) || isMacroTradable,
        metric: (this.settings.layer3TradeabilityGateEnabled === false || Boolean((this.settings as any).bypassRegimeTradeabilityGate))
          ? 'BYPASSED (OFF)'
          : isMacroTradable
          ? 'PASSED (HIGH/NORMAL EDGE)'
          : (macro?.notTradableReason && !/fee drag|1h atr|fee-to-atr|spread/i.test(macro.notTradableReason))
          ? 'STANDBY (MACRO BREADTH)'
          : `LOW EDGE DAY (FEE DRAG > ${this.settings.maxFeeDragPctOf1R ?? 25}%)`,
        reason: macro?.notTradableReason || 'Layer 3 Tradeability Gate blocked trading: Fee drag exceeds threshold relative to current market volatility.',
        actionType: 'BYPASS_TRADEABILITY_GATE' as const
      },
      {
        id: 'REGIME_DIRECTION',
        label: 'Regime Recommended Direction Gate',
        passed: true,
        metric: this.settings.regimeDirectionEnforced === false
          ? 'OFF (Both Directions)'
          : `ENFORCED (${macro?.recommendedDirection || 'SHORT'} ONLY)`,
        reason: this.settings.regimeDirectionEnforced === false
          ? 'Direction gate is bypassed. Both Long and Short signals are permitted.'
          : `Trades strictly locked to regime recommended direction (${macro?.recommendedDirection || 'SHORT'}). Opposing signals are blocked.`,
        actionType: 'NONE' as const
      }
    ];

    const firstFailed = guardrails.find(g => !g.passed);
    const blocked = Boolean(firstFailed);

    return {
      blocked,
      reason: firstFailed ? firstFailed.reason : null,
      code: firstFailed ? firstFailed.id : 'OK',
      actionType: firstFailed ? firstFailed.actionType : 'NONE',
      guardrails: guardrails.map(g => ({
        id: g.id,
        label: g.label,
        passed: g.passed,
        metric: g.metric,
        reason: g.reason
      })),
      quarantinedSymbols: quarantinedList,
      postSlCooldownSymbols: postSlList,
      accountCircuitBreakerActive: isCircuitBreakerTripped,
      accountCircuitBreakerRemainingMinutes: circuitBreakerRemainingMinutes,
      summary: {
        engineRunning: isEngineRunning,
        activeStrategies: activeList,
        openPositionsCount: openCount,
        maxPositionsLimit: maxTrades,
        dailyLossPct: risk.currentDailyLossPct,
        dailyLossLimit: risk.dailyLossLimitPct,
        consecutiveLosses: risk.consecutiveLosses,
        maxConsecutiveLosses: risk.maxConsecutiveLosses,
        killSwitchActive: risk.killSwitchActive || this.settings.killSwitchActive,
        macroColor,
        isFeedStale,
        recommendedDirection: macro?.recommendedDirection || (macro?.breadth && macro.breadth.trendingDownPct > macro.breadth.trendingUpPct ? 'SHORT' : 'BOTH'),
        directionBiasLabel: macro?.directionBiasLabel || (macro?.breadth && macro.breadth.trendingDownPct > macro.breadth.trendingUpPct ? 'BEARISH' : 'NEUTRAL'),
        regimeDirectionEnforced: this.settings.regimeDirectionEnforced !== false
      }
    };
  }

  
  private logScanResult(
    symbol: string, 
    direction: string, 
    passes: boolean, 
    rejectReason: string, 
    price: number, 
    sl: number, 
    tp1: number, 
    score: number,
    extra?: {
      strategy?: string;
      macroColor?: string;
      marketRegime?: string;
      strategyRegimeStatus?: 'IN_FAVOR' | 'WAITING' | 'NEUTRAL';
      strategyRegimeFavorable?: boolean;
      regimeConfidence?: number;
      tradeQuality?: string;
      strategyPriority?: string;
      structuralRR?: number;
      gateResults?: Record<string, 'PASS' | 'FAIL' | 'NOT_CHECKED'>;
      rejectionReasons?: string[];
      spreadBps?: number | null;
      volumePercentile?: number | null;
      adx?: number | null;
      atr?: number | null;
      stage?: 'PRE_SCAN' | 'REGIME' | 'STRATEGY' | 'GATE' | 'AUTOTRADER';
      configVersion?: number;
    }
  ) {
    if (!passes) {
      const norm = (rejectReason || '').replace(/\d+(\.\d+)?/g, 'N');
      const key = `${symbol}|${extra?.strategy || ''}|${extra?.stage || ''}|${direction}|${norm}`;
      const last = this.lastLogKey.get(key);
      if (last && (Date.now() - last < 5 * 60 * 1000)) {
        return;
      }
      if (this.lastLogKey.size > 2000) {
        this.lastLogKey.clear();
      }
      this.lastLogKey.set(key, Date.now());
    }

    try {
      const stage = extra?.stage || (passes ? 'AUTOTRADER' : 'GATE');
      const cfgVersion = extra?.configVersion ?? this.configVersion ?? 1;
      const formattedPrice = price > 0 ? executionAdapter.formatPrice(symbol, price) : price;
      const formattedSl = sl > 0 ? executionAdapter.formatPrice(symbol, sl) : sl;
      const formattedTp1 = tp1 > 0 ? executionAdapter.formatPrice(symbol, tp1) : tp1;
      const fallbackConfidence = extra?.regimeConfidence ?? this.symbolRegimeClassification.get(symbol)?.confidence ?? score;

      const symbolClassification = this.symbolRegimeClassification.get(symbol);
      const symbolState = this.symbolRegimeStates.get(symbol);
      const activeSetStr = (this.cycleSettings?.activeStrategies || this.settings?.activeStrategies || []).join(',');
      const coinRegimeStr = extra?.marketRegime || symbolClassification?.label || symbolClassification?.regime || symbolState?.confirmedRegime || this.cachedGlobalRegime?.regime || 'RANGING';

      const logLine = JSON.stringify({
        timestamp: new Date().toISOString(),
        symbol,
        direction,
        passed_gates: passes,
        reject_reason: rejectReason || null,
        entry_price: formattedPrice,
        sl: formattedSl,
        tp1: formattedTp1,
        score,
        macroColor: extra?.macroColor || null,
        marketRegime: extra?.marketRegime || null,
        coinRegime: coinRegimeStr,
        activeSet: activeSetStr,
        regimeConfidence: fallbackConfidence ?? null,
        tradeQuality: extra?.tradeQuality || null,
        strategyPriority: extra?.strategyPriority || null,
        structuralRR: extra?.structuralRR ?? null,
        gateResults: extra?.gateResults || null,
        configVersion: cfgVersion,
        stage,
        strategy_version: 'v2.2_regime_gated'
      }) + '\n';
      fs.appendFileSync(path.join(process.cwd(), 'data', 'scan_logs.jsonl'), logLine);
    } catch(e) {}

    // Signal Audit Trail integration - Only record actual strategy evaluations or filtered signals, not idle no-trigger ticks
    if (rejectReason?.includes('No setup matching active strategies') || (!rejectReason && !passes) || symbol === 'GLOBAL') {
      return;
    }

    try {
      const decision = passes ? 'ENTER' : (rejectReason?.includes('Paused') || rejectReason?.includes('Failed Technical') ? 'WATCH' : 'REJECT');
      
      const symbolClassification = this.symbolRegimeClassification.get(symbol);
      const symbolState = this.symbolRegimeStates.get(symbol);
      let effectiveRegime = extra?.marketRegime || symbolClassification?.label || symbolClassification?.regime || symbolState?.confirmedRegime || symbolState?.candidateRegime || this.cachedGlobalRegime?.regime || 'RANGING';
      if (!effectiveRegime || effectiveRegime === 'UNKNOWN' || effectiveRegime === 'UNKNOWN_REGIME') {
        effectiveRegime = 'RANGING';
      }
      const activeSetStr = (this.cycleSettings?.activeStrategies || this.settings?.activeStrategies || []).join(',');
      const coinRegimeStr = extra?.marketRegime || symbolClassification?.label || symbolClassification?.regime || symbolState?.confirmedRegime || effectiveRegime;

      let effectiveStrategy = extra?.strategy || extra?.strategyPriority || (this.settings.activeStrategies?.length === 1 ? this.settings.activeStrategies[0] : (this.settings.activeStrategy && this.settings.activeStrategy !== 'NONE' ? this.settings.activeStrategy : 'ACTIVE_PORTFOLIO'));
      if (!effectiveStrategy || effectiveStrategy === 'UNKNOWN_STRATEGY' || effectiveStrategy === 'UNKNOWN') {
        effectiveStrategy = 'ACTIVE_PORTFOLIO';
      }

      const formattedPrice = price > 0 ? executionAdapter.formatPrice(symbol, price) : null;
      const formattedSl = sl > 0 ? executionAdapter.formatPrice(symbol, sl) : null;
      const formattedTp1 = tp1 > 0 ? executionAdapter.formatPrice(symbol, tp1) : null;
      const fallbackConfidence = extra?.regimeConfidence ?? this.symbolRegimeClassification.get(symbol)?.confidence ?? score;

      writeSignalAudit({
        signalId: `${symbol}-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
        symbol: symbol,
        timeframe: this.settings.timeframe || '15m',
        strategy: effectiveStrategy,
        regime: effectiveRegime,
        coinRegime: coinRegimeStr,
        activeSet: activeSetStr,
        direction: (direction === 'LONG' || direction === 'SHORT') ? direction : 'NONE',
        confidence: fallbackConfidence ?? 0,
        decision: decision,
        rejectionReasons: extra?.rejectionReasons && extra.rejectionReasons.length > 0 ? extra.rejectionReasons : (rejectReason ? [rejectReason] : []),
        gateResults: extra?.gateResults || {
          macro: extra?.macroColor ? 'PASS' : 'NOT_CHECKED'
        },
        entryPrice: formattedPrice,
        stopPrice: formattedSl,
        targetPrices: formattedTp1 ? [formattedTp1] : [],
        riskReward: extra?.structuralRR || null,
        spreadBps: extra?.spreadBps ?? null,
        volumePercentile: extra?.volumePercentile ?? null,
        configVersion: extra?.configVersion ?? this.configVersion,
        stage: extra?.stage || (passes ? 'AUTOTRADER' : 'GATE'),
        regimeConfidence: fallbackConfidence ?? 0
      });
    } catch(e) {}
  }

  
  private async logBinanceVsDelta(symbol: string, klines: any[], currentPrice: number) {
    try {
      if (klines.length < 2) return;
      const c2Binance = klines[klines.length - 2];
      
      const endTimeSec = Math.floor(Date.now() / 1000);
      const startTimeSec = endTimeSec - (15 * 60 * 3); // last 3 candles
      
      const res = await fetch(`https://api.delta.exchange/v2/history/candles?resolution=15m&symbol=${symbol}&start=${startTimeSec}&end=${endTimeSec}`);
      if (!res.ok) {
        await res.text().catch(() => {});
        return;
      }
      
      const deltaData = await res.json();
      if (!deltaData || !deltaData.result || deltaData.result.length === 0) return;
      
      // Find matching timestamp
      const c2Delta = deltaData.result.find((c: any) => c.time === c2Binance.time);
      if (!c2Delta) return;
      
      const logLine = JSON.stringify({
        timestamp: new Date().toISOString(),
        symbol,
        binance: { open: c2Binance.open, high: c2Binance.high, low: c2Binance.low, close: c2Binance.close },
        delta: { open: parseFloat(c2Delta.open), high: parseFloat(c2Delta.high), low: parseFloat(c2Delta.low), close: parseFloat(c2Delta.close) }
      }) + '\n';
      
      fs.appendFileSync(path.join(process.cwd(), 'data', 'delta_forward.jsonl'), logLine);
    } catch(e) {}
  }

  private async getTopVolumeSymbols(limit: number = 100): Promise<string[]> {
    try {
      // 1. If scanOnlyWatchlist is enabled and customWatchlist is configured, prioritize user-defined symbols
      if (this.settings.scanOnlyWatchlist && this.settings.customWatchlist) {
        const customSymbols = this.settings.customWatchlist
          .split(',')
          .map(s => s.trim().toUpperCase())
          .filter(s => s.length > 0)
          .map(s => s.endsWith('USDT') ? s : `${s}USDT`)
          .filter(s => executionAdapter.isSymbolTradable(s));
        if (customSymbols.length > 0) {
          return customSymbols;
        }
      }

      // Ensure exchangeInfo cache is loaded before filtering
      if (Object.keys(executionAdapter.getExchangeInfoCache()).length === 0) {
        await executionAdapter.loadExchangeInfo();
      }

      let usedSpotMirror = false;
      let res = await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr');
      if (!res.ok) {
        const mirrorRes = await fetch('https://data-api.binance.vision/api/v3/ticker/24hr');
        if (mirrorRes.ok) {
          res = mirrorRes;
          usedSpotMirror = true;
        } else {
          const spotRes = await fetch('https://api.binance.com/api/v3/ticker/24hr');
          if (spotRes.ok) {
            res = spotRes;
            usedSpotMirror = true;
          }
        }
      }
      if (!res.ok) {
        await res.text().catch(() => {});
        return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT'].filter(s => executionAdapter.isSymbolTradable(s));
      }
      this.tickerVolumeIsSpotFallback = usedSpotMirror;
      const data: any = await res.json();

      // Enforce strict liquidity guardrails: exclude illiquid/low-cap pairs below min24hVolume (scaled to 0.10x on Spot mirror fallback)
      const baseMinVolume = (this.settings.multicoinMin24hVolumeUsdt && this.settings.multicoinMin24hVolumeUsdt > 0)
        ? this.settings.multicoinMin24hVolumeUsdt
        : ((this.settings.min24hVolume && this.settings.min24hVolume > 0)
          ? this.settings.min24hVolume
          : 20000000);
      const minVolume = usedSpotMirror ? Math.round(baseMinVolume * 0.10) : baseMinVolume;

      // Filter out tokenized metals/equities/ETFs (always) and stablecoins/wrapped assets (when filterStables is enabled)
      const filterStables = this.settings.multicoinFilterStables !== false;

      // Reliable symbol prioritization: BTC, ETH, SOL, XRP have verified real-time tracking
      const prioritySymbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'].filter(s => executionAdapter.isSymbolTradable(s));
      // Strict ASCII perpetual symbol filter (excludes non-ASCII meme tickers & quarterly contracts)
      const isValidAsciiUsdtSymbol = (sym: string) => /^[A-Z0-9]+USDT$/.test(sym);
      let usdtPairs = data
        .filter((d: any) => typeof d.symbol === 'string' && isValidAsciiUsdtSymbol(d.symbol))
        .filter((d: any) => !isExcludedFromCryptoUniverse(d.symbol, filterStables))
        .filter((d: any) => parseFloat(d.quoteVolume || '0') >= minVolume)
        .filter((d: any) => executionAdapter.isSymbolTradable(d.symbol))
        .sort((a: any, b: any) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume))
        .map((d: any) => d.symbol);

      if (usdtPairs.length < limit) {
        const minFallbackVolume = usedSpotMirror
          ? Math.max(500000, Math.round(minVolume * 0.4))
          : Math.max(10000000, Math.round(minVolume * 0.5));
        const fallbackPairs = data
          .filter((d: any) => typeof d.symbol === 'string' && isValidAsciiUsdtSymbol(d.symbol))
          .filter((d: any) => !isExcludedFromCryptoUniverse(d.symbol, filterStables))
          .filter((d: any) => parseFloat(d.quoteVolume || '0') >= minFallbackVolume)
          .filter((d: any) => executionAdapter.isSymbolTradable(d.symbol))
          .sort((a: any, b: any) => parseFloat(b.quoteVolume || '0') - parseFloat(a.quoteVolume || '0'))
          .map((d: any) => d.symbol);
        usdtPairs = Array.from(new Set([...usdtPairs, ...fallbackPairs]));
      }

      const orderedSymbols = Array.from(new Set([...prioritySymbols, ...usdtPairs])).slice(0, limit);
      return orderedSymbols.length > 0 ? orderedSymbols : prioritySymbols;
    } catch (e) {
      return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'].filter(s => executionAdapter.isSymbolTradable(s));
    }
  }

  private async getKlines(symbol: string, timeframe: string): Promise<any[]> {
    const cacheKey = `${symbol}_${timeframe}`;
    const cached = this.klineCache.get(cacheKey);
    const now = Date.now();

    if (now < this.rateLimitedUntil) {
      return (cached && now - cached.time < 900000) ? cached.klines : [];
    }

    // Intelligent cache TTL: 3 minutes for HTF (1h, 4h, 1d) or until bar close, 60s for intraday
    const isHtf = timeframe.toLowerCase().includes('h') || timeframe.toLowerCase().includes('d');
    const cacheTtlMs = isHtf ? 180000 : 60000;

    if (cached && (now - cached.time < cacheTtlMs)) {
      return cached.klines;
    }

    try {
      let interval = timeframe;
      if (interval === '1H') interval = '1h';
      if (interval === '4H') interval = '4h';
      if (interval === '1D') interval = '1d';

      // 220 candles provides enough lookback for 200 SMA, percentiles, EMAs, and pivot analysis
      let res = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=220`);
      if (!res.ok) {
        // High-availability fallback to data-api.binance.vision public market data mirror
        const mirrorRes = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=220`);
        if (mirrorRes.ok) {
          res = mirrorRes;
        } else {
          const spotRes = await fetch(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=220`);
          if (spotRes.ok) {
            res = spotRes;
          }
        }
      }

      if (!res.ok) {
        if (res.status === 429 || res.status === 418) {
          const retryAfter = res.headers?.get('retry-after');
          const waitMs = retryAfter ? (parseInt(retryAfter, 10) * 1000 || 60000) : 60000;
          this.rateLimitedUntil = Date.now() + waitMs;
          console.warn(`⚠️ [AutoTrader] Binance rate limit hit on klines (HTTP ${res.status}). Pausing requests until ${new Date(this.rateLimitedUntil).toISOString()}`);
        }
        await res.text().catch(() => {});
        return (cached && now - cached.time < 900000) ? cached.klines : [];
      }
      const raw: any = await res.json();
      const klines = raw.map((k: any) => ({
        time: Math.floor(k[0] / 1000),
        open: parseFloat(k[1]),
        high: parseFloat(k[2]),
        low: parseFloat(k[3]),
        close: parseFloat(k[4]),
        volume: parseFloat(k[5]),
        closeTime: Math.floor(k[6] / 1000)
      }));

      this.klineCache.set(cacheKey, { time: now, klines });
      // Stagger non-cached calls slightly (20ms) to ensure smooth 100-coin scanning within Binance rate limits
      await new Promise(r => setTimeout(r, 20));
      return klines;
    } catch (e) {
      return cached ? cached.klines : [];
    }
  }

  private lastCachePruneAt = 0;

  private pruneInMemoryCaches() {
    const now = Date.now();
    if (now - this.lastCachePruneAt < 60_000) return;
    this.lastCachePruneAt = now;

    // 1. Evict expired klineCache entries (> 10m old) and bound max entries to 280
    const KLINE_MAX_AGE_MS = 10 * 60 * 1000;
    const KLINE_MAX_ENTRIES = 280;
    for (const [k, v] of this.klineCache.entries()) {
      if (!v || (now - v.time) > KLINE_MAX_AGE_MS) {
        this.klineCache.delete(k);
      }
    }
    if (this.klineCache.size > KLINE_MAX_ENTRIES) {
      const toDrop = this.klineCache.size - KLINE_MAX_ENTRIES;
      let dropped = 0;
      for (const k of this.klineCache.keys()) {
        this.klineCache.delete(k);
        if (++dropped >= toDrop) break;
      }
    }

    // 2. Evict stale symbol regime & classification entries (> 45m old)
    const REGIME_MAX_AGE_MS = 45 * 60 * 1000;
    for (const [sym, st] of this.symbolRegimeStates.entries()) {
      const ts = (st as any)?.timestamp || 0;
      if (ts > 0 && (now - ts) > REGIME_MAX_AGE_MS) {
        this.symbolRegimeStates.delete(sym);
        this.symbolRegimeClassification.delete(sym);
      }
    }

    // 3. Evict stale liquidity metadata (> 30m old)
    const LIQ_MAX_AGE_MS = 30 * 60 * 1000;
    for (const [sym, liq] of this.tickerLiquidityMap.entries()) {
      if ((now - liq.lastUpdate) > LIQ_MAX_AGE_MS) {
        this.tickerLiquidityMap.delete(sym);
      }
    }

    // 4. Evict expired scan log dedupe keys
    if (this.lastLogKey.size > 500) {
      for (const [k, ts] of this.lastLogKey.entries()) {
        if ((now - ts) > 5 * 60 * 1000) {
          this.lastLogKey.delete(k);
        }
      }
    }
  }

  
  private async evaluateSignal(symbol: string, klines: any[], currentPrice: number) {
    if (!this.isEngineActive()) return null;
    // 1. Local Per-Coin Technical Classification on closed bars (klines already contain closed bars)
    const lastClosedCandle = klines[klines.length - 1];
    const closedPrice = lastClosedCandle?.close || currentPrice;
    const classification = classifyMarketRegime(klines, closedPrice, this.cachedGlobalRegime?.macroColor, this.settings);
    this.recordSymbolRegimeClassification(symbol, classification);

    // 2. Evaluate Strategy Routing (Each strategy executes its own Market Regime Filter)
    const rawSignal = await this._evaluateSignalRaw(symbol, klines, currentPrice, classification);
    if (!rawSignal) return null;
    
    // Strict Stop-Loss Gate Enforcement
    if (this.settings.enforceStrictSl !== false) {
      if (!rawSignal.sl || rawSignal.sl <= 0 || isNaN(rawSignal.sl)) {
        this.logScanResult(symbol, rawSignal.direction, false, 'Gate Failed: Setup lacks a valid Stop-Loss price (Strict SL rule)', currentPrice, 0, rawSignal.tp1, rawSignal.score, {
          strategy: rawSignal.strategy,
          marketRegime: rawSignal.marketRegime,
          rejectionReasons: ['Gate Failed: Setup lacks a valid Stop-Loss price']
        });
        return null;
      }
    }

    // Accurate Setup Gate: Validate directional alignment of Stop-Loss and Take-Profit against entry price
    if (rawSignal.direction === 'LONG') {
      if (rawSignal.sl >= currentPrice) {
        this.logScanResult(symbol, rawSignal.direction, false, `Gate Failed: Long SL ($${rawSignal.sl}) must be strictly below entry price ($${currentPrice})`, currentPrice, rawSignal.sl, rawSignal.tp1, rawSignal.score, {
          strategy: rawSignal.strategy,
          marketRegime: rawSignal.marketRegime,
          rejectionReasons: [`Long SL ($${rawSignal.sl}) >= entry ($${currentPrice})`]
        });
        return null;
      }
      if (rawSignal.tp1 && rawSignal.tp1 <= currentPrice) {
        this.logScanResult(symbol, rawSignal.direction, false, `Gate Failed: Long TP1 ($${rawSignal.tp1}) must be strictly above entry price ($${currentPrice})`, currentPrice, rawSignal.sl, rawSignal.tp1, rawSignal.score, {
          strategy: rawSignal.strategy,
          marketRegime: rawSignal.marketRegime,
          rejectionReasons: [`Long TP1 ($${rawSignal.tp1}) <= entry ($${currentPrice})`]
        });
        return null;
      }
    } else if (rawSignal.direction === 'SHORT') {
      if (rawSignal.sl <= currentPrice) {
        this.logScanResult(symbol, rawSignal.direction, false, `Gate Failed: Short SL ($${rawSignal.sl}) must be strictly above entry price ($${currentPrice})`, currentPrice, rawSignal.sl, rawSignal.tp1, rawSignal.score, {
          strategy: rawSignal.strategy,
          marketRegime: rawSignal.marketRegime,
          rejectionReasons: [`Short SL ($${rawSignal.sl}) <= entry ($${currentPrice})`]
        });
        return null;
      }
      if (rawSignal.tp1 && rawSignal.tp1 >= currentPrice) {
        this.logScanResult(symbol, rawSignal.direction, false, `Gate Failed: Short TP1 ($${rawSignal.tp1}) must be strictly below entry price ($${currentPrice})`, currentPrice, rawSignal.sl, rawSignal.tp1, rawSignal.score, {
          strategy: rawSignal.strategy,
          marketRegime: rawSignal.marketRegime,
          rejectionReasons: [`Short TP1 ($${rawSignal.tp1}) >= entry ($${currentPrice})`]
        });
        return null;
      }
    }

    let risk = Math.abs(currentPrice - rawSignal.sl);
    if (risk <= 0) return null;

    // Minimum stop distance check (respects user's minStopDistancePct setting if set, else defaults)
    // Auto-widen legitimate structural stops (>= 0.35%) up to the structural SL floor instead of discarding valid signals before sizing
    const f = (v: number) => v > 0.5 ? v / 100 : v;
    const configuredMinStopPct = this.settings.minStopDistancePct !== undefined
      ? f(Number(this.settings.minStopDistancePct))
      : (rawSignal.strategy === 'MULTICOIN_SCALPER_PRO' ? 0.0015 : 0.003);
    const minDistance = currentPrice * configuredMinStopPct;
    const hardMicroStopFloor = currentPrice * 0.0035; // < 0.35% is degenerate noise, not a real swing stop
    if (risk < hardMicroStopFloor) {
      this.logScanResult(symbol, rawSignal.direction, false, `Gate Failed: SL too tight (Risk: ${(risk/currentPrice*100).toFixed(2)}%, Min: ${(minDistance/currentPrice*100).toFixed(2)}%)`, currentPrice, rawSignal.sl, rawSignal.tp1, rawSignal.score, {
        strategy: rawSignal.strategy,
        marketRegime: rawSignal.marketRegime,
        rejectionReasons: [`Gate Failed: SL too tight (Risk: ${(risk/currentPrice*100).toFixed(2)}%)`]
      });
      return null;
    }
    if (risk < minDistance) {
      const prevSl = rawSignal.sl;
      rawSignal.sl = rawSignal.direction === 'LONG'
        ? Number((currentPrice - minDistance).toFixed(6))
        : Number((currentPrice + minDistance).toFixed(6));
      if (rawSignal.tp1 && Math.abs(rawSignal.tp1 - currentPrice) < minDistance * 1.8) {
        rawSignal.tp1 = rawSignal.direction === 'LONG'
          ? Number((currentPrice + minDistance * 2.0).toFixed(6))
          : Number((currentPrice - minDistance * 2.0).toFixed(6));
      }
      if (rawSignal.tp2 && Math.abs(rawSignal.tp2 - currentPrice) < minDistance * 3.0) {
        rawSignal.tp2 = rawSignal.direction === 'LONG'
          ? Number((currentPrice + minDistance * 3.2).toFixed(6))
          : Number((currentPrice - minDistance * 3.2).toFixed(6));
      }
      if (rawSignal.tp3 && Math.abs(rawSignal.tp3 - currentPrice) < minDistance * 4.2) {
        rawSignal.tp3 = rawSignal.direction === 'LONG'
          ? Number((currentPrice + minDistance * 4.5).toFixed(6))
          : Number((currentPrice - minDistance * 4.5).toFixed(6));
      }
      console.log(`🛡️ [ValidateSLFloor] Auto-widened ${symbol} (${rawSignal.strategy}) SL from $${prevSl} (${(risk/currentPrice*100).toFixed(2)}%) -> $${rawSignal.sl} (${(configuredMinStopPct*100).toFixed(2)}%)`);
      risk = minDistance;
    }

    // Maximum stop distance check (respects user's maxStopDistancePct setting to prevent excessive risk)
    const configuredMaxStopPct = this.settings.maxStopDistancePct !== undefined
      ? f(Number(this.settings.maxStopDistancePct))
      : 0.05;
    const maxDistance = currentPrice * configuredMaxStopPct;
    if (risk > maxDistance) {
      this.logScanResult(symbol, rawSignal.direction, false, `Gate Failed: SL too wide (Risk: ${(risk/currentPrice*100).toFixed(2)}%, Max: ${(maxDistance/currentPrice*100).toFixed(2)}%)`, currentPrice, rawSignal.sl, rawSignal.tp1, rawSignal.score, {
        strategy: rawSignal.strategy,
        marketRegime: rawSignal.marketRegime,
        stage: 'GATE',
        rejectionReasons: [`Gate Failed: SL too wide (Risk: ${(risk/currentPrice*100).toFixed(2)}%)`]
      });
      return null;
    }
    
    // 3. Structural R:R Filter (Stand-Aside Rule)
    const targetPrice = rawSignal.tp3 || rawSignal.tp2 || rawSignal.tp1;
    const reward3 = targetPrice ? Math.abs(targetPrice - currentPrice) : 0;
    const structuralRR = (risk > 0 && reward3 > 0) ? reward3 / risk : 0;
    
    let strategyMinRR = 3.0;
    if (rawSignal.strategy === 'MULTICOIN_SCALPER_PRO') {
      strategyMinRR = this.settings.multicoinProfile === '15m_SWING' ? 1.5 : 1.2;
    } else if (rawSignal.strategy === 'RANGE_REGIME_V1' || rawSignal.strategy === 'RANGE_REGIME') {
      strategyMinRR = (this.settings as any).rangeRegimeParams?.minRewardRisk ?? 1.5;
    } else if (rawSignal.strategy === 'VCB' || rawSignal.strategy === 'VOLATILITY_COMPRESSION') {
      strategyMinRR = (this.settings as any).vcbParams?.minRewardRisk ?? 2.0;
    } else if (rawSignal.strategy === 'LIQUIDITY_SWEEP_REVERSAL') {
      strategyMinRR = this.settings.lsrMinRewardRisk ?? 2.0;
    } else if (rawSignal.strategy === 'TREND_PULLBACK') {
      strategyMinRR = this.settings.tpMinRiskRewardRatio ?? 2.0;
    } else if (rawSignal.strategy === 'ORDER_BLOCK') {
      strategyMinRR = this.settings.obMinRr ?? 3.5;
    } else if (rawSignal.strategy === 'COIL_BREAKOUT') {
      strategyMinRR = this.settings.coilMinRewardRisk ?? 5.0;
    } else if (rawSignal.strategy === 'DELTA_CLIMAX' || classification.regime.startsWith('EXHAUSTION')) {
      strategyMinRR = this.settings.crMinRewardRisk ?? 2.5;
    }

    const minRR = (this.settings.minRRRatio !== undefined && this.settings.minRRRatio > 0)
      ? Math.min(strategyMinRR, this.settings.minRRRatio)
      : strategyMinRR;

    if (structuralRR < minRR) {
      this.logScanResult(symbol, rawSignal.direction, false, `Gate Failed: Structural R:R too low (${structuralRR.toFixed(2)} < ${minRR.toFixed(2)})`, currentPrice, rawSignal.sl, rawSignal.tp1, rawSignal.score, {
        strategy: rawSignal.strategy,
        marketRegime: rawSignal.marketRegime,
        structuralRR,
        stage: 'GATE',
        rejectionReasons: [`Gate Failed: Structural R:R too low (${structuralRR.toFixed(2)} < ${minRR.toFixed(2)})`]
      });
      return null; // structural target doesn't offer adequate R:R. Stand aside in cash!
    }

    // 4. Badges / Monitoring Metadata Computation
    const confidenceLevel: 'High' | 'Medium' | 'Low' = 
      classification.confidence >= 70 ? 'High' : (classification.confidence >= 50 ? 'Medium' : 'Low');
    const rrStruct = structuralRR >= 4 ? '≥4' : '≥3.5';
    
    const bucket = (this.settings.strategyBucket && this.settings.strategyBucket.length > 0)
      ? this.settings.strategyBucket
      : DEFAULT_STRATEGY_BUCKET;
    const stratItem = bucket.find(b => b.id === rawSignal.strategy);
    const priorityNum = stratItem?.priority || 1;
    const strategyPriority: 'P1' | 'P2' | 'P3' = `P${priorityNum}` as any;

    let qualityScore = 0;
    if (classification.confidence >= 75) qualityScore += 30;
    else if (classification.confidence >= 60) qualityScore += 20;
    else if (classification.confidence >= 50) qualityScore += 12;

    if (structuralRR >= 4) qualityScore += 25;
    else if (structuralRR >= 2.5) qualityScore += 20;
    else if (structuralRR >= 1.8) qualityScore += 15;

    if (rawSignal.score >= 82) qualityScore += 25;
    else if (rawSignal.score >= 72) qualityScore += 18;
    else if (rawSignal.score >= 62) qualityScore += 10;

    if (priorityNum === 1) qualityScore += 20;
    else if (priorityNum === 2) qualityScore += 12;
    else qualityScore += 8;

    let tradeQuality: 'High' | 'Medium' | 'Low' = 'Low';
    if (qualityScore >= 75) tradeQuality = 'High';
    else if (qualityScore >= 50) tradeQuality = 'Medium';

    return {
      ...rawSignal,
      strategyRegimeStatus: 'IN_FAVOR' as const,
      regimeFavorable: true,
      marketRegime: rawSignal.marketRegime || classification.label,
      regimeConfidence: classification.confidence,
      confidenceLevel,
      tradeQuality,
      strategyPriority,
      rrStruct,
      structuralRR: parseFloat(structuralRR.toFixed(2))
    };
  }

  private async _evaluateSignalRaw(
    symbol: string, 
    klines: any[], 
    currentPrice: number,
    classification?: RegimeClassificationResult,
    globalRegime?: GlobalMarketRegime
  ): Promise<{
    direction: 'LONG' | 'SHORT';
    score: number;
    atr: number;
    sl: number;
    tp1: number;
    tp2: number;
    tp3: number;
    strategy?: string;
    marketRegime?: string;
    isAutoRegime?: boolean;
    reason?: string;
    signalTime?: number;
    compressionHigh?: number;
    compressionLow?: number;
  } | null> {
    const deletedStrats = this.settings.deletedStrategies || [];
    const rawStrategies: string[] = Array.isArray(this.settings.activeStrategies)
      ? this.settings.activeStrategies
      : (this.settings.activeStrategy && this.settings.activeStrategy !== 'NONE' ? [this.settings.activeStrategy] : []);
    const activeStrategies: string[] = rawStrategies.filter(s => !deletedStrats.includes(s));
    if (activeStrategies.length === 0) {
      return null;
    }
    
    const isObActive = activeStrategies.includes('ORDER_BLOCK');
    const isLsrActive = activeStrategies.includes('LIQUIDITY_SWEEP_REVERSAL') || activeStrategies.includes('SMC_LIQUIDITY') || activeStrategies.includes('SMC_LIQUIDITY_SWEEP');
    const isSmcActive = activeStrategies.includes('SMC_LIQUIDITY') || activeStrategies.includes('SMC_LIQUIDITY_SWEEP');
    const isTpActive = activeStrategies.includes('TREND_PULLBACK');
    const isScalperActive = activeStrategies.includes('MULTICOIN_SCALPER_PRO');
    const isCoilActive = activeStrategies.includes('COIL_BREAKOUT');
    const isDeltaActive = activeStrategies.includes('DELTA_CLIMAX');
    const isVcbActive = activeStrategies.includes('VCB') || activeStrategies.includes('VOLATILITY_COMPRESSION');
    const isCompositeActive = activeStrategies.includes('BINANCE_COMPOSITE');
    const isRangeRegimeActive = activeStrategies.includes('RANGE_REGIME_V1') || activeStrategies.includes('RANGE_REGIME');

    let obResult: any = null;
    let lsrResult: any = null;
    let smcResult: any = null;
    let tpResult: any = null;
    let scalperResult: any = null;
    let coilResult: any = null;
    let deltaResult: any = null;
    let vcbResult: any = null;
    let compositeResult: any = null;
    let rangeRegimeResult: any = null;

    // Evaluate Two-Sided Coil / Compression Breakout Strategy (1:5+ R:R)
    if (isCoilActive) {
      const coilT0 = performance.now();
      let coilReject: string | undefined;
      const htfKlines = await this.getKlines(symbol, '1H');
      const btcKlines = symbol !== 'BTCUSDT' ? await this.getKlines('BTCUSDT', '15m') : [];
      const coilSignal = evaluateCoilBreakout(
        klines, 
        htfKlines, 
        currentPrice, 
        { 
          ...this.settings, 
          ...((this.settings as any).coilParams || {}),
          ...((this.settings as any).vcbParams || {}), 
          symbol 
        } as any, 
        btcKlines
      );
      const coilEvalMs = performance.now() - coilT0;
      if (coilSignal) {
        if (coilSignal.finalDecision === 'EXECUTE') {
          const totalReward = Math.abs(coilSignal.targetPrice - currentPrice);
          const tp1 = coilSignal.direction === 'LONG' ? currentPrice + (totalReward * 0.4) : currentPrice - (totalReward * 0.4);
          const tp2 = coilSignal.direction === 'LONG' ? currentPrice + (totalReward * 0.7) : currentPrice - (totalReward * 0.7);
          coilResult = {
            direction: coilSignal.direction,
            score: coilSignal.score,
            atr: coilSignal.atrValue,
            sl: coilSignal.stopLossPrice,
            tp1,
            tp2,
            tp3: coilSignal.targetPrice,
            strategy: 'COIL_BREAKOUT',
            marketRegime: `Two-Sided Coil Breakout (1:${coilSignal.riskRewardRatio} R:R)`,
            reason: coilSignal.reason,
            signalTime: coilSignal.signalTime,
            triggerLevel: coilSignal.entryPrice,
            structuralRR: coilSignal.riskRewardRatio,
            evalLatencyMs: coilEvalMs
          };
        } else {
          coilReject = coilSignal.displayStatus;
          this.logScanResult(
            symbol,
            coilSignal.direction,
            false,
            coilSignal.displayStatus,
            currentPrice,
            coilSignal.stopLossPrice,
            coilSignal.targetPrice,
            coilSignal.score,
            {
              strategy: 'COIL_BREAKOUT',
              marketRegime: `Coil (${coilSignal.coilRange.length} bars)`,
              rejectionReasons: [coilSignal.displayStatus],
              atr: coilSignal.atrValue,
              structuralRR: coilSignal.riskRewardRatio
            }
          );
        }
      }
      executionAnalyticsService.recordStrategyEvaluation('COIL_BREAKOUT', symbol, coilEvalMs, Boolean(coilResult), coilReject);
    }

    // Evaluate 3Commas Multicoin Scalper PRO (SwissAlgo)
    if (isScalperActive) {
      const scalperT0 = performance.now();
      let scalperReject: string | undefined;
      let htfKlines: any[] = [];
      // Disable 5m_SCALP on INR futures (CoinSwitch/CoinDCX) where taker+GST fee drag kills 5m R:R; enforce 15m_SWING
      const isInrExchange =
        this.settings.exchangeProvider === 'COINSWITCH' ||
        this.settings.exchangeProvider === 'COINDCX' ||
        executionAdapter.isInrProvider();
      const rawProfile = this.settings.multicoinProfile || (this.settings.timeframe === '15m' ? '15m_SWING' : '5m_SCALP');
      const profile: '5m_SCALP' | '15m_SWING' = isInrExchange ? '15m_SWING' : rawProfile;
      const baseTf = this.settings.timeframe || '15m';
      const scalperExecTf = profile === '5m_SCALP' ? '5m' : baseTf;
      const scalperKlines = scalperExecTf !== baseTf
        ? (await this.getKlines(symbol, scalperExecTf))
        : klines;
      const effectiveScalperKlines = (scalperKlines && scalperKlines.length >= 55) ? scalperKlines : klines;
      const effectiveScalperTf = (scalperKlines && scalperKlines.length >= 55) ? scalperExecTf : baseTf;
      if (profile === '15m_SWING' && (this.settings.multicoinUseHtfFilter !== false)) {
        htfKlines = await this.getKlines(symbol, '1H');
      }
      
      const liq = this.tickerLiquidityMap.get(symbol);
      const scalperLiquidity = liq ? {
        quoteVolume24h: liq.quoteVolume,
        spreadPct: liq.spreadBps ? (liq.spreadBps / 100) : 0
      } : undefined;

      const scalperSignal = evaluateMulticoinScalperPro(
        effectiveScalperKlines, 
        htfKlines, 
        currentPrice, 
        { 
          ...this.settings, 
          ...((this.settings as any).multicoinParams || {}), 
          timeframe: effectiveScalperTf,
          multicoinProfile: profile,
          symbol 
        } as any, 
        scalperLiquidity
      );
      const scalperEvalMs = performance.now() - scalperT0;
      if (scalperSignal) {
        if (scalperSignal.finalDecision === 'EXECUTE') {
          scalperResult = {
            direction: scalperSignal.direction,
            score: scalperSignal.score,
            atr: scalperSignal.atrValue,
            sl: scalperSignal.stopLossPrice,
            tp1: scalperSignal.tp1,
            tp2: scalperSignal.tp2,
            tp3: (scalperSignal as any).tp3 ?? scalperSignal.tp2,
            strategy: 'MULTICOIN_SCALPER_PRO',
            marketRegime: `Scalper PRO (${scalperSignal.profile}): ${scalperSignal.pattern}`,
            reason: scalperSignal.reason,
            signalTime: scalperSignal.signalTime,
            structuralRR: scalperSignal.riskRewardRatio,
            evalLatencyMs: scalperEvalMs
          };
        } else {
          scalperReject = scalperSignal.exactRejectionReason || scalperSignal.status;
          this.logScanResult(
            symbol,
            scalperSignal.direction,
            false,
            scalperSignal.exactRejectionReason || scalperSignal.status,
            currentPrice,
            scalperSignal.stopLossPrice,
            scalperSignal.tp1,
            scalperSignal.score,
            {
              strategy: 'MULTICOIN_SCALPER_PRO',
              marketRegime: `Profile: ${scalperSignal.profile}`,
              rejectionReasons: [scalperSignal.exactRejectionReason || 'REJECTED'],
              atr: scalperSignal.atrValue,
              structuralRR: scalperSignal.riskRewardRatio
            }
          );
        }
      }
      executionAnalyticsService.recordStrategyEvaluation('MULTICOIN_SCALPER_PRO', symbol, scalperEvalMs, Boolean(scalperResult), scalperReject);
    }

    // Evaluate Liquidity Sweep Reversal (LSR) v2 Strategy (Institutional Regime-Gated Engine)
    if (isLsrActive) {
      const lsrT0 = performance.now();
      let lsrReject: string | undefined;
      const lsrV2 = {
        ...((this.settings as any).lsrV2Config || {}),
        universe: {
          ...((this.settings as any).lsrV2Config?.universe || {}),
          maxRank: Math.max(60, Number(this.settings.coinCount || 60)),
          enforceRank: false
        }
      };
      const lsrExecTf = lsrV2.executionTimeframe || (this.settings as any).lsrExecutionTimeframe || this.settings.timeframe || '15m';
      const lsrDirectionTf = lsrV2.contextTimeframe || (this.settings as any).lsrContextTimeframe || (this.settings as any).directionTF || '4h';
      const lsrKlines = lsrExecTf.toLowerCase() === (this.settings.timeframe || '15m').toLowerCase()
        ? klines
        : (await this.getKlines(symbol, lsrExecTf)).slice(0, -1);
      const btcKlinesRaw = symbol !== 'BTCUSDT' ? await this.getKlines('BTCUSDT', lsrDirectionTf) : [];
      const btcKlines = btcKlinesRaw.slice(0, -1);
      const currentGlobalRegime = globalRegime || await this.getGlobalRegime();
      const rank = (this.cachedTopSymbols && this.cachedTopSymbols.length > 0)
        ? (this.cachedTopSymbols.indexOf(symbol) >= 0 ? this.cachedTopSymbols.indexOf(symbol) + 1 : 25)
        : 25;
      const coinSpreadBps = this.tickerLiquidityMap.get(symbol)?.spreadBps ?? 3.5;
      const prevHysteresis = this.lsrHysteresisStates.get(symbol) || { prevFavorable: true, barsAboveEnter: 2 };

      const feeFloorPct = calcRoundTripFeePct(
        this.settings.takerFeePct ?? 0.05,
        this.settings.gstPct ?? 18,
        this.settings.slippageBps ?? 2
      );

      const lsrModeStr = (this.settings.lsrPreset || lsrV2.preset || 'Balanced').toLowerCase();
      const lsrMode = (lsrModeStr === 'strict' || lsrModeStr === 'aggressive' ? lsrModeStr : 'balanced') as Mode;
      const resolvedMacroConfidence = currentGlobalRegime.isTradable
        ? Math.max(66, Number(currentGlobalRegime.confidence ?? 68))
        : Math.min(55, Number(currentGlobalRegime.confidence ?? 45));

      const symRegimeLabel = this.symbolRegimeClassification.get(symbol)?.label || this.symbolRegimeStates.get(symbol)?.confirmedRegime || currentGlobalRegime.regime || 'RANGING';
      const coinHabitat = (REGIME_MAP[symRegimeLabel] || REGIME_MAP[currentGlobalRegime.regime] || 'range') as Habitat;
      const macroHabitat = (REGIME_MAP[currentGlobalRegime.regime] || 'range') as Habitat;
      const coinBias = symRegimeLabel.includes('UP') ? 'long' : (symRegimeLabel.includes('DOWN') ? 'short' : 'neutral');

      const lsrContext = {
        macroSnapshot: {
          barsBehind: 0,
          tradable: Boolean(currentGlobalRegime.isTradable) && !currentGlobalRegime.details?.includes('Lagging'),
          habitat: macroHabitat,
          confidence: resolvedMacroConfidence,
          bias: (currentGlobalRegime.recommendedDirection === 'LONG' ? 'long' : (currentGlobalRegime.recommendedDirection === 'SHORT' ? 'short' : 'neutral')) as any,
          btc: { 
            habitat: macroHabitat, 
            bias: (currentGlobalRegime.recommendedDirection === 'LONG' ? 'long' : (currentGlobalRegime.recommendedDirection === 'SHORT' ? 'short' : 'neutral')) as any 
          },
          eth: { habitat: 'range' as Habitat, bias: 'neutral' as any },
          shock: currentGlobalRegime.regime === 'BREAKOUT_UP' || currentGlobalRegime.regime === 'BREAKOUT_DOWN' || currentGlobalRegime.regime === 'PANIC' || (currentGlobalRegime.details || '').includes('Shock')
        },
        coinSnapshot: {
          symbol,
          isBtcOrEth: symbol === 'BTCUSDT' || symbol === 'ETHUSDT',
          barsBehind: 0,
          rank,
          spreadBps: coinSpreadBps,
          atrPct: (calculateATR(lsrKlines.map(k => k.high), lsrKlines.map(k => k.low), lsrKlines.map(k => k.close), 14).pop() || (currentPrice * 0.005)) / currentPrice * 100,
          habitat: coinHabitat,
          confidence: Math.max(70, resolvedMacroConfidence),
          bias: coinBias as any,
          prevFavorable: prevHysteresis.prevFavorable,
          barsAboveEnter: prevHysteresis.barsAboveEnter
        },
        feeFloorPct,
        currentSpread: currentPrice * (coinSpreadBps / 10000),
        spreadBps: coinSpreadBps,
        mode: lsrMode
      };

      const lsrSignal = evaluateLiquiditySweepReversal(
        lsrKlines, 
        btcKlines, 
        currentPrice, 
        { ...this.settings, lsrV2Config: lsrV2, symbol } as any,
        lsrContext
      );
      const lsrEvalMs = performance.now() - lsrT0;

      if (lsrSignal) {
        if (lsrSignal.finalDecision === 'EXECUTE') {
          const setupBadge = lsrSignal.candleConfirmationSetup && lsrSignal.candleConfirmationSetup !== 'NONE'
            ? ` [${lsrSignal.candleConfirmationSetup}]`
            : '';
          console.log(`[AutoTrader] 💧 [LSR v2 EXECUTE] ${symbol} ${lsrSignal.direction} triggered at [${lsrSignal.liquiditySignificance || 'IMPORTANT'}] $${lsrSignal.liquidityLevel?.toFixed(2)}! Confirmed by ${lsrSignal.candleConfirmationSetup || 'reversal setup'}: ${lsrSignal.candleConfirmationReason || lsrSignal.structuredExplanation || lsrSignal.explanation}`);
          lsrResult = {
            direction: lsrSignal.direction,
            score: lsrSignal.score,
            atr: lsrSignal.sweepDepth,
            sl: lsrSignal.stopLossPrice,
            tp1: lsrSignal.tp1,
            tp2: lsrSignal.tp2,
            tp3: lsrSignal.tp3,
            strategy: 'LIQUIDITY_SWEEP_REVERSAL',
            marketRegime: `LSR v2 [${lsrSignal.liquiditySignificance || 'IMP'}] (Grade ${lsrSignal.grade} | 1:${lsrSignal.riskRewardRatio.toFixed(1)} R:R)${setupBadge}: ${lsrSignal.coinRegime}`,
            strategyRegimeStatus: 'IN_FAVOR',
            strategyRegimeFavorable: true,
            reason: `${lsrSignal.structuredExplanation || lsrSignal.explanation || 'LSR v2 Setup Confirmed'}${lsrSignal.candleConfirmationReason ? ` | Reversal: ${lsrSignal.candleConfirmationReason}` : ''}`,
            signalTime: lsrSignal.sweepCandleTime,
            structuralRR: lsrSignal.riskRewardRatio,
            evalLatencyMs: lsrEvalMs
          };
        } else if (lsrSignal.status !== 'REJECTED' && !coilResult && !scalperResult) {
          lsrReject = lsrSignal.exactRejectionReason || lsrSignal.rejectionReason || `LSR State: ${lsrSignal.state}`;
          this.logScanResult(
            symbol,
            lsrSignal.direction,
            false,
            lsrSignal.rejectionReason || `LSR State: ${lsrSignal.state}`,
            currentPrice,
            lsrSignal.stopLossPrice,
            lsrSignal.targetPrice,
            lsrSignal.score,
            {
              strategy: 'LIQUIDITY_SWEEP_REVERSAL',
              marketRegime: `LSR v2: ${lsrSignal.coinRegime} (${lsrSignal.grade})`,
              rejectionReasons: [lsrSignal.exactRejectionReason || lsrSignal.rejectionReason || 'WAITING_FOR_CONFIRMATION'],
              atr: lsrSignal.sweepDepth,
              structuralRR: lsrSignal.riskRewardRatio
            }
          );
        } else if (lsrSignal.rejectionReason && !coilResult && !scalperResult) {
          lsrReject = lsrSignal.exactRejectionReason || lsrSignal.rejectionReason;
          this.logScanResult(
            symbol,
            lsrSignal.direction,
            false,
            lsrSignal.rejectionReason,
            currentPrice,
            lsrSignal.stopLossPrice,
            lsrSignal.targetPrice,
            lsrSignal.score,
            {
              strategy: 'LIQUIDITY_SWEEP_REVERSAL',
              marketRegime: `LSR v2: ${lsrSignal.coinRegime} (${lsrSignal.grade})`,
              rejectionReasons: [lsrSignal.exactRejectionReason || lsrSignal.rejectionReason],
              atr: lsrSignal.sweepDepth,
              structuralRR: lsrSignal.riskRewardRatio
            }
          );
        } else {
          lsrReject = lsrSignal.exactRejectionReason || lsrSignal.rejectionReason;
        }
      }
      executionAnalyticsService.recordStrategyEvaluation('LIQUIDITY_SWEEP_REVERSAL', symbol, lsrEvalMs, Boolean(lsrResult), lsrReject);
    } else if (isSmcActive) {
      const htfInterval = this.settings.smcHtfResolution || '4H';
      const htfKlines = await this.getKlines(symbol, htfInterval);
      
      const smcSignal = evaluateSmcHighProbability(klines, htfKlines, currentPrice, { ...this.settings, symbol } as any);
      if (smcSignal && smcSignal.hasConfluence) {
        smcResult = {
          direction: smcSignal.direction,
          score: smcSignal.score,
          atr: smcSignal.risk / (this.settings.smcAtrStopMult || 1.5),
          sl: smcSignal.sl,
          tp1: smcSignal.tp1,
          tp2: smcSignal.tp2,
          tp3: smcSignal.tp3,
          strategy: 'SMC_LIQUIDITY',
          marketRegime: `HTF: ${smcSignal.htfRegime}`,
          strategyRegimeStatus: 'IN_FAVOR',
          strategyRegimeFavorable: true,
          reason: smcSignal.reason,
          signalTime: smcSignal.signalTime,
        };
      }
    }

    // Evaluate Robust Trend-Pullback Intraday Strategy (Rejection-First Flow)
    if (isTpActive) {
      const tpT0 = performance.now();
      let tpReject: string | undefined;
      const tpParams = (this.settings as any).tpParams || {};
      const tpExecTf = tpParams.tpExecutionTimeframe || (this.settings as any).tpExecutionTimeframe || this.settings.timeframe || '15m';
      const htfInterval = tpParams.tpHigherTimeframe || (this.settings as any).tpHigherTimeframe || '1H';
      const tpKlines = tpExecTf === (this.settings.timeframe || '15m')
        ? klines
        : (await this.getKlines(symbol, tpExecTf)).slice(0, -1);
      const htfKlinesRaw = await this.getKlines(symbol, htfInterval);
      const htfKlines = htfKlinesRaw.slice(0, -1);
      
      const liqData = this.tickerLiquidityMap.get(symbol);
      const quoteVol = liqData?.quoteVolume || 0;

      const tpSignal = evaluateTrendPullback(tpKlines, htfKlines, currentPrice, { 
        ...this.settings, 
        ...tpParams, 
        symbol,
        quoteVolume24h: quoteVol
      } as any);
      const tpEvalMs = performance.now() - tpT0;
      if (tpSignal) {
        // Enforce strict rejection-first execution
        if (tpSignal.finalDecision !== 'EXECUTE') {
          tpReject = tpSignal.exactRejectionReason || tpSignal.status;
          if (!smcResult) {
            this.logScanResult(
              symbol,
              tpSignal.direction,
              false,
              tpSignal.exactRejectionReason || tpSignal.status,
              currentPrice,
              tpSignal.stopLossPrice,
              tpSignal.targetPrice,
              tpSignal.score * 10,
              {
                strategy: 'TREND_PULLBACK',
                marketRegime: tpSignal.marketRegime,
                rejectionReasons: [tpSignal.rejectionDetails || tpSignal.exactRejectionReason || 'REJECTED'],
                atr: tpSignal.atrValue,
                structuralRR: tpSignal.riskRewardRatio
              }
            );
          }
        } else {
          tpResult = {
            direction: tpSignal.direction,
            score: tpSignal.score * 10, // Scale 0-10 score to 0-100 scale for OMS
            atr: tpSignal.atrValue,
            sl: tpSignal.stopLossPrice,
            tp1: tpSignal.targetPrice,
            tp2: tpSignal.tp2,
            tp3: tpSignal.tp3,
            strategy: 'TREND_PULLBACK',
            marketRegime: `Regime: ${tpSignal.marketRegime}`,
            reason: tpSignal.rejectionDetails || `Trend-Pullback ${tpSignal.priceActionPattern} (${tpSignal.pullbackZone})`,
            signalTime: tpSignal.confirmationTimestamp,
            triggerLevel: tpSignal.triggerLevel,
            invalidationLevel: tpSignal.invalidationLevel,
            retestTolerance: tpSignal.retestTolerance,
            retestArea: tpSignal.retestArea,
            lifecycleState: tpSignal.lifecycleState,
            entryMode: tpSignal.entryMode,
            retestClassification: tpSignal.retestClassification,
            retestDetails: tpSignal.retestDetails,
            evalLatencyMs: tpEvalMs
          };
        }
      }
      executionAnalyticsService.recordStrategyEvaluation('TREND_PULLBACK', symbol, tpEvalMs, Boolean(tpResult), tpReject);
    }

    // Evaluate Order Block Strategy (ORDER_BLOCK) - Pure PA, Displacement, Structure Break, Retest (1:3.5+ R:R)
    if (isObActive) {
      const obT0 = performance.now();
      let obReject: string | undefined;
      const btcKlines = symbol !== 'BTCUSDT' ? await this.getKlines('BTCUSDT', '15m') : [];
      const obSignal = evaluateOrderBlockStrategy(klines, btcKlines, currentPrice, { 
        ...this.settings, 
        ...((this.settings as any).obParams || {}), 
        symbol 
      } as any);
      const obEvalMs = performance.now() - obT0;
      if (obSignal) {
        if (obSignal.finalDecision !== 'EXECUTE') {
          obReject = obSignal.exactRejectionReason || obSignal.reason;
          if (!coilResult && !scalperResult && !tpResult && !lsrResult) {
            this.logScanResult(
              symbol,
              obSignal.direction,
              false,
              obSignal.exactRejectionReason || obSignal.reason,
              currentPrice,
              obSignal.stopLossPrice,
              obSignal.targetPrice,
              obSignal.score,
              {
                strategy: 'ORDER_BLOCK',
                marketRegime: obSignal.marketRegime,
                rejectionReasons: [obSignal.rejectionReason || obSignal.exactRejectionReason || obSignal.reason],
                atr: obSignal.atrValue,
                structuralRR: obSignal.riskRewardRatio
              }
            );
          }
        } else {
          obResult = {
            direction: obSignal.direction,
            score: obSignal.score,
            atr: obSignal.atrValue,
            sl: obSignal.stopLossPrice,
            tp1: obSignal.targetPrice,
            tp2: obSignal.tp2,
            tp3: obSignal.tp3,
            strategy: 'ORDER_BLOCK',
            marketRegime: `Regime: ${obSignal.marketRegime}`,
            reason: obSignal.reason,
            signalTime: obSignal.signalTime,
            structuralRR: obSignal.riskRewardRatio,
            obHigh: obSignal.obHigh,
            obLow: obSignal.obLow,
            obMidpoint: obSignal.obMidpoint,
            obFreshness: obSignal.obFreshness,
            liquidityEvent: obSignal.liquidityEvent,
            displacementValid: obSignal.displacementValid,
            structureBreakValid: obSignal.structureBreakValid,
            sizeMultiplier: obSignal.sizeMultiplier,
            qualityChecklist: obSignal.qualityChecklist,
            evalLatencyMs: obEvalMs
          };
        }
      }
      executionAnalyticsService.recordStrategyEvaluation('ORDER_BLOCK', symbol, obEvalMs, Boolean(obResult), obReject);
    }

    // Evaluate Delta Climax Reversal Strategy if active
    if (isDeltaActive && klines.length >= 35) {
      const deltaT0 = performance.now();
      const crAtrPeriod = this.settings.crAtrPeriod || 14;
      const crEmaPeriod = this.settings.crEmaBaseline || this.settings.crEmaFast || 20;
      const crVolSpikeMult = this.settings.crVolumeSpikeMultiplier || 2.2;
      const crMinWickRatio = (this.settings.crMinRejectionWickRatio !== undefined && this.settings.crMinRejectionWickRatio <= 1)
        ? this.settings.crMinRejectionWickRatio
        : (this.settings.crMinRejectionWickRatio ? this.settings.crMinRejectionWickRatio / 100 : 0.45);
      const crMinOverextension = this.settings.crMinOverextensionAtr || 1.5;
      const crStopDistanceAtr = this.settings.crMinStopDistanceAtr || 0.2;
      const crMinRR = this.settings.crMinRewardRisk || this.settings.minRRRatio || 2.5;

      const closedBars = klines;
      const closes = closedBars.map(k => k.close);
      const highs = closedBars.map(k => k.high);
      const lows = closedBars.map(k => k.low);
      const volumes = closedBars.map(k => k.volume || 0);
      const atrs = calculateATR(highs, lows, closes, crAtrPeriod);
      const emaSeries = calculateEMA(closes, crEmaPeriod);
      const volSmas = calculateSMA(volumes, 20);

      const lastIdx = closedBars.length - 1;
      const lastBar = closedBars[lastIdx];
      const curAtr = atrs[lastIdx] || lastBar.close * 0.01;
      const curEma = emaSeries[lastIdx] || lastBar.close;
      const curVolSma = volSmas[lastIdx] || 1;
      const candleRange = lastBar.high - lastBar.low;

      if (candleRange > 0 && curVolSma > 0) {
        const isVolSpike = (lastBar.volume || 0) >= curVolSma * crVolSpikeMult;
        const lowerWick = Math.min(lastBar.open, lastBar.close) - lastBar.low;
        const upperWick = lastBar.high - Math.max(lastBar.open, lastBar.close);
        const lowerWickRatio = lowerWick / candleRange;
        const upperWickRatio = upperWick / candleRange;

        // Long Climax: Price was pushed far below EMA, heavy volume, long bottom wick rejection
        if (isVolSpike && lastBar.close < curEma - (curAtr * crMinOverextension) && lowerWickRatio >= crMinWickRatio) {
          const sl = lastBar.low - (curAtr * crStopDistanceAtr);
          const tp1 = curEma;
          const tp3 = currentPrice + (Math.abs(currentPrice - sl) * crMinRR);
          deltaResult = {
            direction: 'LONG',
            score: 82,
            atr: curAtr,
            sl,
            tp1,
            tp2: (tp1 + tp3) / 2,
            tp3,
            strategy: 'DELTA_CLIMAX',
            marketRegime: 'Exhaustion Climax',
            strategyRegimeStatus: 'IN_FAVOR',
            strategyRegimeFavorable: true,
            reason: `Delta Climax Exhaustion Wick (${(lowerWickRatio * 100).toFixed(0)}% rejection wick, ${((lastBar.volume || 0)/curVolSma).toFixed(1)}x vol)`,
            signalTime: lastBar.time,
            evalLatencyMs: performance.now() - deltaT0
          };
        } else if (isVolSpike && lastBar.close > curEma + (curAtr * crMinOverextension) && upperWickRatio >= crMinWickRatio) {
          const sl = lastBar.high + (curAtr * crStopDistanceAtr);
          const tp1 = curEma;
          const tp3 = currentPrice - (Math.abs(currentPrice - sl) * crMinRR);
          deltaResult = {
            direction: 'SHORT',
            score: 82,
            atr: curAtr,
            sl,
            tp1,
            tp2: (tp1 + tp3) / 2,
            tp3,
            strategy: 'DELTA_CLIMAX',
            marketRegime: 'Exhaustion Climax',
            strategyRegimeStatus: 'IN_FAVOR',
            strategyRegimeFavorable: true,
            reason: `Delta Climax Exhaustion Wick (${(upperWickRatio * 100).toFixed(0)}% rejection wick, ${((lastBar.volume || 0)/curVolSma).toFixed(1)}x vol)`,
            signalTime: lastBar.time,
            evalLatencyMs: performance.now() - deltaT0
          };
        }
      }
      executionAnalyticsService.recordStrategyEvaluation('DELTA_CLIMAX', symbol, performance.now() - deltaT0, Boolean(deltaResult));
    }

    // Evaluate Volatility Compression Breakout (VCB) with VcbParams
    if (isVcbActive && klines.length >= 35) {
      const vcbT0 = performance.now();
      let vcbReject: string | undefined;
      try {
        const baseTf = this.settings.timeframe || '15m';
        const configuredVcbExecTf = ((this.settings as any).vcbParams?.executionTf || '5m') as string;
        const fetchedVcbKlines = configuredVcbExecTf !== baseTf
          ? await this.getKlines(symbol, configuredVcbExecTf)
          : klines;
        const vcbExecKlines = (fetchedVcbKlines && fetchedVcbKlines.length >= 60) ? fetchedVcbKlines : klines;
        const resolvedVcbExecTf = (fetchedVcbKlines && fetchedVcbKlines.length >= 60) ? configuredVcbExecTf : baseTf;

        const htfKlines = await this.getKlines(symbol, '1h');
        const btcKlines = symbol !== 'BTCUSDT' ? await this.getKlines('BTCUSDT', '1h') : [];
        const liq = this.tickerLiquidityMap.get(symbol);
        const quoteVol = liq?.quoteVolume || 50_000_000;
        const spreadBps = liq?.spreadBps || 1.8;
        const configuredVcbFeeCap = (this.settings as any).vcbParams?.maxFeeToRiskRatio;
        const globalFeeCap = (this.settings.maxFeeDragPctOf1R ?? 25) / 100;
        const rawVcbOverrides: Record<string, any> = {
          ...((this.settings as any).vcbParams || {}),
          // Always match executionTf to the exact kline array passed into evaluateVcbStrategy
          executionTf: resolvedVcbExecTf as any,
          takerFeePct: this.settings.takerFeePct ?? 0.065,
          gstOnFeePct: this.settings.gstPct ?? 18,
          maxFeeToRiskRatio: Math.max(globalFeeCap, typeof configuredVcbFeeCap === 'number' ? configuredVcbFeeCap : 0.25),
          maxSpreadBps: this.settings.layer3MaxSpreadBps ?? 15,
          minQuoteVolume24hUsd: this.settings.min24hVolume ?? 25_000_000,
          ...(this.settings.vcbCompressionLookback !== undefined ? { baseMinBars: this.settings.vcbCompressionLookback } : {}),
          ...(this.settings.vcbSlBufferAtrMult !== undefined ? { slBufferAtr: this.settings.vcbSlBufferAtrMult } : {}),
          ...(this.settings.vcbInitialTpClosePct !== undefined ? { tp1ClosePct: this.settings.vcbInitialTpClosePct } : {}),
          ...(this.settings.vcbRangeExpansionMin !== undefined ? { triggerRangeMult: this.settings.vcbRangeExpansionMin } : {}),
          ...(this.settings.vcbVolumeExpansionMin !== undefined ? { triggerVolumeMult: this.settings.vcbVolumeExpansionMin } : {}),
          ...(this.settings.vcbCloseStrengthMin !== undefined ? { triggerCloseLocation: this.settings.vcbCloseStrengthMin } : {}),
          ...(this.settings.vcbBoundaryBufferAtr !== undefined ? { breakoutBufferAtr: this.settings.vcbBoundaryBufferAtr } : {}),
        };
        const mergedVcbParams = Object.fromEntries(
          Object.entries(rawVcbOverrides).filter(([, v]) => v !== undefined && v !== null)
        );
        const vcbSignal = evaluateVcbStrategy(
          symbol,
          vcbExecKlines,
          htfKlines,
          htfKlines,
          currentPrice,
          mergedVcbParams,
          quoteVol,
          spreadBps,
          btcKlines
        );

        if (vcbSignal) {
          if (vcbSignal.finalDecision === 'EXECUTE') {
            vcbResult = {
              direction: vcbSignal.direction,
              score: vcbSignal.score,
              atr: vcbSignal.atrValue,
              sl: vcbSignal.stopLossPrice,
              tp1: vcbSignal.tp1,
              tp2: vcbSignal.tp2,
              tp3: vcbSignal.tp3,
              strategy: 'VCB',
              marketRegime: `VCB [${vcbSignal.baseInfo?.bars || 10}b Coil | ${(vcbSignal.feeToRiskRatio * 100).toFixed(0)}% Fee/R] (1:${vcbSignal.riskRewardRatio.toFixed(1)} R:R)`,
              reason: vcbSignal.reason,
              signalTime: vcbSignal.signalTime,
              structuralRR: vcbSignal.riskRewardRatio,
              evalLatencyMs: performance.now() - vcbT0
            };
          } else if (vcbSignal.rejectReason) {
            vcbReject = vcbSignal.displayStatus;
            this.logScanResult(
              symbol,
              vcbSignal.direction,
              false,
              vcbSignal.displayStatus,
              currentPrice,
              vcbSignal.stopLossPrice,
              vcbSignal.targetPrice,
              vcbSignal.score,
              {
                strategy: 'VCB',
                marketRegime: `VCB Coil (${vcbSignal.baseInfo?.bars || 8}b)`,
                rejectionReasons: [vcbSignal.displayStatus],
                atr: vcbSignal.atrValue,
                structuralRR: vcbSignal.riskRewardRatio
              }
            );
          }
        }
      } catch (err) {
        console.warn(`[AutoTrader] VCB evaluation error on ${symbol}:`, err);
      } finally {
        executionAnalyticsService.recordStrategyEvaluation('VCB', symbol, performance.now() - vcbT0, Boolean(vcbResult), vcbReject);
      }
    }

    // Evaluate 10-Gate Composite Strategy if active
    if (isCompositeActive && klines.length >= 50) {
      const emaFastPeriod = this.settings.emaFastPeriod || 9;
      const emaSlowPeriod = this.settings.emaSlowPeriod || 21;
      const emaTrendPeriod = this.settings.emaTrendPeriod || 50;
      const rsiPeriod = this.settings.rsiPeriod || 14;
      const adxPeriod = this.settings.adxPeriod || 14;
      const adxThreshold = this.settings.adxTrendThreshold || 22;
      const atrPeriod = this.settings.atrPeriod || 14;

      const rsiLongMin = this.settings.rsiLongMin ?? 50;
      const rsiLongMax = this.settings.rsiLongMax ?? 68;
      const rsiShortMin = this.settings.rsiShortMin ?? 32;
      const rsiShortMax = this.settings.rsiShortMax ?? 50;

      const tp1Mult = this.settings.tp1AtrMultiple ?? 1.5;
      const tp2Mult = this.settings.tp2AtrMultiple ?? 2.2;
      const slMult = this.settings.slAtrMultiple ?? 1.5;

      const closedBars = klines;
      const closes = closedBars.map(k => k.close);
      const highs = closedBars.map(k => k.high);
      const lows = closedBars.map(k => k.low);
      const emaFasts = calculateEMA(closes, emaFastPeriod);
      const emaSlows = calculateEMA(closes, emaSlowPeriod);
      const emaTrends = calculateEMA(closes, emaTrendPeriod);
      const rsis = calculateRSI(closes, rsiPeriod);
      const adxRes = calculateADX(highs, lows, closes, adxPeriod);
      const atrs = calculateATR(highs, lows, closes, atrPeriod);

      const lastIdx = closedBars.length - 1;
      const lastBar = closedBars[lastIdx];
      const curAtr = atrs[lastIdx] || lastBar.close * 0.01;
      const curRsi = rsis[lastIdx] || 50;
      const curAdx = adxRes.adx[lastIdx] || 15;

      const isBullStack = emaFasts[lastIdx] > emaSlows[lastIdx] && emaSlows[lastIdx] > emaTrends[lastIdx] && lastBar.close > emaFasts[lastIdx];
      const isBearStack = emaFasts[lastIdx] < emaSlows[lastIdx] && emaSlows[lastIdx] < emaTrends[lastIdx] && lastBar.close < emaFasts[lastIdx];

      if (isBullStack && curAdx >= adxThreshold && curRsi >= rsiLongMin && curRsi <= rsiLongMax) {
        const recentLow = Math.min(...lows.slice(-4));
        const structuralSl = recentLow - (curAtr * 0.15);
        const slDist = currentPrice - structuralSl;
        let sl = structuralSl;
        if (slDist < currentPrice * 0.004) sl = currentPrice * 0.996;
        else if (slDist > currentPrice * 0.018) sl = currentPrice * 0.982;
        const risk = Math.abs(currentPrice - sl);
        compositeResult = {
          direction: 'LONG',
          score: 80,
          atr: curAtr,
          sl,
          tp1: currentPrice + risk * tp1Mult,
          tp2: currentPrice + risk * tp2Mult,
          tp3: currentPrice + risk * (tp2Mult * 1.35),
          strategy: 'BINANCE_COMPOSITE',
          marketRegime: 'Trend Alignment',
          strategyRegimeStatus: 'IN_FAVOR',
          strategyRegimeFavorable: true,
          reason: `Composite 10-Gate Bullish Alignment (EMA Ribbon ${emaFastPeriod}>${emaSlowPeriod}>${emaTrendPeriod}, ADX ${curAdx.toFixed(0)}, RSI ${curRsi.toFixed(0)})`,
          signalTime: lastBar.time
        };
      } else if (isBearStack && curAdx >= adxThreshold && curRsi <= rsiShortMax && curRsi >= rsiShortMin) {
        const recentHigh = Math.max(...highs.slice(-4));
        const structuralSl = recentHigh + (curAtr * 0.15);
        const slDist = structuralSl - currentPrice;
        let sl = structuralSl;
        if (slDist < currentPrice * 0.004) sl = currentPrice * 1.004;
        else if (slDist > currentPrice * 0.018) sl = currentPrice * 1.018;
        const risk = Math.abs(currentPrice - sl);
        compositeResult = {
          direction: 'SHORT',
          score: 80,
          atr: curAtr,
          sl,
          tp1: currentPrice - risk * tp1Mult,
          tp2: currentPrice - risk * tp2Mult,
          tp3: currentPrice - risk * (tp2Mult * 1.35),
          strategy: 'BINANCE_COMPOSITE',
          marketRegime: 'Trend Alignment',
          strategyRegimeStatus: 'IN_FAVOR',
          strategyRegimeFavorable: true,
          reason: `Composite 10-Gate Bearish Alignment (EMA Ribbon ${emaFastPeriod}<${emaSlowPeriod}<${emaTrendPeriod}, ADX ${curAdx.toFixed(0)}, RSI ${curRsi.toFixed(0)})`,
          signalTime: lastBar.time
        };
      }
    }

    // Evaluate Range Regime V1 Strategy if active
    if (isRangeRegimeActive && klines.length >= 35) {
      const rangeT0 = performance.now();
      let rangeReject: string | undefined;
      try {
        const rangeParams = (this.settings as any).rangeRegimeParams || {};
        const dirTF = rangeParams.directionTF || '1H';
        const execTF = rangeParams.executionTF || '15m';

        const rawDirKlines = await this.getKlines(symbol, dirTF);
        const dirKlines = dropFormingCandle(rawDirKlines, dirTF);
        const dirCandles = dirKlines.map(k => ({
          time: k.time || k.openTime || 0,
          open: k.open,
          high: k.high,
          low: k.low,
          close: k.close,
          volume: k.volume || 0
        }));

        const rawExecKlines = execTF.toLowerCase() === (this.settings.timeframe || '15m').toLowerCase() ? klines : await this.getKlines(symbol, execTF);
        const execKlines = dropFormingCandle(rawExecKlines, execTF);
        const execCandles = execKlines.map(k => ({
          time: k.time || k.openTime || 0,
          open: k.open,
          high: k.high,
          low: k.low,
          close: k.close,
          volume: k.volume || 0
        }));

        // Compute daily levels (PDH, PDL) and execution VWAP for confluence
        const recent24hDir = dirCandles.slice(-24);
        const pdh = recent24hDir.length > 0 ? Math.max(...recent24hDir.map(c => c.high)) : undefined;
        const pdl = recent24hDir.length > 0 ? Math.min(...recent24hDir.map(c => c.low)) : undefined;

        let cumVol = 0;
        let cumVolPrice = 0;
        for (const c of execCandles.slice(-96)) {
          const typical = (c.high + c.low + c.close) / 3;
          cumVol += c.volume;
          cumVolPrice += typical * c.volume;
        }
        const vwap = cumVol > 0 ? cumVolPrice / cumVol : undefined;

        const mergedRangeParams = {
          ...RANGE_REGIME_DEFAULTS,
          ...rangeParams,
          rangeRequireTwoCandle: this.settings.rangeRequireTwoCandle,
          takerFeePct: this.settings.takerFeePct,
          gstPct: this.settings.gstPct,
          slippageBps: this.settings.slippageBps
        };

        const rangeSig = evaluateRangeRegime(
          symbol,
          dirCandles,
          execCandles,
          mergedRangeParams,
          { pdh, pdl, vwap }
        );

        if (rangeSig) {
          if (rangeSig.finalDecision === 'EXECUTE') {
            const macro = await this.getGlobalRegime();
            const allowedRangeRegimes = ['RANGING', 'RANGE', 'COMPRESSION', 'TRANSITION', 'CHOPPY'];
            const isRegimeFavorable = allowedRangeRegimes.includes(macro.regime);

            const highs = execCandles.map(k => k.high);
            const lows = execCandles.map(k => k.low);
            const closes = execCandles.map(k => k.close);
            const adxRes = calculateADX(highs, lows, closes, 14);
            const coinAdx = adxRes.adx && adxRes.adx.length > 0 ? adxRes.adx[adxRes.adx.length - 1] : 0;

            let coinEr = 0;
            if (closes.length >= 21) {
              const period = 20;
              const netChange = Math.abs(closes[closes.length - 1] - closes[closes.length - 1 - period]);
              let totalPath = 0;
              for (let i = closes.length - period; i < closes.length; i++) {
                totalPath += Math.abs(closes[i] - closes[i - 1]);
              }
              coinEr = totalPath > 0 ? netChange / totalPath : 0;
            }

            const maxAdxLimit = Number.isFinite(Number(mergedRangeParams.adxHardMax)) ? Number(mergedRangeParams.adxHardMax) : 30;
            const isMacroTrending = ['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT_UP', 'BREAKOUT_DOWN', 'PANIC'].includes(macro.regime) || (macro.regime !== 'RANGING' && (macro.adx ?? 0) > maxAdxLimit);
            const isCoinTrending = (coinAdx > 25 && coinEr > 0.28);
            const isDirectionalConflict = (rangeSig.direction === 'LONG' && macro.regime === 'BREAKOUT_DOWN') ||
                                          (rangeSig.direction === 'SHORT' && macro.regime === 'BREAKOUT_UP');

            const macroGateMode = rangeParams.rangeMacroGate || this.settings.rangeMacroGate || 'ADX_ONLY';
            let regimeGateFailed = false;
            let regimeGateReason = '';
            // Advisory check for Range Regime: allowed regimes RANGING, TRANSITION, COMPRESSION, CHOPPY do not fail gate
            if (macroGateMode === 'STRICT') {
              if ((!isRegimeFavorable || isMacroTrending || isCoinTrending || isDirectionalConflict) && !allowedRangeRegimes.includes(macro.regime)) {
                regimeGateFailed = true;
                regimeGateReason = !isRegimeFavorable
                  ? `Regime Filter: Range Regime requires RANGING/COMPRESSION (Macro: ${macro.regime})`
                  : (isMacroTrending || isCoinTrending)
                  ? `Regime Filter: Strongly trending market (Coin ADX: ${coinAdx.toFixed(1)}, ER: ${coinEr.toFixed(2)}, Macro: ${macro.regime})`
                  : `Regime Filter: Directional conflict with macro breakout (${macro.regime})`;
              }
            } else if (macroGateMode === 'ADX_ONLY') {
              const isMacroTrendingAdx = ['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT_UP', 'BREAKOUT_DOWN'].includes(macro.regime) && (macro.adx ?? 0) > maxAdxLimit;
              if ((coinAdx > maxAdxLimit || isMacroTrendingAdx) && !allowedRangeRegimes.includes(macro.regime)) {
                regimeGateFailed = true;
                regimeGateReason = coinAdx > maxAdxLimit
                  ? `Regime Filter (ADX Only): Coin strongly trending (Coin ADX: ${coinAdx.toFixed(1)} > ${maxAdxLimit})`
                  : `Regime Filter (ADX Only): Macro strongly trending (Macro ADX: ${(macro.adx ?? 0).toFixed(1)} > ${maxAdxLimit}, Regime: ${macro.regime})`;
              }
            } // 'OFF' skips

            const isGradeBBlocked = rangeSig.grade === 'GRADE_B' && (
              mergedRangeParams.allowGradeB === false ||
              mergedRangeParams.enableGradeB === false ||
              mergedRangeParams.allowGradeBSetups === false
            );
            const isS3Blocked = rangeSig.setupType === 'S3_BAND_SNAPBACK' && mergedRangeParams.enableBandSnapback === false;

            if (regimeGateFailed || isGradeBBlocked || isS3Blocked) {
              const blockReason = regimeGateFailed
                ? regimeGateReason
                : isS3Blocked
                ? 'Range Regime V1: S3 Band snap-back setups are turned off'
                : `Range Regime V1: Grade B setups are turned off (setup: ${rangeSig.setupType}, Grade A required)`;
              rangeReject = blockReason;
              executionAnalyticsService.recordGateBlock('RANGE_REGIME_V1', symbol, rangeSig.direction, blockReason, rangeSig.score);

              this.logScanResult(
                symbol,
                rangeSig.direction,
                false,
                blockReason,
                currentPrice,
                rangeSig.stopLossPrice,
                rangeSig.tp1,
                rangeSig.score,
                {
                  strategy: 'RANGE_REGIME_V1',
                  rejectionReasons: [blockReason],
                  marketRegime: `Range Regime V1 [${macro.regime}] (${rangeSig.setupType} | ${rangeSig.grade})`,
                  stage: 'GATE'
                }
              );
            } else {
              const scaledScore = rangeSig.grade === 'GRADE_A'
                ? Math.max(88, rangeSig.score)
                : Math.max(80, rangeSig.score);
              rangeRegimeResult = {
                direction: rangeSig.direction,
                score: scaledScore,
                atr: rangeSig.atrExec,
                sl: rangeSig.stopLossPrice,
                tp1: rangeSig.tp1,
                tp2: rangeSig.tp2,
                tp3: rangeSig.tp3 || rangeSig.tp2,
                strategy: 'RANGE_REGIME_V1',
                marketRegime: `Range Regime V1 (${rangeSig.setupType} | ${rangeSig.grade.replace('_', ' ')})`,
                strategyRegimeStatus: 'IN_FAVOR',
                strategyRegimeFavorable: true,
                reason: `${rangeSig.reason}`,
                signalTime: rangeSig.signalTime,
                structuralRR: rangeSig.netBlendedR,
                sizeMultiplier: rangeSig.sizeMultiplier,
                evalLatencyMs: performance.now() - rangeT0
              };
            }
          } else if (rangeSig.rejectCode) {
            rangeReject = rangeSig.rejectReason || rangeSig.displayStatus;
            this.logScanResult(
              symbol,
              rangeSig.direction,
              false,
              `Range Regime V1: ${rangeSig.rejectReason || rangeSig.displayStatus}`,
              currentPrice,
              rangeSig.stopLossPrice,
              rangeSig.targetPrice,
              rangeSig.score,
              {
                strategy: 'RANGE_REGIME_V1',
                marketRegime: 'RANGE',
                stage: 'STRATEGY',
                rejectionReasons: [rangeSig.rejectReason || rangeSig.displayStatus],
                atr: rangeSig.atrExec,
                structuralRR: rangeSig.netBlendedR
              }
            );
          }
        }
      } catch (err) {
        console.warn(`Error evaluating Range Regime V1 on ${symbol}:`, err);
      } finally {
        executionAnalyticsService.recordStrategyEvaluation('RANGE_REGIME_V1', symbol, performance.now() - rangeT0, Boolean(rangeRegimeResult), rangeReject);
      }
    }

    // Collect all valid triggered candidates
    const candidateSignals: any[] = [];
    if (obResult) candidateSignals.push(obResult);
    if (scalperResult) candidateSignals.push(scalperResult);
    if (coilResult) candidateSignals.push(coilResult);
    if (tpResult) candidateSignals.push(tpResult);
    if (lsrResult) candidateSignals.push(lsrResult);
    if (smcResult) candidateSignals.push(smcResult);
    if (deltaResult) candidateSignals.push(deltaResult);
    if (vcbResult) candidateSignals.push(vcbResult);
    if (compositeResult) candidateSignals.push(compositeResult);
    if (rangeRegimeResult) candidateSignals.push(rangeRegimeResult);

    if (candidateSignals.length === 0) return null;

    // Multi-Strategy Resolution & Confluence Synergy
    // 1. Prefer high-edge specialist strategies over generic fallback when scores are close
    const specialistCandidates = candidateSignals.filter(c => c.strategy !== 'BINANCE_COMPOSITE');
    const selectionPool = specialistCandidates.length > 0 ? specialistCandidates : candidateSignals;
    let winningSignal = selectionPool.reduce((best, cur) => cur.score > best.score ? cur : best, selectionPool[0]);

    // 2. Check candidates sharing the winning signal's direction for confluence synergy
    const sameDirectionCandidates = candidateSignals.filter(c => c.direction === winningSignal.direction);

    // Apply Confluence Synergy Boost only when 2 or more active strategies agree on the same direction
    // and multiStrategyMode is not configured to 'BEST_SIGNAL'
    if (sameDirectionCandidates.length >= 2 && this.settings.multiStrategyMode !== 'BEST_SIGNAL') {
      const agreeingStrats = Array.from(new Set(sameDirectionCandidates.map(c => c.strategy)));
      const boostedScore = Math.min(98, winningSignal.score + 12); // Synergy boost +12 pts
      return {
        ...winningSignal,
        score: boostedScore,
        isMultiConfluence: true,
        confluenceCount: agreeingStrats.length,
        matchedStrategies: agreeingStrats,
        reason: `⚡ Multi-Strategy Confluence [${agreeingStrats.join(' + ')}]: ${winningSignal.reason}`
      };
    }

    return {
      ...winningSignal,
      matchedStrategies: [winningSignal.strategy]
    };
  }
}

export const autoTrader = new AutoTrader();
oms.onTradeClosed = (pnl: number, pos?: any, exitReason?: string) => {
  autoTrader.updateDemoBalance(pnl);
  if (pos) {
    autoTrader.handleTradeClosed(pos, exitReason || 'CLOSE', pnl);
  }
};
oms.isEngineActive = () => autoTrader.isEngineActive();
oms.getSettings = () => autoTrader.getSettings();
oms.getEffectiveAccountEquity = () => autoTrader.getEffectiveAccountEquity();
