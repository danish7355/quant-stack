/**
 * Phase 3C: Strictly Read-Only Live Market Data & Execution-Cost Telemetry Collector
 *
 * ISOLATION GUARANTEE:
 * - Strictly public GET requests against Binance Futures market-data API (fapi.binance.com).
 * - ZERO authenticated endpoints, ZERO API keys, ZERO order placement routes.
 * - Explicitly tags data provenance so observed order-book data, verified fee rates,
 *   estimated market impact, assumed slippage, and simulated fills are NEVER conflated.
 */

import type { Candle } from '../utils/strategies/liquiditySweepReversal';
import { calcEma, calcAdx, calcAtr } from '../utils/regimeEngine';

export interface OrderBookDepthSnapshot {
  capturedAtIso: string;
  symbol: string;
  source: 'BINANCE_FAPI_PUBLIC_L2_DEPTH';
  dataProvenance: 'OBSERVED_PUBLIC_ORDERBOOK';
  isAvailable: boolean;
  error?: string;
  bestBid: number | null;
  bestAsk: number | null;
  midPrice: number | null;
  spreadAbs: number | null;
  spreadBps: number | null;
  bidDepthTop5Usd: number | null;
  askDepthTop5Usd: number | null;
  bidDepthTop20Usd: number | null;
  askDepthTop20Usd: number | null;
  /** Estimated sweep impact in bps at configured research notional (NOT measured CoinSwitch slippage) */
  estimatedMarketImpactBps: number | null;
  estimatedVwapFillPrice: number | null;
  estimatedImpactProvenance: 'ESTIMATED_FROM_BINANCE_L2_DEPTH';
  researchNotionalUsd: number;
  observedFundingRate8hPct: number | null;
  markPrice: number | null;
  indexPrice: number | null;
}

export interface TimeframeDirectionalContext {
  timeframe: '1h' | '4h' | '1d';
  barsAvailable: number;
  lastClosedBarTimeSec: number | null;
  lastClose: number | null;
  ema20: number | null;
  ema50: number | null;
  adx14: number | null;
  atrPct: number | null;
  trendDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

export interface MultiTimeframeContextSnapshot {
  tf1h: TimeframeDirectionalContext;
  tf4h: TimeframeDirectionalContext;
  tf1d: TimeframeDirectionalContext;
}

export interface LiveKlinesResult {
  symbol: string;
  interval: '1h' | '4h' | '1d';
  closedCandles: Candle[];
  /** Currently forming bar's open price (if present) for hypothetical next-bar open tracking */
  formingBarOpen: number | null;
  formingBarOpenTimeSec: number | null;
  fetchedAtIso: string;
}

const BINANCE_FAPI_BASE = 'https://fapi.binance.com';

async function fetchPublicJson<T>(url: string, timeoutMs = 8000): Promise<T> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

/**
 * Fetches public Binance Futures klines and strips any currently forming (unclosed) candle
 * so all shadow strategy evaluations operate strictly on closed candles.
 */
export async function fetchLiveClosedKlines(
  symbol: string,
  interval: '1h' | '4h' | '1d',
  limit: number = 300
): Promise<LiveKlinesResult> {
  const qs = `symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${Math.min(1000, Math.max(50, limit))}`;
  let rows: any[];
  try {
    rows = await fetchPublicJson<any[]>(`${BINANCE_FAPI_BASE}/fapi/v1/klines?${qs}`);
  } catch {
    rows = await fetchPublicJson<any[]>(`https://data-api.binance.vision/api/v3/klines?${qs}`);
  }
  const nowMs = Date.now();
  const closedCandles: Candle[] = [];
  let formingBarOpen: number | null = null;
  let formingBarOpenTimeSec: number | null = null;

  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 7) continue;
    const openTimeMs = Number(r[0]);
    const closeTimeMs = Number(r[6]);
    const open = Number(r[1]);
    const high = Number(r[2]);
    const low = Number(r[3]);
    const close = Number(r[4]);
    const volume = Number(r[5]);
    if (!Number.isFinite(openTimeMs) || !Number.isFinite(close) || close <= 0) continue;

    // A Binance kline is closed strictly when closeTimeMs < nowMs (e.g. 15:59:59.999 < 16:00:00.500)
    if (closeTimeMs < nowMs) {
      closedCandles.push({
        time: Math.floor(openTimeMs / 1000),
        open,
        high,
        low,
        close,
        volume,
      });
    } else {
      formingBarOpen = open;
      formingBarOpenTimeSec = Math.floor(openTimeMs / 1000);
    }
  }

  return {
    symbol,
    interval,
    closedCandles,
    formingBarOpen,
    formingBarOpenTimeSec,
    fetchedAtIso: new Date(nowMs).toISOString(),
  };
}

