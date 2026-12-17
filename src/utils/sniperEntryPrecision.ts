/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Sniper Entry Precision Layer (5m Micro-Confirmation + Anti-Chase + Live Fee-Drag Guard)
 *
 * Evaluates live execution precision right before market order dispatch to eliminate:
 * 1. Buying the tip / selling the bottom after a large 15m close or 5m blow-off spike.
 * 2. Entering straight into an active 5m opposing rejection wick or 2-bar reversal.
 * 3. Entering when live price drift shrinks the stop distance enough for fees to eat >20-25% of 1R.
 */

import { dropFormingCandle } from './candles.js';

export interface SniperCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SniperEntryInput {
  direction: 'LONG' | 'SHORT';
  strategy: string;
  currentPrice: number;
  stopLoss: number;
  signalAtr: number;
  signalClose?: number;
  triggerLevel?: number;
  candles5m: SniperCandle[];
  roundTripFeePct: number;
  maxFeeDragPctOf1R?: number;
}

export type SniperRejectCode =
  | 'LIVE_FEE_DRAG_HIGH'
  | 'ANTI_CHASE_DRIFT'
  | 'M5_EXHAUSTION_CHASE'
  | 'M5_OPPOSING_REJECTION'
  | 'M5_COUNTER_MOMENTUM';

export interface SniperEntryResult {
  allowed: boolean;
  rejectCode: SniperRejectCode | null;
  reason: string;
  metrics: {
    liveStopPct: number;
    feeDragPctOf1R: number;
    chaseAtr: number;
    m5Confirmed: boolean;
  };
}

function calcSimpleAtr(candles: SniperCandle[], period = 14): number {
  if (!candles || candles.length < 2) return 0;
  const count = Math.min(period, candles.length - 1);
  let trSum = 0;
  const start = candles.length - count;
  for (let i = start; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    trSum += tr;
  }
  return count > 0 ? trSum / count : 0;
}

