import { describe, it, expect } from 'vitest';
import { evaluateSniperEntryPrecision, SniperCandle } from '../../src/utils/sniperEntryPrecision';
import { evaluateMulticoinScalperPro } from '../../src/utils/strategies/multicoinScalperPro';

function build5mCandles(count = 25, basePrice = 100): SniperCandle[] {
  const barMs = 5 * 60 * 1000;
  const currentBarStart = Math.floor(Date.now() / barMs) * barMs;
  const start = currentBarStart - count * barMs;
  const candles: SniperCandle[] = [];
  let p = basePrice;
  for (let i = 0; i < count; i++) {
    const open = p;
    const close = p + 0.08;
    candles.push({
      time: start + i * barMs,
      open,
      high: close + 0.12,
      low: open - 0.12,
      close,
      volume: 1000
    });
    p = close;
  }
  // Append forming candle at currentBarStart (dropped by dropFormingCandle)
  candles.push({
    time: currentBarStart,
    open: p,
    high: p + 0.05,
    low: p - 0.05,
    close: p,
    volume: 200
  });
  return candles;
}

describe('Sniper Entry Precision (5m Micro-Confirmation, Anti-Chase & Fee-Drag)', () => {
  it('allows clean LONG entry on healthy 5m tape and even better pullback fill', () => {
    const candles5m = build5mCandles(25, 100);
    const res = evaluateSniperEntryPrecision({
      direction: 'LONG',
      strategy: 'COIL_BREAKOUT',
      currentPrice: 101.8, // slight pullback below signalClose (102.0) = better fill
      stopLoss: 100.6, // ~1.18% SL
      signalAtr: 0.8,
      signalClose: 102.0,
      candles5m,
      roundTripFeePct: 0.118,
      maxFeeDragPctOf1R: 25
    });

    expect(res.allowed).toBe(true);
    expect(res.rejectCode).toBeNull();
    expect(res.metrics.m5Confirmed).toBe(true);
    expect(res.metrics.feeDragPctOf1R).toBeLessThan(15);
  });

  it('blocks chased entry when live price ran > 0.75 ATR past 15m signal close', () => {
    const candles5m = build5mCandles(25, 100);
    const res = evaluateSniperEntryPrecision({
      direction: 'LONG',
      strategy: 'MULTICOIN_SCALPER_PRO',
      currentPrice: 103.0, // +1.00 above signalClose = 1.25 ATR chased
      stopLoss: 101.2,
      signalAtr: 0.8,
      signalClose: 102.0,
      candles5m,
      roundTripFeePct: 0.118,
      maxFeeDragPctOf1R: 25
    });

    expect(res.allowed).toBe(false);
    expect(res.rejectCode).toBe('ANTI_CHASE_DRIFT');
  });

  it('blocks LONG when latest closed 5m candle printed a sharp bearish rejection wick', () => {
    const candles5m = build5mCandles(25, 100);
    const lastClosedIdx = candles5m.length - 2;
    const base = candles5m[lastClosedIdx].open;
    candles5m[lastClosedIdx] = {
      ...candles5m[lastClosedIdx],
      open: base,
      high: base + 0.80, // huge upper rejection wick
      low: base - 0.12,
      close: base - 0.08 // closed bearish near bottom
    };

    const res = evaluateSniperEntryPrecision({
      direction: 'LONG',
      strategy: 'TREND_PULLBACK',
      currentPrice: base,
      stopLoss: base * 0.988,
      signalAtr: 0.9,
      signalClose: base,
      candles5m,
      roundTripFeePct: 0.118,
      maxFeeDragPctOf1R: 25
    });

    expect(res.allowed).toBe(false);
    expect(res.rejectCode).toBe('M5_OPPOSING_REJECTION');
  });

  it('blocks SHORT on 2-bar bullish 5m momentum squeeze and blocks 5m exhaustion blow-off spike', () => {
    const squeezeCandles = build5mCandles(25, 100);
    const lastIdx = squeezeCandles.length - 2;
    const prevIdx = squeezeCandles.length - 3;
    const p = squeezeCandles[prevIdx].open;
    squeezeCandles[prevIdx] = {
      ...squeezeCandles[prevIdx],
      open: p,
      high: p + 0.36,
      low: p - 0.04,
      close: p + 0.32
    };
    squeezeCandles[lastIdx] = {
      ...squeezeCandles[lastIdx],
      open: p + 0.32,
      high: p + 0.72,
      low: p + 0.30,
      close: p + 0.68
    };

    const squeezeRes = evaluateSniperEntryPrecision({
      direction: 'SHORT',
      strategy: 'RANGE_REGIME_V1',
      currentPrice: p + 0.68,
      stopLoss: (p + 0.68) * 1.012,
      signalAtr: 0.9,
      signalClose: p + 0.68,
      candles5m: squeezeCandles,
      roundTripFeePct: 0.118,
      maxFeeDragPctOf1R: 25
    });
    expect(squeezeRes.allowed).toBe(false);
    expect(squeezeRes.rejectCode).toBe('M5_COUNTER_MOMENTUM');

    // Blow-off exhaustion spike in trade direction
    const spikeCandles = build5mCandles(25, 100);
    const sIdx = spikeCandles.length - 2;
    const sp = spikeCandles[sIdx].open;
    spikeCandles[sIdx] = {
      ...spikeCandles[sIdx],
      open: sp,
      high: sp + 1.5,
      low: sp - 0.02,
      close: sp + 1.35 // > 3x normal 5m ATR body
    };
    const spikeRes = evaluateSniperEntryPrecision({
      direction: 'LONG',
      strategy: 'COIL_BREAKOUT',
      currentPrice: sp + 1.35,
      stopLoss: (sp + 1.35) * 0.988,
      signalAtr: 1.5,
      signalClose: sp + 1.35,
      candles5m: spikeCandles,
      roundTripFeePct: 0.118,
      maxFeeDragPctOf1R: 25
    });
    expect(spikeRes.allowed).toBe(false);
    expect(spikeRes.rejectCode).toBe('M5_EXHAUSTION_CHASE');
  });

  it('blocks entry when live stop shrinks enough for exchange fees to exceed cap', () => {
    const candles5m = build5mCandles(25, 100);
    const res = evaluateSniperEntryPrecision({
      direction: 'LONG',
      strategy: 'COIL_BREAKOUT',
      currentPrice: 100.35,
      stopLoss: 100.0, // only 0.35% live SL -> 0.118 / 0.35 = 33.7% fee drag > 25%
      signalAtr: 0.8,
      signalClose: 100.4,
      candles5m,
      roundTripFeePct: 0.118,
      maxFeeDragPctOf1R: 25
    });

    expect(res.allowed).toBe(false);
    expect(res.rejectCode).toBe('LIVE_FEE_DRAG_HIGH');
  });

  it('rejects flat low-ATR (<0.30%) coins in MULTICOIN_SCALPER_PRO 15m_SWING to eliminate fee churn', () => {
    const barMs = 15 * 60 * 1000;
    const currentBarStart = Math.floor(Date.now() / barMs) * barMs;
    const start = currentBarStart - 220 * barMs;
    const flatCandles: any[] = [];
    let p = 100;
    for (let i = 0; i < 220; i++) {
      const open = p;
      const close = p + 0.03; // tiny 0.03% moves -> ATR ~0.08% (< 0.30% floor)
      flatCandles.push({
        time: start + i * barMs,
        open,
        high: close + 0.02,
        low: open - 0.02,
        close,
        volume: 2000
      });
      p = close;
    }
    flatCandles.push({ time: currentBarStart, open: p, high: p, low: p, close: p, volume: 100 });

    const sig = evaluateMulticoinScalperPro(flatCandles, [], p, {
      symbol: 'FLATUSDT',
      timeframe: '15m',
      multicoinProfile: '15m_SWING',
      multicoinUseHtfFilter: false,
      multicoinRequireVwap: false
    } as any);

    expect(sig?.finalDecision).toBe('WAIT');
    expect(sig?.rejectionReason).toContain('Volatility out of bounds');
  });
});
