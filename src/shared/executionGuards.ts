/**
 * Shared Anti-Whipsaw Execution Guards
 * Pure, deterministic helpers used by AutoTrader and unit tests:
 *  1. Anti-Bottom-Short / Anti-Top-Long 24H Range Proximity Guard
 *  2. Live BTC 15m/1H Counter-Spike Veto
 *  3. High-Volatility Whipsaw Stop-Loss Cushion & Auto-Leverage Scaling
 */

export interface GuardCandle {
  time?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface RangeProximityGuardInput {
  direction: 'LONG' | 'SHORT';
  strategy: string;
  entryPrice: number;
  stopLoss: number;
  candles1h: GuardCandle[];
  relVol15m?: number;
}

export interface GuardCheckResult {
  allowed: boolean;
  code: string;
  reason?: string;
}

function calcSimpleEma(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

/**
 * 1. Anti-Bottom-Short / Anti-Top-Long Proximity Guard
 * Blocks continuation/scalp/breakout shorts entered right on top of the 24H swing low
 * (and longs right beneath the 24H swing high) unless it is a confirmed high-volume breakout/breakdown.
 * Mean-reversion edge-fade strategies (RANGE_REGIME_V1, LIQUIDITY_SWEEP_REVERSAL) are exempt.
 */
export function evaluateRangeProximityGuard(input: RangeProximityGuardInput): GuardCheckResult {
  const { direction, strategy, entryPrice, stopLoss, candles1h, relVol15m = 1 } = input;
  const upperStrat = (strategy || '').toUpperCase();

  // Mean-reversion strategies intentionally trade near range edges (fading highs/lows)
  if (
    upperStrat === 'RANGE_REGIME_V1' ||
    upperStrat === 'RANGE_REGIME' ||
    upperStrat === 'LIQUIDITY_SWEEP_REVERSAL'
  ) {
    return { allowed: true, code: 'EXEMPT_MEAN_REVERSION' };
  }

  if (!candles1h || candles1h.length < 12 || entryPrice <= 0 || stopLoss <= 0) {
    return { allowed: true, code: 'INSUFFICIENT_DATA' };
  }

  const windowBars = candles1h.slice(-24);
  let high24h = -Infinity;
  let low24h = Infinity;
  for (const c of windowBars) {
    if (c.high > high24h) high24h = c.high;
    if (c.low < low24h) low24h = c.low;
  }

  const rangeHeight = high24h - low24h;
  const riskDist = Math.abs(entryPrice - stopLoss);
  if (rangeHeight <= 0 || riskDist <= 0) {
    return { allowed: true, code: 'OK' };
  }

  // Ignore ultra-tight dead ranges (< 1.5% 24h range) where range position is meaningless
  if ((rangeHeight / entryPrice) < 0.015) {
    return { allowed: true, code: 'OK' };
  }

  const posInRange = (entryPrice - low24h) / rangeHeight; // 0 = exact 24h bottom, 1 = exact 24h top

  if (direction === 'SHORT') {
    const isConfirmedBreakdown = entryPrice < low24h * 0.9985 && relVol15m >= 1.5;
    if (isConfirmedBreakdown) {
      return { allowed: true, code: 'CONFIRMED_BREAKDOWN' };
    }
    const roomToSupportR = (entryPrice - low24h) / riskDist;
    if (posInRange <= 0.22 && roomToSupportR < 1.5) {
      return {
        allowed: false,
        code: 'SHORT_AT_24H_BOTTOM',
        reason: `Anti-Bottom-Short Guard: Entry $${entryPrice.toFixed(4)} sits in bottom ${(Math.max(0, posInRange) * 100).toFixed(0)}% of 24H range ($${low24h.toFixed(4)}–$${high24h.toFixed(4)}) with only ${roomToSupportR.toFixed(2)}R room to support`
      };
    }
  } else {
    const isConfirmedBreakout = entryPrice > high24h * 1.0015 && relVol15m >= 1.5;
    if (isConfirmedBreakout) {
      return { allowed: true, code: 'CONFIRMED_BREAKOUT' };
    }
    const roomToResistanceR = (high24h - entryPrice) / riskDist;
    if (posInRange >= 0.78 && roomToResistanceR < 1.5) {
      return {
        allowed: false,
        code: 'LONG_AT_24H_TOP',
        reason: `Anti-Top-Long Guard: Entry $${entryPrice.toFixed(4)} sits in top ${((1 - Math.min(1, posInRange)) * 100).toFixed(0)}% of 24H range ($${low24h.toFixed(4)}–$${high24h.toFixed(4)}) with only ${roomToResistanceR.toFixed(2)}R room to resistance`
      };
    }
  }

  return { allowed: true, code: 'OK' };
}

export interface BtcCounterSpikeInput {
  symbol: string;
  direction: 'LONG' | 'SHORT';
  btcCandles15m?: GuardCandle[];
  btcCandles1h?: GuardCandle[];
  btcLivePrice?: number | null;
}

/**
 * 2. Live BTC 15m/1H Counter-Spike Veto
 * Pauses altcoin SHORT entries when BTC is actively surging upward, and pauses altcoin LONG
 * entries when BTC is actively flushing downward.
 */
export function evaluateBtcCounterSpikeVeto(input: BtcCounterSpikeInput): GuardCheckResult {
  const { symbol, direction, btcCandles15m = [], btcCandles1h = [], btcLivePrice } = input;
  const cleanSym = (symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  // BTC itself is governed by its own chart structure
  if (cleanSym === 'BTCUSDT' || cleanSym === 'BTCINR') {
    return { allowed: true, code: 'BTC_SELF' };
  }

  // Evaluate 15m BTC impulse (last 1 to 3 closed bars + live tick)
  if (btcCandles15m.length >= 22) {
    const closes15m = btcCandles15m.map(c => c.close);
    const ema20_15m = calcSimpleEma(closes15m, 20);
    const lastClose = closes15m[closes15m.length - 1];
    const refPrice = (typeof btcLivePrice === 'number' && isFinite(btcLivePrice) && btcLivePrice > 0)
      ? btcLivePrice
      : lastClose;
    const prev1Close = closes15m[closes15m.length - 2];
    const prev3Close = closes15m[Math.max(0, closes15m.length - 4)];
    const curEma20 = ema20_15m[ema20_15m.length - 1];

    const move1BarPct = prev1Close > 0 ? ((refPrice - prev1Close) / prev1Close) * 100 : 0;
    const move3BarPct = prev3Close > 0 ? ((refPrice - prev3Close) / prev3Close) * 100 : 0;

    if (direction === 'SHORT') {
      if ((move3BarPct >= 0.75 && refPrice > curEma20) || move1BarPct >= 0.65) {
        return {
          allowed: false,
          code: 'BTC_15M_SURGE_VETO',
          reason: `BTC Counter-Spike Veto: BTC surging +${Math.max(move3BarPct, move1BarPct).toFixed(2)}% on 15m (above 15m EMA20) — pausing altcoin SHORT`
        };
      }
    } else {
      if ((move3BarPct <= -0.75 && refPrice < curEma20) || move1BarPct <= -0.65) {
        return {
          allowed: false,
          code: 'BTC_15M_FLUSH_VETO',
          reason: `BTC Counter-Spike Veto: BTC flushing ${Math.min(move3BarPct, move1BarPct).toFixed(2)}% on 15m (below 15m EMA20) — pausing altcoin LONG`
        };
      }
    }
  }

  // Evaluate 1H BTC impulse (last 1–2 closed bars + live tick)
  if (btcCandles1h.length >= 22) {
    const closes1h = btcCandles1h.map(c => c.close);
    const ema20_1h = calcSimpleEma(closes1h, 20);
    const lastClose1h = closes1h[closes1h.length - 1];
    const refPrice = (typeof btcLivePrice === 'number' && isFinite(btcLivePrice) && btcLivePrice > 0)
      ? btcLivePrice
      : lastClose1h;
    const prev2Close1h = closes1h[Math.max(0, closes1h.length - 3)];
    const curEma20_1h = ema20_1h[ema20_1h.length - 1];
    const move2hPct = prev2Close1h > 0 ? ((refPrice - prev2Close1h) / prev2Close1h) * 100 : 0;

    if (direction === 'SHORT' && move2hPct >= 1.10 && refPrice > curEma20_1h) {
      return {
        allowed: false,
        code: 'BTC_1H_SURGE_VETO',
        reason: `BTC Counter-Spike Veto: BTC rallied +${move2hPct.toFixed(2)}% over 2H above 1H EMA20 — pausing altcoin SHORT`
      };
    }
    if (direction === 'LONG' && move2hPct <= -1.10 && refPrice < curEma20_1h) {
      return {
        allowed: false,
        code: 'BTC_1H_FLUSH_VETO',
        reason: `BTC Counter-Spike Veto: BTC dropped ${move2hPct.toFixed(2)}% over 2H below 1H EMA20 — pausing altcoin LONG`
      };
    }
  }

  return { allowed: true, code: 'OK' };
}

export interface WhipsawCushionResult {
  isHighVolWhipsaw: boolean;
  avg4hRangePct: number;
  maxRecent4hRangePct: number;
  minSlPct: number; // decimal, e.g. 0.018 for 1.80%
  maxAutoLeverageCap: number;
  reason?: string;
}

/**
 * 3. High-Volatility Whipsaw Stop-Loss Cushion & Proportional Leverage Scaling
 * Detects elevated 4H market whipsaw ranges (post-crash 2.2%+ avg 4H range or 3.0%+ recent 4H spike)
 * and raises the structural SL floor to 1.80% while capping auto-leverage at 15x (12x equity perps)
 * so INR risk stays identical while surviving 1.5%–1.7% stop-hunt wicks.
 */
export function evaluateHighVolWhipsawCushion(
  btcCandles4h: GuardCandle[],
  isEquityPerp: boolean,
  configuredMaxAutoLev = 20
): WhipsawCushionResult {
  const baseSlPct = isEquityPerp ? 0.0165 : 0.0135;
  const baseMaxLev = isEquityPerp ? Math.min(15, configuredMaxAutoLev) : configuredMaxAutoLev;

  if (!btcCandles4h || btcCandles4h.length < 4) {
    return {
      isHighVolWhipsaw: false,
      avg4hRangePct: 0,
      maxRecent4hRangePct: 0,
      minSlPct: baseSlPct,
      maxAutoLeverageCap: baseMaxLev
    };
  }

  const recent6 = btcCandles4h.slice(-6);
  const ranges6 = recent6
    .map(c => (c.open > 0 ? ((c.high - c.low) / c.open) * 100 : 0))
    .filter(r => isFinite(r) && r > 0);
  const avg4hRangePct = ranges6.length > 0
    ? ranges6.reduce((a, b) => a + b, 0) / ranges6.length
    : 0;

  const recent3 = btcCandles4h.slice(-3);
  const maxRecent4hRangePct = recent3.reduce((mx, c) => {
    const r = c.open > 0 ? ((c.high - c.low) / c.open) * 100 : 0;
    return Math.max(mx, r);
  }, 0);

  const isHighVolWhipsaw = avg4hRangePct >= 2.2 || maxRecent4hRangePct >= 3.0;
  if (!isHighVolWhipsaw) {
    return {
      isHighVolWhipsaw: false,
      avg4hRangePct,
      maxRecent4hRangePct,
      minSlPct: baseSlPct,
      maxAutoLeverageCap: baseMaxLev
    };
  }

  const whipsawSlPct = isEquityPerp ? 0.0195 : 0.0180;
  const whipsawLevCap = isEquityPerp
    ? Math.min(12, baseMaxLev)
    : Math.min(15, baseMaxLev);

  return {
    isHighVolWhipsaw: true,
    avg4hRangePct,
    maxRecent4hRangePct,
    minSlPct: Math.max(baseSlPct, whipsawSlPct),
    maxAutoLeverageCap: Math.max(1, whipsawLevCap),
    reason: `High-Vol Whipsaw Cushion (BTC 4H avg ${avg4hRangePct.toFixed(2)}% / max ${maxRecent4hRangePct.toFixed(2)}%): SL floor ${(Math.max(baseSlPct, whipsawSlPct) * 100).toFixed(2)}%, leverage cap ${whipsawLevCap}x`
  };
}

export type MacroRegimeLabel =
  | 'TRENDING_UP'
  | 'TRENDING_DOWN'
  | 'RANGING'
  | 'COMPRESSION'
  | 'BREAKOUT_UP'
  | 'BREAKOUT_DOWN'
  | 'TRANSITION'
  | 'PANIC'
  | 'DEAD_VOLUME'
  | 'UNCLEAR';

export interface MacroFavorabilityInput {
  totalCoins: number;
  trendingUpPct: number;
  trendingDownPct: number;
  rangingPct: number;
  compressionPct: number;
  transitionPct: number;
  panicPct: number;
  btcAnchorRegime?: string; // e.g. 'TREND' | 'RANGE' | 'COMPRESSION' | 'EXPANSION' | 'TRANSITION'
  btcAdx?: number;
  btcBiasScore?: number; // -100 to +100
}

export interface MacroFavorabilityResult {
  isFavorable: boolean;
  effectiveRegime: MacroRegimeLabel;
  recommendedDirection: 'LONG' | 'SHORT' | 'BOTH' | 'NEUTRAL';
  standbyReason: string | null;
  summary: string;
}

/**
 * 4. Favorable Market Condition & Automatic Stand-By Evaluator
 * Ensures strategies ONLY activate when broad market structure shows clear consensus:
 *  - Clean Trend (>=38% directional dominance, >=18% lead, BTC not opposing/coiled neutral)
 *  - Clean Range (>=35% clean ranging coins, low chop/panic)
 *  - Clean Compression (>=30% coiling coins, low chop/panic)
 * Otherwise transitions cleanly to STANDBY (isFavorable = false) so strategies do not bleed in chop/whipsaw.
 */
export function evaluateMacroMarketFavorability(input: MacroFavorabilityInput): MacroFavorabilityResult {
  const {
    totalCoins,
    trendingUpPct,
    trendingDownPct,
    rangingPct,
    compressionPct,
    transitionPct,
    panicPct,
    btcAnchorRegime = 'RANGE',
    btcAdx = 20,
    btcBiasScore = 0
  } = input;

  const chopSharePct = transitionPct + panicPct;
  const btcAnchor = (btcAnchorRegime || '').toUpperCase();

  // 1. Hard Safety Lockout: Panic / Dead Volume
  if (panicPct >= 35) {
    return {
      isFavorable: false,
      effectiveRegime: 'PANIC',
      recommendedDirection: 'NEUTRAL',
      standbyReason: `Market-wide panic/dead volume (${panicPct.toFixed(1)}% across Top ${totalCoins} Coins) — standing by`,
      summary: `Standby: Panic/Dead Volume (${panicPct.toFixed(1)}%)`
    };
  }

  // 2. Runaway Disorder Lockout: extreme chop/panic (>= 45%) always forces standby regardless of BTC
  if (chopSharePct >= 45) {
    return {
      isFavorable: false,
      effectiveRegime: 'TRANSITION',
      recommendedDirection: 'NEUTRAL',
      standbyReason: `Unfavorable choppy market (${chopSharePct.toFixed(1)}% Transition/Panic across Top ${totalCoins} Coins) — strategies on standby`,
      summary: `Standby: Choppy Transition (${chopSharePct.toFixed(1)}% Disorder)`
    };
  }

  // 3. Tug-of-War / Split Whipsaw (both bulls and bears pushing >= 22% simultaneously)
  if (trendingUpPct >= 22 && trendingDownPct >= 22) {
    return {
      isFavorable: false,
      effectiveRegime: 'TRANSITION',
      recommendedDirection: 'NEUTRAL',
      standbyReason: `Split whipsaw market (${trendingUpPct.toFixed(1)}% Up vs ${trendingDownPct.toFixed(1)}% Down) — conflicting breadth, strategies on standby`,
      summary: `Standby: Split Whipsaw (${trendingUpPct.toFixed(1)}% Up / ${trendingDownPct.toFixed(1)}% Down)`
    };
  }

  // 4. True Bullish Trend Consensus
  const btcBlocksBullTrend =
    btcBiasScore <= -15 ||
    (btcAnchor === 'COMPRESSION' && compressionPct >= 28 && btcBiasScore < 12);
  if (
    trendingUpPct >= 38 &&
    (trendingUpPct - trendingDownPct) >= 18 &&
    trendingUpPct >= (rangingPct + transitionPct) &&
    chopSharePct < 30 &&
    !btcBlocksBullTrend
  ) {
    return {
      isFavorable: true,
      effectiveRegime: 'TRENDING_UP',
      recommendedDirection: 'LONG',
      standbyReason: null,
      summary: `Favorable Bullish Trend (${trendingUpPct.toFixed(1)}% Up vs ${trendingDownPct.toFixed(1)}% Down)`
    };
  }

  // 5. True Bearish Trend Consensus
  const btcBlocksBearTrend =
    btcBiasScore >= 15 ||
    (btcAnchor === 'COMPRESSION' && compressionPct >= 28 && btcBiasScore > -12);
  if (
    trendingDownPct >= 38 &&
    (trendingDownPct - trendingUpPct) >= 18 &&
    trendingDownPct >= (rangingPct + transitionPct) &&
    chopSharePct < 30 &&
    !btcBlocksBearTrend
  ) {
    return {
      isFavorable: true,
      effectiveRegime: 'TRENDING_DOWN',
      recommendedDirection: 'SHORT',
      standbyReason: null,
      summary: `Favorable Bearish Trend (${trendingDownPct.toFixed(1)}% Down vs ${trendingUpPct.toFixed(1)}% Up)`
    };
  }

  // 5b. BTC-Led High-Conviction Directional Trend Participation
  // During fast BTC-led moves, 15m ATR expansion classifies volatile alt movers as PANIC/TRANSITION
  // before 15m EMAs align. When BTC itself is trending cleanly (ADX >= 23, strong MTF bias) and alt
  // breadth has a clear directional lead without panic/whipsaw, allow aligned single-direction trend trading.
  const isBtcDirectionalAnchor = (btcAnchor === 'TREND' || btcAnchor === 'EXPANSION') && btcAdx >= 23;
  if (isBtcDirectionalAnchor && panicPct < 25 && chopSharePct < 45) {
    if (btcBiasScore >= 28 && trendingUpPct >= 20 && (trendingUpPct - trendingDownPct) >= 8) {
      return {
        isFavorable: true,
        effectiveRegime: 'TRENDING_UP',
        recommendedDirection: 'LONG',
        standbyReason: null,
        summary: `Favorable BTC-Led Bullish Trend (BTC ADX ${btcAdx.toFixed(1)}, ${trendingUpPct.toFixed(1)}% Up vs ${trendingDownPct.toFixed(1)}% Down)`
      };
    }
    if (btcBiasScore <= -28 && trendingDownPct >= 20 && (trendingDownPct - trendingUpPct) >= 8) {
      return {
        isFavorable: true,
        effectiveRegime: 'TRENDING_DOWN',
        recommendedDirection: 'SHORT',
        standbyReason: null,
        summary: `Favorable BTC-Led Bearish Trend (BTC ADX ${btcAdx.toFixed(1)}, ${trendingDownPct.toFixed(1)}% Down vs ${trendingUpPct.toFixed(1)}% Up)`
      };
    }
  }

  // 6. Choppy Transition / Whipsaw Dominance (when BTC lacks high-conviction directional trend)
  if (chopSharePct >= 38) {
    return {
      isFavorable: false,
      effectiveRegime: 'TRANSITION',
      recommendedDirection: 'NEUTRAL',
      standbyReason: `Unfavorable choppy market (${chopSharePct.toFixed(1)}% Transition/Panic across Top ${totalCoins} Coins) — strategies on standby`,
      summary: `Standby: Choppy Transition (${chopSharePct.toFixed(1)}% Disorder)`
    };
  }

  // 6. Clean Volatility Compression Consensus
  if (
    compressionPct >= 30 ||
    (btcAnchor === 'COMPRESSION' && compressionPct >= 26 && Math.abs(btcBiasScore) < 15 && chopSharePct < 28)
  ) {
    const dir: 'LONG' | 'SHORT' | 'BOTH' =
      btcBiasScore >= 25 ? 'LONG' : (btcBiasScore <= -25 ? 'SHORT' : 'BOTH');
    return {
      isFavorable: true,
      effectiveRegime: 'COMPRESSION',
      recommendedDirection: dir,
      standbyReason: null,
      summary: `Favorable Volatility Compression (${compressionPct.toFixed(1)}% Coiling, BTC ${btcAnchor})`
    };
  }

  // 7. Clean Range Consolidation Consensus (strictly clean rangingPct, NOT inflated by chop/transition)
  if (rangingPct >= 35 && chopSharePct < 30) {
    const dir: 'LONG' | 'SHORT' | 'BOTH' =
      btcBiasScore >= 30 ? 'LONG' : (btcBiasScore <= -30 ? 'SHORT' : 'BOTH');
    return {
      isFavorable: true,
      effectiveRegime: 'RANGING',
      recommendedDirection: dir,
      standbyReason: null,
      summary: `Favorable Range Market (${rangingPct.toFixed(1)}% Clean Range)`
    };
  }

  // 8. Low-Conviction / Dead Drift / Mixed Unclear Market -> Stand By cleanly
  const dominantShare = Math.max(trendingUpPct, trendingDownPct, rangingPct, compressionPct);
  if (
    (btcAdx < 16 && rangingPct < 35 && compressionPct < 30) ||
    (dominantShare < 35 && chopSharePct >= 20) ||
    (dominantShare < 30)
  ) {
    return {
      isFavorable: false,
      effectiveRegime: 'TRANSITION',
      recommendedDirection: 'NEUTRAL',
      standbyReason: `Low-conviction mixed market (Up ${trendingUpPct.toFixed(0)}%, Down ${trendingDownPct.toFixed(0)}%, Range ${rangingPct.toFixed(0)}%, Coil ${compressionPct.toFixed(0)}%, Chop ${chopSharePct.toFixed(0)}%, BTC ADX ${btcAdx.toFixed(1)}) — standing by for clean regime`,
      summary: `Standby: Low-Conviction Mixed Market (BTC ADX ${btcAdx.toFixed(1)})`
    };
  }

  // 9. Mild Range fallback only when ranging + compression clearly dominate and chop is very low (< 20%)
  if ((rangingPct + compressionPct) >= 50 && chopSharePct < 20) {
    const dir: 'LONG' | 'SHORT' | 'BOTH' =
      btcBiasScore >= 30 ? 'LONG' : (btcBiasScore <= -30 ? 'SHORT' : 'BOTH');
    return {
      isFavorable: true,
      effectiveRegime: compressionPct > rangingPct ? 'COMPRESSION' : 'RANGING',
      recommendedDirection: dir,
      standbyReason: null,
      summary: `Favorable Low-Chop Consolidation (${rangingPct.toFixed(1)}% Range, ${compressionPct.toFixed(1)}% Coil)`
    };
  }

  return {
    isFavorable: false,
    effectiveRegime: 'TRANSITION',
    recommendedDirection: 'NEUTRAL',
    standbyReason: `Unfavorable transitional breadth (${trendingUpPct.toFixed(0)}% Up, ${trendingDownPct.toFixed(0)}% Down, ${compressionPct.toFixed(0)}% Coil, ${chopSharePct.toFixed(0)}% Chop) — standing by`,
    summary: `Standby: Transitional Market`
  };
}

/**
 * 5. Equity-Proportional Per-Trade Risk Cap
 * Ensures a single stop-out cannot exceed ~45% of the daily loss limit (capped at 2.25% of live equity),
 * preventing a single trade from tripping the -5% daily circuit breaker on smaller live balances.
 */
export function computeSafeMaxRiskInr(
  configuredMaxRiskInr: number,
  accountEquityInr: number,
  dailyLossLimitPct = 5,
  adaptiveRiskScale = 1.0
): number {
  const scaledConfigured = adaptiveRiskScale < 1
    ? Math.max(25, Math.round(configuredMaxRiskInr * adaptiveRiskScale))
    : configuredMaxRiskInr;

  if (!isFinite(accountEquityInr) || accountEquityInr <= 0) {
    return scaledConfigured;
  }

  const maxRiskPctOfEquity = Math.min(2.25, Math.max(1.25, (dailyLossLimitPct || 5) * 0.45));
  const equityCapInr = Math.max(25, Math.round(accountEquityInr * (maxRiskPctOfEquity / 100) * Math.min(1, adaptiveRiskScale)));
  return Math.min(scaledConfigured, equityCapInr);
}

