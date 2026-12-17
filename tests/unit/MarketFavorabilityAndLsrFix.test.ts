import { describe, it, expect } from 'vitest';
import {
  evaluateMacroMarketFavorability,
  computeSafeMaxRiskInr
} from '../../src/shared/executionGuards';
import { evaluateLiquiditySweepReversal, Candle } from '../../src/utils/strategies/liquiditySweepReversal';
import { applyLsrPreset } from '../../src/utils/strategies/lsr.config';
import { evaluateTrendPullback } from '../../src/utils/strategies/trendPullback';
import { AppSettings } from '../../src/types';

describe('Favorable Market Condition & Automatic Stand-By Engine', () => {
  it('blocks false TRENDING_UP when BTC is coiled/neutral and >50% of market is non-trending (Dec 12 TRUSTUSDT scenario)', () => {
    const res = evaluateMacroMarketFavorability({
      totalCoins: 94,
      trendingUpPct: 33.0,
      trendingDownPct: 9.6,
      rangingPct: 7.4,
      compressionPct: 30.9,
      transitionPct: 8.5,
      panicPct: 10.6,
      btcAnchorRegime: 'COMPRESSION',
      btcAdx: 21.0,
      btcBiasScore: 4.2
    });
    expect(res.effectiveRegime).not.toBe('TRENDING_UP');
    expect(res.effectiveRegime).toBe('COMPRESSION');
  });

  it('stands by during split whipsaw tug-of-war (both Up and Down >= 22%)', () => {
    const res = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 26,
      trendingDownPct: 24,
      rangingPct: 25,
      compressionPct: 10,
      transitionPct: 10,
      panicPct: 5,
      btcAnchorRegime: 'RANGE',
      btcAdx: 19,
      btcBiasScore: 2
    });
    expect(res.isFavorable).toBe(false);
    expect(res.effectiveRegime).toBe('TRANSITION');
    expect(res.standbyReason).toContain('Split whipsaw');
  });

  it('stands by during elevated chop/transition disorder (>= 38%)', () => {
    const res = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 18,
      trendingDownPct: 12,
      rangingPct: 20,
      compressionPct: 10,
      transitionPct: 28,
      panicPct: 12,
      btcAnchorRegime: 'RANGE',
      btcAdx: 15,
      btcBiasScore: -5
    });
    expect(res.isFavorable).toBe(false);
    expect(res.recommendedDirection).toBe('NEUTRAL');
  });

  it('activates TRENDING_UP only on genuine broad trend consensus with aligned BTC', () => {
    const res = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 46,
      trendingDownPct: 8,
      rangingPct: 18,
      compressionPct: 14,
      transitionPct: 10,
      panicPct: 4,
      btcAnchorRegime: 'TREND',
      btcAdx: 28,
      btcBiasScore: 34
    });
    expect(res.isFavorable).toBe(true);
    expect(res.effectiveRegime).toBe('TRENDING_UP');
    expect(res.recommendedDirection).toBe('LONG');
  });

  it('activates RANGING cleanly when clean ranging breadth >= 35% and chop is low', () => {
    const res = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 14,
      trendingDownPct: 12,
      rangingPct: 46,
      compressionPct: 12,
      transitionPct: 12,
      panicPct: 4,
      btcAnchorRegime: 'RANGE',
      btcAdx: 17,
      btcBiasScore: 5
    });
    expect(res.isFavorable).toBe(true);
    expect(res.effectiveRegime).toBe('RANGING');
    expect(res.recommendedDirection).toBe('BOTH');
  });

  it('activates TRENDING_DOWN (SHORT) during BTC-led bearish move despite 15m ATR panic/transition lag (Dec 16 scenario)', () => {
    const res = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 13,
      trendingDownPct: 21,
      rangingPct: 6,
      compressionPct: 22,
      transitionPct: 22,
      panicPct: 16,
      btcAnchorRegime: 'TREND',
      btcAdx: 27.3,
      btcBiasScore: -70.8
    });
    expect(res.isFavorable).toBe(true);
    expect(res.effectiveRegime).toBe('TRENDING_DOWN');
    expect(res.recommendedDirection).toBe('SHORT');
    expect(res.standbyReason).toBeNull();
  });

  it('activates TRENDING_UP (LONG) during BTC-led bullish expansion', () => {
    const res = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 26,
      trendingDownPct: 10,
      rangingPct: 8,
      compressionPct: 20,
      transitionPct: 22,
      panicPct: 14,
      btcAnchorRegime: 'EXPANSION',
      btcAdx: 26.5,
      btcBiasScore: 48
    });
    expect(res.isFavorable).toBe(true);
    expect(res.effectiveRegime).toBe('TRENDING_UP');
    expect(res.recommendedDirection).toBe('LONG');
  });

  it('still stands by during extreme panic (>= 25%) or runaway chop (>= 45%) even if BTC has high ADX', () => {
    const panicRes = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 8,
      trendingDownPct: 28,
      rangingPct: 5,
      compressionPct: 10,
      transitionPct: 22,
      panicPct: 27,
      btcAnchorRegime: 'TREND',
      btcAdx: 32,
      btcBiasScore: -65
    });
    expect(panicRes.isFavorable).toBe(false);
    expect(panicRes.recommendedDirection).toBe('NEUTRAL');

    const runawayChop = evaluateMacroMarketFavorability({
      totalCoins: 100,
      trendingUpPct: 10,
      trendingDownPct: 24,
      rangingPct: 6,
      compressionPct: 14,
      transitionPct: 30,
      panicPct: 16,
      btcAnchorRegime: 'TREND',
      btcAdx: 29,
      btcBiasScore: -55
    });
    expect(runawayChop.isFavorable).toBe(false);
    expect(runawayChop.recommendedDirection).toBe('NEUTRAL');
  });
});