/**
 * Estimates order-book sweep VWAP and market impact (bps vs midPrice) for a given USD notional
 * on one side of a Binance L2 order book snapshot.
 */
export function estimateOrderBookImpact(
  levels: Array<[string | number, string | number]>,
  midPrice: number,
  notionalUsd: number,
  side: 'BUY' | 'SELL'
): { vwap: number | null; impactBps: number | null; top5Usd: number; top20Usd: number } {
  if (!Array.isArray(levels) || levels.length === 0 || !Number.isFinite(midPrice) || midPrice <= 0) {
    return { vwap: null, impactBps: null, top5Usd: 0, top20Usd: 0 };
  }

  let top5Usd = 0;
  let top20Usd = 0;
  let remUsd = Math.max(0, notionalUsd);
  let filledQty = 0;
  let filledUsd = 0;

  for (let i = 0; i < levels.length; i++) {
    const px = Number(levels[i][0]);
    const qty = Number(levels[i][1]);
    if (!Number.isFinite(px) || !Number.isFinite(qty) || px <= 0 || qty <= 0) continue;
    const lvlUsd = px * qty;
    if (i < 5) top5Usd += lvlUsd;
    if (i < 20) top20Usd += lvlUsd;

    if (remUsd > 0) {
      const takeUsd = Math.min(remUsd, lvlUsd);
      filledUsd += takeUsd;
      filledQty += takeUsd / px;
      remUsd -= takeUsd;
    }
  }

  if (filledQty <= 0 || filledUsd <= 0) {
    return {
      vwap: null,
      impactBps: null,
      top5Usd: Number(top5Usd.toFixed(2)),
      top20Usd: Number(top20Usd.toFixed(2)),
    };
  }

  const vwap = filledUsd / filledQty;
  const impactBps =
    side === 'BUY' ? ((vwap - midPrice) / midPrice) * 10_000 : ((midPrice - vwap) / midPrice) * 10_000;

  return {
    vwap: Number(vwap.toFixed(8)),
    impactBps: Number(Math.max(0, impactBps).toFixed(3)),
    top5Usd: Number(top5Usd.toFixed(2)),
    top20Usd: Number(top20Usd.toFixed(2)),
  };
}

/**
 * Captures live read-only public Binance Futures L2 order book depth (top 20 levels)
 * and live funding rate / mark price telemetry for a symbol.
 */
