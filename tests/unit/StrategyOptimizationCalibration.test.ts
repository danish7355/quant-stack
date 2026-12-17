import { describe, it, expect } from 'vitest';
import { evaluateOrderBlockStrategy, calculateEfficiencyRatio, Candle as ObCandle } from '../../src/utils/strategies/orderBlockStrategy.js';
import { detectMarketRegime, Candle as TpCandle } from '../../src/utils/strategies/trendPullback.js';
import { STRATEGIES_BY_REGIME } from '../../src/utils/strategyBucket.js';
import { FIB_SCALING_PRESETS } from '../../src/shared/fibExtensionScaler.js';
import { DEFAULT_SETTINGS } from '../../src/shared/settingsSchema.js';

function makeTrendingPullbackCandles(count: number = 90): TpCandle[] {
  const candles: TpCandle[] = [];
  let price = 100;
  const startTime = Math.floor(Date.now() / 1000) - count * 900;
  for (let i = 0; i < count; i++) {
    // Realistic uptrend with modest swings + healthy pullback back near EMA20/50
    const isPullback = i >= count - 8 && i <= count - 2;
    const isBounce = i === count - 1;
    const step = isBounce ? 0.45 : isPullback ? -0.35 : (i % 7 === 0 ? -0.15 : 0.28);
    const open = price;
    const close = Math.max(10, open + step);
    const high = Math.max(open, close) + 0.35;
    const low = Math.min(open, close) - 0.35;
    candles.push({
      time: startTime + i * 900,
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 5) * 100,
    });
    price = close;
  }
  return candles;
}

describe('Strategy & Exit Optimization Calibration', () => {
  it('Order Block does not reject impulse-plus-retest setups with ER between 0.15 and 0.29 as REGIME_CHOPPY', () => {
    const startTime = Math.floor(Date.now() / 1000) - 65 * 900;
    const candles: ObCandle[] = [];
    // Build 45 steady candles, then an impulse up + pullback retest so ER(20) sits around ~0.20
    let price = 100;
    for (let i = 0; i < 45; i++) {
      const open = price;
      const close = open + 0.1;
      candles.push({ time: startTime + i * 900, open, high: close + 0.2, low: open - 0.2, close, volume: 1000 });
      price = close;
    }
    // 10 bars impulse up (+0.8 each = +8)
    for (let i = 45; i < 55; i++) {
      const open = price;
      const close = open + 0.8;
      candles.push({ time: startTime + i * 900, open, high: close + 0.15, low: open - 0.1, close, volume: 1500 });
      price = close;
    }
    // 10 bars pullback down (-0.5 each = -5) -> net over 20 bars = +3, sum(|delta|) = 13 => ER ≈ 0.23
    for (let i = 55; i < 65; i++) {
      const open = price;
      const close = open - 0.5;
      candles.push({ time: startTime + i * 900, open, high: open + 0.1, low: close - 0.15, close, volume: 900 });
      price = close;
    }

    const er = calculateEfficiencyRatio(candles, 20);
    expect(er).toBeGreaterThanOrEqual(0.15);
    expect(er).toBeLessThan(0.30);

    const res = evaluateOrderBlockStrategy(candles, [], price, { timeframe: '15m' } as any);
    expect(res.exactRejectionReason).not.toBe('REGIME_CHOPPY');
  });

  it('Order Block still rejects genuine dead sideways chop (ER < 0.15)', () => {
    const startTime = Math.floor(Date.now() / 1000) - 60 * 900;
    const candles: ObCandle[] = [];
    for (let i = 0; i < 60; i++) {
      const open = i % 2 === 0 ? 100 : 101;
      const close = i % 2 === 0 ? 101 : 100;
      candles.push({ time: startTime + i * 900, open, high: 101.2, low: 99.8, close, volume: 1000 });
    }
    const res = evaluateOrderBlockStrategy(candles, [], 100.5, { timeframe: '15m' } as any);
    expect(res.exactRejectionReason).toBe('REGIME_CHOPPY');
  });

  it('Trend Pullback regime detector allows healthy uptrends when tpRequireSwingStructure is false', () => {
    const execCandles = makeTrendingPullbackCandles(90);
    const htfCandles = makeTrendingPullbackCandles(40);
    const regime = detectMarketRegime(execCandles, htfCandles, {
      fastEmaPeriod: 20,
      slowEmaPeriod: 50,
      trendEmaPeriod: 200,
      adxPeriod: 14,
      adxThreshold: 20,
      atrPeriod: 14,
      tpRequireSwingStructure: false,
      tpEmaMinSeparationPct: 0.05,
      tpOverextensionAtr: 3.5,
    } as any);

    expect(regime.isTradable).toBe(true);
    expect(regime.regime).toBe('TRENDING_UP');
  });

  it('STRATEGIES_BY_REGIME maps trends to TREND_PULLBACK, compression to RANGE_REGIME_V1 + COIL_BREAKOUT, and keeps stand-aside regimes empty', () => {
    expect(STRATEGIES_BY_REGIME.TRENDING_UP).toContain('TREND_PULLBACK');
    expect(STRATEGIES_BY_REGIME.TRENDING_DOWN).toContain('TREND_PULLBACK');
    expect(STRATEGIES_BY_REGIME.COMPRESSION).toEqual(['RANGE_REGIME_V1', 'COIL_BREAKOUT']);
    expect(STRATEGIES_BY_REGIME.BREAKOUT_UP).toContain('COIL_BREAKOUT');
    expect(STRATEGIES_BY_REGIME.PANIC).toEqual([]);
    expect(STRATEGIES_BY_REGIME.TRANSITION).toEqual([]);
  });

  it('Exit calibration uses 1.6R early BE, 75m scalper time stop, and SWING_RUNNER Fib ladder starting at 1.618', () => {
    expect(DEFAULT_SETTINGS.earlyBreakevenAtR).toBe(1.6);
    expect(DEFAULT_SETTINGS.multicoinTimeExitMinutes).toBe(75);
    expect(FIB_SCALING_PRESETS.SWING_RUNNER).toBeDefined();
    expect(FIB_SCALING_PRESETS.SWING_RUNNER.tiers[0].ratio).toBe(1.618);
    expect(FIB_SCALING_PRESETS.SWING_RUNNER.tiers[0].slAction).toBe('MOVE_TO_BE');
  });
});
