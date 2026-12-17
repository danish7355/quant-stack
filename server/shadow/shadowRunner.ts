/**
 * Phase 3C: Isolated Prospective Shadow Validation Runner
 *
 * STRICT PAPER-ONLY ISOLATION GUARANTEE:
 * - Zero imports of OMS, ExecutionAdapter, AutoTrader, PositionMonitor, RiskManager, CoinDcxSimulator, or Firebase.
 * - Zero exchange order-placement capability.
 * - Runs completely independent ShadowPortfolioEngine instances for:
 *     1. C6_SHADOW (Candidate)
 *     2. C8_SHADOW (Candidate)
 *     3. BASELINE_1H_PROD (Reference Baseline)
 *     4. OBS_REGIME_COIL_COMP (Experimental Observation Only)
 *     5. OBS_REGIME_RANGE_V1 (Experimental Observation Only)
 * - Uses strictly read-only public Binance Futures REST klines + L2 depth + premiumIndex,
 *   plus read-only live price tick updates from priceStream for open-position unrealized R visibility.
 */

import {
  ALL_SHADOW_PORTFOLIO_IDS,
  FROZEN_PHASE3B_STRATEGY_SETTINGS,
  SHADOW_PORTFOLIO_CONFIGS,
  SHADOW_UNIVERSE_SYMBOLS,
  type ShadowPortfolioId,
} from '../../src/shadow/shadowConfigs';
import {
  ShadowPortfolioEngine,
  type ShadowSignalRecord,
  type ShadowTradeRecord,
} from '../../src/shadow/shadowEngine';
import {
  type CrossCandidateOverlapReport,
  type ShadowPortfolioReport,
  buildShadowPortfolioReport,
  computeCrossCandidateOverlap,
} from '../../src/shadow/shadowAnalytics';
import {
  buildTimeframeContext,
  fetchLiveClosedKlines,
  fetchOrderBookTelemetry,
} from '../../src/shadow/marketDataTelemetry';
import { computeCausalRegimeSnapshot, sliceClosedCandles, toSec } from '../../src/backtest/adapters';
import {
  IsolatedShadowStorage,
  type LiveMarketTelemetryState,
  type LiveSymbolTelemetrySnapshot,
  shadowStorage,
} from './shadowStorage';
import { priceStream } from '../services/PriceStream';

const HOUR_MS = 3_600_000;
const MAX_SIGNALS_IN_MEMORY = 200;
const MAX_TRADES_IN_MEMORY = 500;

export interface ShadowSystemSummary {
  executionMode: 'SHADOW_PAPER_ONLY';
  isRunning: boolean;
  isScanning: boolean;
  lastCycleAtIso: string | null;
  lastCycleDurationMs: number | null;
  lastError: string | null;
  universeSymbols: string[];
  macroAnchorSymbol: 'BTCUSDT';
  isolationGuarantee: string;
  liveTelemetry: LiveMarketTelemetryState | null;
  overlapDiagnostics: CrossCandidateOverlapReport;
  portfolios: Record<ShadowPortfolioId, ShadowPortfolioReport>;
}

export class ShadowValidationRunner {
  private readonly storage: IsolatedShadowStorage;
  private readonly engines = new Map<ShadowPortfolioId, ShadowPortfolioEngine>();
  private readonly signalsCache = new Map<ShadowPortfolioId, ShadowSignalRecord[]>();
  private readonly tradesCache = new Map<ShadowPortfolioId, ShadowTradeRecord[]>();

  private pollTimer: NodeJS.Timeout | null = null;
  private unsubscribePriceStream: (() => void) | null = null;
  private isRunning = false;
  private isScanning = false;
  private lastCycleAtIso: string | null = null;
  private lastCycleDurationMs: number | null = null;
  private lastError: string | null = null;
  private liveTelemetry: LiveMarketTelemetryState | null = null;
  private lastEvaluatedHourBucket = 0;

  constructor(storage: IsolatedShadowStorage = shadowStorage) {
    this.storage = storage;
    this.hydrateAllPortfolios();
  }