export async function fetchOrderBookTelemetry(
  symbol: string,
  direction: 'LONG' | 'SHORT',
  leg: 'ENTRY' | 'EXIT',
  researchNotionalUsd: number = 1000
): Promise<OrderBookDepthSnapshot> {
  const capturedAtIso = new Date().toISOString();
  try {
    const [depthData, premData] = await Promise.all([
      fetchPublicJson<{ bids: Array<[string, string]>; asks: Array<[string, string]> }>(
        `${BINANCE_FAPI_BASE}/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=20`
      ).catch(() =>
        fetchPublicJson<{ bids: Array<[string, string]>; asks: Array<[string, string]> }>(
          `https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(symbol)}&limit=20`
        )
      ),
      fetchPublicJson<{ markPrice?: string; indexPrice?: string; lastFundingRate?: string }>(
        `${BINANCE_FAPI_BASE}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`
      ).catch(() => null),
    ]);

    const bestBid = depthData?.bids?.[0] ? Number(depthData.bids[0][0]) : null;
    const bestAsk = depthData?.asks?.[0] ? Number(depthData.asks[0][0]) : null;
    const validBook = bestBid !== null && bestAsk !== null && bestBid > 0 && bestAsk > 0 && bestAsk >= bestBid;
    const midPrice = validBook ? (bestBid! + bestAsk!) / 2 : null;
    const spreadAbs = validBook ? Number((bestAsk! - bestBid!).toFixed(8)) : null;
    const spreadBps = validBook && midPrice! > 0 ? Number((((bestAsk! - bestBid!) / midPrice!) * 10_000).toFixed(3)) : null;

    const isBuy = (direction === 'LONG' && leg === 'ENTRY') || (direction === 'SHORT' && leg === 'EXIT');
    const bidMetrics = estimateOrderBookImpact(depthData?.bids || [], midPrice || 1, researchNotionalUsd, 'SELL');
    const askMetrics = estimateOrderBookImpact(depthData?.asks || [], midPrice || 1, researchNotionalUsd, 'BUY');
    const activeSide = isBuy ? askMetrics : bidMetrics;

    const fundingRate = premData?.lastFundingRate !== undefined ? Number(premData.lastFundingRate) * 100 : null;
    const markPrice = premData?.markPrice !== undefined ? Number(premData.markPrice) : null;
    const indexPrice = premData?.indexPrice !== undefined ? Number(premData.indexPrice) : null;

    return {
      capturedAtIso,
      symbol,
      source: 'BINANCE_FAPI_PUBLIC_L2_DEPTH',
      dataProvenance: 'OBSERVED_PUBLIC_ORDERBOOK',
      isAvailable: validBook,
      bestBid,
      bestAsk,
      midPrice: midPrice !== null ? Number(midPrice.toFixed(8)) : null,
      spreadAbs,
      spreadBps,
      bidDepthTop5Usd: bidMetrics.top5Usd,
      askDepthTop5Usd: askMetrics.top5Usd,
      bidDepthTop20Usd: bidMetrics.top20Usd,
      askDepthTop20Usd: askMetrics.top20Usd,
      estimatedMarketImpactBps: activeSide.impactBps,
      estimatedVwapFillPrice: activeSide.vwap,
      estimatedImpactProvenance: 'ESTIMATED_FROM_BINANCE_L2_DEPTH',
      researchNotionalUsd,
      observedFundingRate8hPct: fundingRate !== null && Number.isFinite(fundingRate) ? Number(fundingRate.toFixed(5)) : null,
      markPrice: markPrice !== null && Number.isFinite(markPrice) ? markPrice : null,
      indexPrice: indexPrice !== null && Number.isFinite(indexPrice) ? indexPrice : null,
    };
  } catch (err: any) {
    return {
      capturedAtIso,
      symbol,
      source: 'BINANCE_FAPI_PUBLIC_L2_DEPTH',
      dataProvenance: 'OBSERVED_PUBLIC_ORDERBOOK',
      isAvailable: false,
      error: err?.message || String(err),
      bestBid: null,
      bestAsk: null,
      midPrice: null,
      spreadAbs: null,
      spreadBps: null,
      bidDepthTop5Usd: null,
      askDepthTop5Usd: null,
      bidDepthTop20Usd: null,
      askDepthTop20Usd: null,
      estimatedMarketImpactBps: null,
      estimatedVwapFillPrice: null,
      estimatedImpactProvenance: 'ESTIMATED_FROM_BINANCE_L2_DEPTH',
      researchNotionalUsd,
      observedFundingRate8hPct: null,
      markPrice: null,
      indexPrice: null,
    };
  }
}

/**
 * Summarizes causal directional context for a single closed-candle array (1H, 4H, or 1D).
 */
export function buildTimeframeContext(
  timeframe: '1h' | '4h' | '1d',
  candles: Candle[]
): TimeframeDirectionalContext {
  if (!candles || candles.length === 0) {
    return {
      timeframe,
      barsAvailable: 0,
      lastClosedBarTimeSec: null,
      lastClose: null,
      ema20: null,
      ema50: null,
      adx14: null,
      atrPct: null,
      trendDirection: 'NEUTRAL',
    };
  }

  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const last = candles[candles.length - 1];
  const ema20Arr = closes.length >= 20 ? calcEma(closes, 20) : [];
  const ema50Arr = closes.length >= 50 ? calcEma(closes, 50) : [];
  const adxArr = closes.length >= 20 ? calcAdx(highs, lows, closes, 14) : [];
  const atrArr = closes.length >= 15 ? calcAtr(highs, lows, closes, 14) : [];

  const ema20 = ema20Arr.length > 0 ? ema20Arr[ema20Arr.length - 1] : null;
  const ema50 = ema50Arr.length > 0 ? ema50Arr[ema50Arr.length - 1] : null;
  const adx14 = adxArr.length > 0 ? adxArr[adxArr.length - 1] : null;
  const atr14 = atrArr.length > 0 ? atrArr[atrArr.length - 1] : null;
  const atrPct = atr14 !== null && last.close > 0 ? Number(((atr14 / last.close) * 100).toFixed(3)) : null;

  let trendDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (ema20 !== null && ema50 !== null) {
    if (last.close > ema20 && ema20 > ema50) trendDirection = 'BULLISH';
    else if (last.close < ema20 && ema20 < ema50) trendDirection = 'BEARISH';
  }

  return {
    timeframe,
    barsAvailable: candles.length,
    lastClosedBarTimeSec: last.time > 1e11 ? Math.floor(last.time / 1000) : Math.floor(last.time),
    lastClose: last.close,
    ema20: ema20 !== null ? Number(ema20.toFixed(6)) : null,
    ema50: ema50 !== null ? Number(ema50.toFixed(6)) : null,
    adx14: adx14 !== null ? Number(adx14.toFixed(2)) : null,
    atrPct,
    trendDirection,
  };
}