describe('Equity-Proportional Safe Per-Trade Risk Cap', () => {
  it('caps risk on ₹1,728 live balance so 1 SL cannot blow the -5% daily circuit breaker', () => {
    const safeRisk = computeSafeMaxRiskInr(100, 1728.77, 5, 1.0);
    expect(safeRisk).toBeLessThanOrEqual(42);
    expect(safeRisk).toBeGreaterThanOrEqual(35);
  });

  it('preserves user configured ₹100 cap on larger ₹10,000 balance', () => {
    const safeRisk = computeSafeMaxRiskInr(100, 10000, 5, 1.0);
    expect(safeRisk).toBe(100);
  });
});

describe('Liquidity Sweep Reversal (LSR) Starvation Fixes & Regime Standby', () => {
  function buildCleanRangeSweepCandles(opts?: { retestWickOnLastBar?: boolean }): Candle[] {
    const candles: Candle[] = [];
    const baseTime = 1700000000000;
    // Build a clean 50-bar range between 100.0 (major support / equal lows) and 106.0 (range high)
    for (let i = 0; i < 48; i++) {
      const wave = Math.sin(i / 4) * 1.4;
      const open = 102.5 + wave;
      const close = 102.6 + wave;
      let low = open - 0.6;
      let high = close + 0.6;

      // Equal lows at 100.0 (bars 12 and 26) and range high at 106.5 (bar 20)
      if (i === 12 || i === 26) {
        low = 100.0;
        high = 101.8;
      }
      if (i === 20 || i === 34) {
        high = 106.5;
        low = 104.2;
      }
      candles.push({
        time: baseTime + i * 900000,
        open,
        high,
        low,
        close,
        volume: 1000
      });
    }

    // Bar 48 (Candle 1): Sweep below 100.0 to 99.45 with strong volume (2.2x) and green hammer reclaim to 100.45
    candles.push({
      time: baseTime + 48 * 900000,
      open: 100.20,
      high: 100.55,
      low: 99.45,
      close: 100.45,
      volume: 2200
    });

    // Bar 49 (Candle 2): Gapless 24/7 crypto bullish confirmation (open === prev close = 100.45)
    // Optional micro-retest wick slightly below 100.0 (99.95 > sweepExtreme 99.45) to verify sweepBarIdx isn't clobbered
    candles.push({
      time: baseTime + 49 * 900000,
      open: 100.45,
      high: 101.55,
      low: opts?.retestWickOnLastBar ? 99.95 : 100.25,
      close: 101.40,
      volume: 1800
    });

    return candles;
  }

  it('executes clean range-edge sweep on 24/7 gapless candles with Balanced preset (minScore=55, minRR=3.5) and retest wick', () => {
    const candles = buildCleanRangeSweepCandles({ retestWickOnLastBar: true });
    const balancedCfg = applyLsrPreset('Balanced');
    const settings: AppSettings = {
      lsrPreset: 'Balanced',
      lsrExecutionTimeframe: '15m',
      lsrContextTimeframe: '1h',
      lsrMinRewardRisk: 3,
      layer3MaxSpreadBps: 10,
      lsrV2Config: balancedCfg
    } as any;

    const signal = evaluateLiquiditySweepReversal(candles, [], 101.40, settings, {
      spreadBps: 6,
      feeFloorPct: 0.14,
      mode: 'balanced',
      macroSnapshot: {
        barsBehind: 0,
        tradable: true,
        habitat: 'range',
        confidence: 72,
        bias: 'neutral',
        btc: { habitat: 'range', bias: 'neutral' },
        eth: { habitat: 'range', bias: 'neutral' },
        shock: false
      },
      coinSnapshot: {
        symbol: 'TESTUSDT',
        isBtcOrEth: false,
        barsBehind: 0,
        rank: 15,
        spreadBps: 6,
        atrPct: 1.2,
        habitat: 'range',
        confidence: 75,
        bias: 'neutral',
        prevFavorable: true,
        barsAboveEnter: 3
      }
    });

    expect(signal).toBeTruthy();
    expect(signal!.exactRejectionReason).toBeNull();
    expect(signal!.finalDecision).toBe('EXECUTE');
    expect(signal!.direction).toBe('LONG');
    expect(signal!.riskRewardRatio).toBeGreaterThanOrEqual(2.2);
  });

  it('stands by cleanly when macro market is unfavorable (tradable = false)', () => {
    const candles = buildCleanRangeSweepCandles();
    const balancedCfg = applyLsrPreset('Balanced');
    const settings: AppSettings = {
      lsrPreset: 'Balanced',
      lsrExecutionTimeframe: '15m',
      lsrContextTimeframe: '1h',
      lsrV2Config: balancedCfg
    } as any;

    const signal = evaluateLiquiditySweepReversal(candles, [], 101.40, settings, {
      spreadBps: 6,
      feeFloorPct: 0.14,
      mode: 'balanced',
      macroSnapshot: {
        barsBehind: 0,
        tradable: false,
        habitat: 'range',
        confidence: 45,
        bias: 'neutral',
        btc: { habitat: 'range', bias: 'neutral' },
        eth: { habitat: 'range', bias: 'neutral' },
        shock: false
      }
    });

    expect(signal).toBeTruthy();
    expect(signal!.finalDecision).toBe('REJECT');
    expect(signal!.exactRejectionReason).toBe('MACRO_NOT_TRADABLE');
  });
});