  private hydrateAllPortfolios(): void {
    for (const id of ALL_SHADOW_PORTFOLIO_IDS) {
      const cfg = SHADOW_PORTFOLIO_CONFIGS[id];
      const savedState = this.storage.loadState(id);
      const engine = new ShadowPortfolioEngine(cfg, savedState ?? undefined);
      this.engines.set(id, engine);
      const sigs = this.storage.loadSignals(id);
      this.signalsCache.set(id, sigs.length > MAX_SIGNALS_IN_MEMORY ? sigs.slice(-MAX_SIGNALS_IN_MEMORY) : sigs);
      const trds = this.storage.loadTrades(id);
      this.tradesCache.set(id, trds.length > MAX_TRADES_IN_MEMORY ? trds.slice(-MAX_TRADES_IN_MEMORY) : trds);
      if (!savedState) {
        this.storage.saveState(id, engine.state);
      }
    }
    this.liveTelemetry = this.storage.loadLiveTelemetry();
  }

  public start(): void {
    if (this.isRunning) return;
    this.isRunning = true;

    // Read-only live tick subscription for open shadow position unrealized R display
    this.unsubscribePriceStream = priceStream.subscribe(priceMap => {
      for (const engine of this.engines.values()) {
        for (const sym of SHADOW_UNIVERSE_SYMBOLS) {
          const px = priceMap.get(sym);
          if (px !== undefined && px > 0) {
            engine.updateLiveMarkPrice(sym, px);
          }
        }
      }
    });

    // Immediate non-blocking live bootstrap scan
    this.runEvaluationCycle().catch(err => {
      this.lastError = err?.message || String(err);
      console.warn('[ShadowValidationRunner] Initial live cycle notice:', this.lastError);
    });

    // Check every 60s, but only run full REST kline/orderbook evaluation when a new 1H bar has closed
    this.pollTimer = setInterval(() => {
      const currentHourBucket = Math.floor((Date.now() - 15_000) / HOUR_MS);
      if (this.lastEvaluatedHourBucket > 0 && currentHourBucket <= this.lastEvaluatedHourBucket) {
        return;
      }
      this.runEvaluationCycle().catch(err => {
        this.lastError = err?.message || String(err);
        console.warn('[ShadowValidationRunner] Periodic cycle notice:', this.lastError);
      });
    }, 60_000);
  }