export function evaluateSniperEntryPrecision(input: SniperEntryInput): SniperEntryResult {
  const {
    direction,
    strategy,
    currentPrice,
    stopLoss,
    signalAtr,
    signalClose,
    triggerLevel,
    candles5m,
    roundTripFeePct,
    maxFeeDragPctOf1R = 25
  } = input;

  const liveStopDist = Math.abs(currentPrice - stopLoss);
  const liveStopPct = currentPrice > 0 ? (liveStopDist / currentPrice) * 100 : 0;
  const feeDragPctOf1R = liveStopPct > 0 ? (roundTripFeePct / liveStopPct) * 100 : 999;

  // 1. Live Fee-to-1R Drag Guard
  // Protect against live price sliding toward SL and letting exchange fee+GST swallow the edge.
  if (liveStopPct <= 0 || feeDragPctOf1R > maxFeeDragPctOf1R) {
    return {
      allowed: false,
      rejectCode: 'LIVE_FEE_DRAG_HIGH',
      reason: `Live fee drag too high (${feeDragPctOf1R.toFixed(1)}% of 1R > ${maxFeeDragPctOf1R}% cap; live SL ${liveStopPct.toFixed(2)}%)`,
      metrics: { liveStopPct, feeDragPctOf1R, chaseAtr: 0, m5Confirmed: false }
    };
  }

  // 2. Anti-Chase Extension Guard (directional drift away from 15m signal close or trigger level)
  // Note: A pullback TOWARD SL (better fill price) has negative directional drift and is ALLOWED.
  const referencePrice =
    (signalClose && signalClose > 0)
      ? signalClose
      : (triggerLevel && triggerLevel > 0 ? triggerLevel : currentPrice);

  const directionalDrift =
    direction === 'LONG'
      ? currentPrice - referencePrice
      : referencePrice - currentPrice;

  const effectiveAtr = signalAtr > 0 ? signalAtr : currentPrice * 0.008;
  const chaseAtr = effectiveAtr > 0 ? directionalDrift / effectiveAtr : 0;
  const maxChaseDist = Math.max(effectiveAtr * 0.75, currentPrice * 0.0055);

  if (directionalDrift > maxChaseDist) {
    return {
      allowed: false,
      rejectCode: 'ANTI_CHASE_DRIFT',
      reason: `Anti-chase veto: live price ran ${chaseAtr.toFixed(2)} ATR (${((directionalDrift / referencePrice) * 100).toFixed(2)}%) past ${strategy} trigger`,
      metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: false }
    };
  }

  // 3. 5m Micro-Confirmation & Reversal Veto (using strictly closed 5m candles)
  const closed5m = candles5m && candles5m.length > 0 ? dropFormingCandle(candles5m, '5m') : [];
  if (closed5m.length < 15) {
    return {
      allowed: true,
      rejectCode: null,
      reason: 'Sniper precision passed (insufficient 5m bars for micro-check)',
      metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: false }
    };
  }

  const last5 = closed5m[closed5m.length - 1];
  const prev5 = closed5m[closed5m.length - 2];
  const atr5m = calcSimpleAtr(closed5m, 14) || last5.close * 0.004;

  const lastRange = Math.max(1e-9, last5.high - last5.low);
  const lastBody = Math.abs(last5.close - last5.open);
  const lastBodyRatio = lastBody / lastRange;
  const lastUpperWick = last5.high - Math.max(last5.open, last5.close);
  const lastLowerWick = Math.min(last5.open, last5.close) - last5.low;
  const lastUpperWickRatio = lastUpperWick / lastRange;
  const lastLowerWickRatio = lastLowerWick / lastRange;
  const lastCloseLoc = (last5.close - last5.low) / lastRange; // 1 = top, 0 = bottom

  const prevRange = Math.max(1e-9, prev5.high - prev5.low);
  const prevBodyRatio = Math.abs(prev5.close - prev5.open) / prevRange;

  // 3a. 5m Exhaustion Spike Veto (avoid entering right after a blow-off 5m candle in our direction)
  const isSameDirSpike =
    (direction === 'LONG' && last5.close > last5.open) ||
    (direction === 'SHORT' && last5.close < last5.open);

  if (isSameDirSpike && lastBody > atr5m * 2.2 && lastRange > atr5m * 2.6) {
    return {
      allowed: false,
      rejectCode: 'M5_EXHAUSTION_CHASE',
      reason: `5m exhaustion spike (${(lastBody / atr5m).toFixed(1)}x 5m ATR body) — waiting for pullback instead of chasing tip`,
      metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: false }
    };
  }

  // 3b. 5m Opposing Rejection Wick Veto (micro-sellers/buyers just slammed the level)
  if (direction === 'LONG') {
    const bearishPinReject = last5.close < last5.open && lastUpperWickRatio >= 0.45 && lastCloseLoc <= 0.35;
    if (bearishPinReject) {
      return {
        allowed: false,
        rejectCode: 'M5_OPPOSING_REJECTION',
        reason: `5m opposing bearish rejection wick (${(lastUpperWickRatio * 100).toFixed(0)}% upper wick) blocked LONG entry`,
        metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: false }
      };
    }

    // 3c. Active 2-bar 5m breakdown against LONG
    const twoBarDump =
      prev5.close < prev5.open &&
      last5.close < last5.open &&
      prevBodyRatio >= 0.45 &&
      lastBodyRatio >= 0.45 &&
      last5.close < prev5.low;
    if (twoBarDump) {
      return {
        allowed: false,
        rejectCode: 'M5_COUNTER_MOMENTUM',
        reason: '5m 2-bar bearish momentum breakdown active — blocked falling-knife LONG entry',
        metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: false }
      };
    }
  } else {
    const bullishPinReject = last5.close > last5.open && lastLowerWickRatio >= 0.45 && lastCloseLoc >= 0.65;
    if (bullishPinReject) {
      return {
        allowed: false,
        rejectCode: 'M5_OPPOSING_REJECTION',
        reason: `5m opposing bullish rejection wick (${(lastLowerWickRatio * 100).toFixed(0)}% lower wick) blocked SHORT entry`,
        metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: false }
      };
    }

    // 3c. Active 2-bar 5m breakout squeeze against SHORT
    const twoBarPump =
      prev5.close > prev5.open &&
      last5.close > last5.open &&
      prevBodyRatio >= 0.45 &&
      lastBodyRatio >= 0.45 &&
      last5.close > prev5.high;
    if (twoBarPump) {
      return {
        allowed: false,
        rejectCode: 'M5_COUNTER_MOMENTUM',
        reason: '5m 2-bar bullish momentum squeeze active — blocked counter-impulse SHORT entry',
        metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: false }
      };
    }
  }

  return {
    allowed: true,
    rejectCode: null,
    reason: `Sniper precision confirmed (SL ${liveStopPct.toFixed(2)}%, fee ${feeDragPctOf1R.toFixed(1)}% of 1R, 5m tape clean)`,
    metrics: { liveStopPct, feeDragPctOf1R, chaseAtr, m5Confirmed: true }
  };
}