describe('TREND_PULLBACK HTF & Volume Tightening', () => {
  it('rejects LONG when 1H HTF EMA20 is below EMA50 (weak dead-cat bounce against downtrend)', () => {
    const baseTime = 1700000000000;
    const execCandles: Candle[] = [];
    for (let i = 0; i < 80; i++) {
      const p = 100 + i * 0.35 + (i % 4 === 0 ? -0.2 : 0.25);
      execCandles.push({
        time: baseTime + i * 900000,
        open: p - 0.15,
        high: p + 0.4,
        low: p - 0.4,
        close: p + 0.15,
        volume: 1500
      });
    }
    // HTF downtrend with a tiny final bounce just 0.3% above EMA50 while EMA20 is still below EMA50
    const htfCandles: Candle[] = [];
    for (let i = 0; i < 60; i++) {
      const p = 150 - i * 0.6;
      htfCandles.push({
        time: baseTime + i * 3600000,
        open: p + 0.2,
        high: p + 0.5,
        low: p - 0.5,
        close: p,
        volume: 5000
      });
    }
    // Tiny bounce on last HTF bar above EMA50 while EMA20 stays below EMA50
    const lastClose = htfCandles[htfCandles.length - 1].close;
    htfCandles[htfCandles.length - 1].close = lastClose + 12;
    htfCandles[htfCandles.length - 1].high = lastClose + 13;

    const sig = evaluateTrendPullback(execCandles, htfCandles, execCandles[execCandles.length - 1].close, {
      tpExecutionTimeframe: '15m',
      tpHigherTimeframe: '1H'
    });
    expect(sig).toBeTruthy();
    expect(sig!.finalDecision).not.toBe('EXECUTE');
  });
});