  public stop(): void {
    this.isRunning = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.unsubscribePriceStream) {
      this.unsubscribePriceStream();
      this.unsubscribePriceStream = null;
    }
  }

  /**
   * Executes one read-only live market data scan across BTCUSDT + the 8 universe symbols
   * and feeds newly closed prospective 1H bars into each strictly independent shadow engine.
   */
  public async runEvaluationCycle(): Promise<ShadowSystemSummary> {
    if (this.isScanning) {
      return this.getSummary();
    }
    this.isScanning = true;
    const t0 = Date.now();
    this.lastError = null;

    try {
      // 1. Fetch BTCUSDT macro anchor candles (1H, 4H, 1D) — strictly closed bars
      const [btc1hRes, btc4hRes, btc1dRes] = await Promise.all([
        fetchLiveClosedKlines('BTCUSDT', '1h', 300),
        fetchLiveClosedKlines('BTCUSDT', '4h', 260),
        fetchLiveClosedKlines('BTCUSDT', '1d', 200),
      ]);

      const btc1h = btc1hRes.closedCandles;
      const btc4h = btc4hRes.closedCandles;
      const btc1d = btc1dRes.closedCandles;

      const btcMacroProd = computeCausalRegimeSnapshot(
        btc4h.slice(-120),
        FROZEN_PHASE3B_STRATEGY_SETTINGS,
        'PRODUCTION_EXACT'
      );
      const btcMacroExp = computeCausalRegimeSnapshot(
        btc4h.slice(-120),
        FROZEN_PHASE3B_STRATEGY_SETTINGS,
        'EXPERIMENTAL_RANGE_FIX'
      );

      const symbolTelemetryMap: Record<string, LiveSymbolTelemetrySnapshot> = {};

      // 2. Process each universe symbol sequentially with gentle pacing to stay well below Binance public rate limits
      for (const symbol of SHADOW_UNIVERSE_SYMBOLS) {
        const [k1h, k4h, k1d, bookSnap] = await Promise.all([
          fetchLiveClosedKlines(symbol, '1h', 300),
          fetchLiveClosedKlines(symbol, '4h', 260),
          fetchLiveClosedKlines(symbol, '1d', 200),
          fetchOrderBookTelemetry(symbol, 'LONG', 'ENTRY', 1000),
        ]);

        const closed1h = k1h.closedCandles;
        const closed4h = k4h.closedCandles;
        const closed1d = k1d.closedCandles;
        const latest1h = closed1h[closed1h.length - 1];

        if (latest1h) {
          const latestCloseMs = toSec(latest1h.time) * 1000 + HOUR_MS;
          const htf4hCausal = sliceClosedCandles(closed4h, latestCloseMs, '4h', 260);
          const htf1dCausal = sliceClosedCandles(closed1d, latestCloseMs, '1d', 200);
          const coinRegProd = computeCausalRegimeSnapshot(
            closed1h.slice(-120),
            FROZEN_PHASE3B_STRATEGY_SETTINGS,
            'PRODUCTION_EXACT'
          );
          const coinRegExp = computeCausalRegimeSnapshot(
            closed1h.slice(-120),
            FROZEN_PHASE3B_STRATEGY_SETTINGS,
            'EXPERIMENTAL_RANGE_FIX'
          );

          symbolTelemetryMap[symbol] = {
            symbol,
            capturedAtIso: new Date().toISOString(),
            lastClosed1hBarTimeSec: toSec(latest1h.time),
            lastClosed1hClose: latest1h.close,
            forming1hOpen: k1h.formingBarOpen,
            coinRegimeProdExact: coinRegProd.regime,
            coinRegimeExpRangeFix: coinRegExp.regime,
            mtfContext: {
              tf1h: buildTimeframeContext('1h', closed1h),
              tf4h: buildTimeframeContext('4h', htf4hCausal),
              tf1d: buildTimeframeContext('1d', htf1dCausal),
            },
            orderBook: bookSnap,
          };

          // 3. Feed strictly prospective closed bar(s) independently into every isolated shadow portfolio
          for (const portfolioId of ALL_SHADOW_PORTFOLIO_IDS) {
            const engine = this.engines.get(portfolioId)!;
            const prevTime = engine.state.lastProcessedBarTimeBySymbol[symbol] ?? 0;
            const prospectiveStartSec = Math.floor(new Date(engine.state.prospectiveStartIso).getTime() / 1000);

            // Identify indices of newly closed bars strictly in the prospective observation window.
            // On very first run (prevTime === 0), evaluate ONLY the single latest live closed 1H bar
            // so we never backfill historical bars as prospective trades.
            const targetIndices: number[] = [];
            if (prevTime === 0) {
              targetIndices.push(closed1h.length - 1);
            } else {
              for (let idx = 0; idx < closed1h.length; idx++) {
                const bt = toSec(closed1h[idx].time);
                const closeSec = bt + 3600;
                if (bt > prevTime && closeSec >= prospectiveStartSec - 3600) {
                  targetIndices.push(idx);
                }
              }
            }

            const newSignals: ShadowSignalRecord[] = [];
            const newTrades: ShadowTradeRecord[] = [];

            for (const idx of targetIndices) {
              const isLatestBar = idx === closed1h.length - 1;
              const events = engine.processClosedBar({
                symbol,
                execCandlesUpToCur: closed1h.slice(0, idx + 1),
                htf4hCandles: closed4h,
                htf1dCandles: closed1d,
                btcExecCandles: btc1h,
                btc4hCandles: btc4h,
                btc1dCandles: btc1d,
                formingNextBarOpen: isLatestBar ? k1h.formingBarOpen : closed1h[idx + 1]?.open ?? null,
                orderBookSnapshot: isLatestBar ? bookSnap : null,
                allowNewSignals: true,
              });
              if (events.signals.length > 0) newSignals.push(...events.signals);
              if (events.closedTrades.length > 0) newTrades.push(...events.closedTrades);
            }

            if (newSignals.length > 0) {
              this.storage.appendSignals(portfolioId, newSignals);
              const cache = this.signalsCache.get(portfolioId) || [];
              cache.push(...newSignals);
              this.signalsCache.set(
                portfolioId,
                cache.length > MAX_SIGNALS_IN_MEMORY ? cache.slice(-MAX_SIGNALS_IN_MEMORY) : cache
              );
            }
            if (newTrades.length > 0) {
              this.storage.appendTrades(portfolioId, newTrades);
              const cache = this.tradesCache.get(portfolioId) || [];
              cache.push(...newTrades);
              this.tradesCache.set(
                portfolioId,
                cache.length > MAX_TRADES_IN_MEMORY ? cache.slice(-MAX_TRADES_IN_MEMORY) : cache
              );
            }
            if (targetIndices.length > 0) {
              this.storage.saveState(portfolioId, engine.state);
            }
          }
        }
      }

      this.liveTelemetry = {
        updatedAtIso: new Date().toISOString(),
        btcMacroRegimeProdExact: btcMacroProd.regime,
        btcMacroRegimeExpRangeFix: btcMacroExp.regime,
        btcMacroColor: btcMacroExp.macroColor,
        symbols: symbolTelemetryMap,
      };
      this.storage.saveLiveTelemetry(this.liveTelemetry);
      this.lastCycleAtIso = new Date().toISOString();
      this.lastCycleDurationMs = Date.now() - t0;
      this.lastEvaluatedHourBucket = Math.floor((Date.now() - 15_000) / HOUR_MS);
    } catch (err: any) {
      this.lastError = err?.message || String(err);
      throw err;
    } finally {
      this.isScanning = false;
    }

    return this.getSummary();
  }

  public getPortfolioReport(id: ShadowPortfolioId): ShadowPortfolioReport {
    const engine = this.engines.get(id);
    if (!engine) {
      throw new Error(`Unknown shadow portfolio id: ${id}`);
    }
    return buildShadowPortfolioReport({
      configId: id,
      state: engine.state,
      signals: this.signalsCache.get(id) || [],
      trades: this.tradesCache.get(id) || [],
    });
  }

  public getSummary(): ShadowSystemSummary {
    const portfolios = {} as Record<ShadowPortfolioId, ShadowPortfolioReport>;
    for (const id of ALL_SHADOW_PORTFOLIO_IDS) {
      portfolios[id] = this.getPortfolioReport(id);
    }
    const overlapDiagnostics = computeCrossCandidateOverlap(
      this.tradesCache.get('C6_SHADOW') || [],
      this.tradesCache.get('C8_SHADOW') || [],
      this.signalsCache.get('C6_SHADOW') || [],
      this.signalsCache.get('C8_SHADOW') || []
    );

    return {
      executionMode: 'SHADOW_PAPER_ONLY',
      isRunning: this.isRunning,
      isScanning: this.isScanning,
      lastCycleAtIso: this.lastCycleAtIso,
      lastCycleDurationMs: this.lastCycleDurationMs,
      lastError: this.lastError,
      universeSymbols: [...SHADOW_UNIVERSE_SYMBOLS],
      macroAnchorSymbol: 'BTCUSDT',
      isolationGuarantee:
        'Strictly paper-only shadow validation. Zero imports of OMS, ExecutionAdapter, AutoTrader, PositionMonitor, RiskManager, or live settings. Zero exchange order placement possible.',
      liveTelemetry: this.liveTelemetry,
      overlapDiagnostics,
      portfolios,
    };
  }
}

export const shadowValidationRunner = new ShadowValidationRunner();
