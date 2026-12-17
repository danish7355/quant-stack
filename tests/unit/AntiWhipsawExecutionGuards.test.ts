import { describe, it, expect } from 'vitest';
import {
  evaluateRangeProximityGuard,
  evaluateBtcCounterSpikeVeto,
  evaluateHighVolWhipsawCushion,
  GuardCandle
} from '../../src/shared/executionGuards';
import { evaluateMulticoinScalperPro, Candle } from '../../src/utils/strategies/multicoinScalperPro';
import { AppSettings } from '../../src/types';

function makeCandles(closes: number[], opts?: { spreadPct?: number; volume?: number; startMs?: number; stepMs?: number }): GuardCandle[] {
  const spreadPct = opts?.spreadPct ?? 0.005;
  const volume = opts?.volume ?? 1000;
  const startMs = opts?.startMs ?? 1700000000000;
  const stepMs = opts?.stepMs ?? 900_000;
  return closes.map((c, i) => {
    const prev = i > 0 ? closes[i - 1] : c;
    const o = prev;
    const h = Math.max(o, c) * (1 + spreadPct);
    const l = Math.min(o, c) * (1 - spreadPct);
    return { time: startMs + i * stepMs, open: o, high: h, low: l, close: c, volume };
  });
}

describe('1. Anti-Bottom-Short / Anti-Top-Long 24H Range Proximity Guard', () => {
  it('blocks MULTICOIN_SCALPER_PRO SHORT near 24H support bottom (Dec 10 BNBUSDT scenario)', () => {
    // 24H range: $442.91 low -> $462.00 high; short entry at $445.98 with SL $452.62 (risk = $6.64, room = $3.07 = 0.46R)
    const candles1h: GuardCandle[] = [];
    for (let i = 0; i < 24; i++) {
      candles1h.push({
        open: 452,
        high: i === 2 ? 462 : 454,
        low: i === 20 ? 442.91 : 446,
        close: 447
      });
    }

    const res = evaluateRangeProximityGuard({
      direction: 'SHORT',
      strategy: 'MULTICOIN_SCALPER_PRO',
      entryPrice: 445.98,
      stopLoss: 452.62,
      candles1h,
      relVol15m: 1.2
    });

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('SHORT_AT_24H_BOTTOM');
  });

  it('allows SHORT when it is a confirmed high-volume breakdown below 24H low', () => {
    const candles1h: GuardCandle[] = Array.from({ length: 24 }, (_, i) => ({
      open: 100,
      high: i === 0 ? 110 : 102,
      low: i === 12 ? 96 : 98,
      close: 99
    }));

    const res = evaluateRangeProximityGuard({
      direction: 'SHORT',
      strategy: 'TREND_PULLBACK',
      entryPrice: 95.5, // cleanly below $96 low
      stopLoss: 97.5,
      candles1h,
      relVol15m: 1.85
    });

    expect(res.allowed).toBe(true);
    expect(res.code).toBe('CONFIRMED_BREAKDOWN');
  });

  it('blocks LONG right under 24H resistance ceiling with < 1.5R room', () => {
    const candles1h: GuardCandle[] = Array.from({ length: 24 }, (_, i) => ({
      open: 100,
      high: i === 5 ? 110 : 105,
      low: i === 15 ? 95 : 98,
      close: 104
    }));

    const res = evaluateRangeProximityGuard({
      direction: 'LONG',
      strategy: 'COIL_BREAKOUT',
      entryPrice: 108.5, // 90% of range, room to 110 is 1.5 vs risk 2.0 (0.75R)
      stopLoss: 106.5,
      candles1h,
      relVol15m: 1.1
    });

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('LONG_AT_24H_TOP');
  });

  it('exempts mean-reversion edge-fade strategies (RANGE_REGIME_V1 & LSR)', () => {
    const candles1h: GuardCandle[] = Array.from({ length: 24 }, () => ({
      open: 100, high: 110, low: 90, close: 92
    }));

    expect(evaluateRangeProximityGuard({
      direction: 'SHORT',
      strategy: 'RANGE_REGIME_V1',
      entryPrice: 92,
      stopLoss: 95,
      candles1h
    }).allowed).toBe(true);

    expect(evaluateRangeProximityGuard({
      direction: 'SHORT',
      strategy: 'LIQUIDITY_SWEEP_REVERSAL',
      entryPrice: 92,
      stopLoss: 95,
      candles1h
    }).allowed).toBe(true);
  });
});

describe('2. Live BTC 15m/1H Counter-Spike Veto', () => {
  it('blocks altcoin SHORT when BTC surges +0.9% on 15m above 15m EMA20 (Dec 9 NBISUSDT scenario)', () => {
    const closes = Array.from({ length: 24 }, (_, i) => 48500 + (i < 21 ? 0 : (i - 20) * 160));
    const btc15m = makeCandles(closes, { spreadPct: 0.002 });

    const res = evaluateBtcCounterSpikeVeto({
      symbol: 'NBISUSDT',
      direction: 'SHORT',
      btcCandles15m: btc15m,
      btcLivePrice: 49020
    });

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('BTC_15M_SURGE_VETO');
  });

  it('blocks altcoin LONG when BTC dumps -1.0% on 15m below 15m EMA20 (Dec 10 MRVLUSDT scenario)', () => {
    const closes = Array.from({ length: 24 }, (_, i) => 50000 - (i < 21 ? 0 : (i - 20) * 180));
    const btc15m = makeCandles(closes, { spreadPct: 0.002 });

    const res = evaluateBtcCounterSpikeVeto({
      symbol: 'MRVLUSDT',
      direction: 'LONG',
      btcCandles15m: btc15m,
      btcLivePrice: 49400
    });

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('BTC_15M_FLUSH_VETO');
  });

  it('allows aligned altcoin LONG during BTC surge and exempts BTCUSDT itself', () => {
    const closes = Array.from({ length: 24 }, (_, i) => 48500 + (i < 21 ? 0 : (i - 20) * 160));
    const btc15m = makeCandles(closes, { spreadPct: 0.002 });

    expect(evaluateBtcCounterSpikeVeto({
      symbol: 'SOLUSDT',
      direction: 'LONG',
      btcCandles15m: btc15m,
      btcLivePrice: 49020
    }).allowed).toBe(true);

    expect(evaluateBtcCounterSpikeVeto({
      symbol: 'BTCUSDT',
      direction: 'SHORT',
      btcCandles15m: btc15m,
      btcLivePrice: 49020
    }).allowed).toBe(true);
  });
});

describe('3. High-Volatility Whipsaw SL Cushion & Leverage Scaling', () => {
  it('keeps standard 1.35% SL floor and 20x cap during calm 1.2% 4H BTC ranges', () => {
    const calm4h: GuardCandle[] = Array.from({ length: 8 }, () => ({
      open: 50000, high: 50300, low: 49700, close: 50100 // 1.2% range
    }));

    const res = evaluateHighVolWhipsawCushion(calm4h, false, 20);
    expect(res.isHighVolWhipsaw).toBe(false);
    expect(res.minSlPct).toBeCloseTo(0.0135, 4);
    expect(res.maxAutoLeverageCap).toBe(20);
  });

  it('widens SL floor to 1.80% and caps leverage at 15x (12x equity perps) during 3%+ 4H BTC whipsaws', () => {
    const whipsaw4h: GuardCandle[] = Array.from({ length: 8 }, () => ({
      open: 48000, high: 49200, low: 47600, close: 48200 // 3.33% range
    }));

    const cryptoRes = evaluateHighVolWhipsawCushion(whipsaw4h, false, 20);
    expect(cryptoRes.isHighVolWhipsaw).toBe(true);
    expect(cryptoRes.minSlPct).toBeCloseTo(0.018, 4);
    expect(cryptoRes.maxAutoLeverageCap).toBe(15);

    const equityRes = evaluateHighVolWhipsawCushion(whipsaw4h, true, 20);
    expect(equityRes.isHighVolWhipsaw).toBe(true);
    expect(equityRes.minSlPct).toBeCloseTo(0.0195, 4);
    expect(equityRes.maxAutoLeverageCap).toBe(12);
  });
});

describe('4. MULTICOIN_SCALPER_PRO 15m_SWING Tightening (1H Bounce & Volume Guards)', () => {
  function buildBearish15mCandles(lastVol: number): Candle[] {
    const baseTime = 1700000000000;
    const candles: Candle[] = [];
    // Realistic downtrend over 220 closed bars with alternating waves so RSI sits cleanly in 40-55 zone and ADX >= 20
    for (let i = 0; i < 220; i++) {
      const wave = (i % 3 === 0 ? 0.55 : -0.35);
      const prevClose = i === 0 ? 500 : candles[i - 1].close;
      const close = prevClose + wave - 0.12;
      const open = prevClose;
      candles.push({
        time: baseTime + i * 900_000,
        open,
        high: Math.max(open, close) + 0.7,
        low: Math.min(open, close) - 0.7,
        close,
        volume: 1000
      });
    }
    const lastPrev = candles[candles.length - 1].close;
    // Pullback candle wicking up to touch EMA20 (~lastPrev + 2.5) and closing sharply bearish
    candles.push({
      time: baseTime + 220 * 900_000,
      open: lastPrev + 1.4,
      high: lastPrev + 4.2,
      low: lastPrev - 0.5,
      close: lastPrev - 0.3,
      volume: lastVol
    });
    return candles;
  }

  function buildBearish1hCandles(withBounce: boolean): Candle[] {
    const baseTime = 1700000000000;
    const htf1h: Candle[] = [];
    // 220 1H bars so EMA20, EMA89, and EMA200 are all fully initialized
    for (let i = 0; i < 220; i++) {
      const p = 580 - i * 0.6;
      htf1h.push({
        time: baseTime + i * 3_600_000,
        open: p + 0.4,
        high: p + 0.9,
        low: p - 0.8,
        close: p,
        volume: 2000
      });
    }
    const lastP = htf1h[htf1h.length - 1].close;
    if (withBounce) {
      // Two consecutive green higher-low higher-close bounce candles (still below EMA89/200)
      htf1h.push({ time: baseTime + 220 * 3_600_000, open: lastP - 1.5, high: lastP + 0.6, low: lastP - 1.9, close: lastP + 0.2, volume: 2200 });
      htf1h.push({ time: baseTime + 221 * 3_600_000, open: lastP + 0.2, high: lastP + 2.4, low: lastP - 0.2, close: lastP + 1.9, volume: 2500 });
    } else {
      // Clean bearish continuation below 1H EMA20/89/200
      htf1h.push({ time: baseTime + 220 * 3_600_000, open: lastP, high: lastP + 0.4, low: lastP - 2.0, close: lastP - 1.5, volume: 2200 });
      htf1h.push({ time: baseTime + 221 * 3_600_000, open: lastP - 1.5, high: lastP - 1.0, low: lastP - 3.2, close: lastP - 2.8, volume: 2400 });
    }
    return htf1h;
  }

  it('triggers 15m_SWING SHORT when 1H is aligned bearish and volume >= 1.15x (positive control)', () => {
    const candles15m = buildBearish15mCandles(1400); // 1.40x volume
    const htf1h = buildBearish1hCandles(false);
    const evalPrice = candles15m[candles15m.length - 1].close;

    const sig = evaluateMulticoinScalperPro(
      candles15m,
      htf1h,
      evalPrice,
      {
        multicoinProfile: '15m_SWING',
        multicoinUseHtfFilter: true,
        multicoinRequireVwap: false,
        multicoinRsiShortMin: 20,
        multicoinRsiShortMax: 75
      } as AppSettings
    );

    expect(sig).not.toBeNull();
    expect(sig?.direction).toBe('SHORT');
    expect(sig?.finalDecision).toBe('EXECUTE');
  });

  it('rejects 15m_SWING SHORT when 1H candles print 2 consecutive green higher-low bounce bars (Dec 10 BNBUSDT)', () => {
    const candles15m = buildBearish15mCandles(1400); // strong volume, passes everything else
    const htf1h = buildBearish1hCandles(true);
    const evalPrice = candles15m[candles15m.length - 1].close;

    const sig = evaluateMulticoinScalperPro(
      candles15m,
      htf1h,
      evalPrice,
      {
        multicoinProfile: '15m_SWING',
        multicoinUseHtfFilter: true,
        multicoinRequireVwap: false,
        multicoinRsiShortMin: 20,
        multicoinRsiShortMax: 75
      } as AppSettings
    );

    expect(sig).toBeNull();
  });

  it('rejects 15m_SWING pullback when volume ratio (0.95x) is below mandatory 1.15x threshold', () => {
    const candles15m = buildBearish15mCandles(950); // passes 0.8x base liquidity gate, fails 1.15x mandatory volume gate
    const htf1h = buildBearish1hCandles(false);
    const evalPrice = candles15m[candles15m.length - 1].close;

    const sig = evaluateMulticoinScalperPro(
      candles15m,
      htf1h,
      evalPrice,
      {
        multicoinProfile: '15m_SWING',
        multicoinUseHtfFilter: true,
        multicoinRequireVwap: false,
        multicoinRsiShortMin: 20,
        multicoinRsiShortMax: 75
      } as AppSettings
    );

    expect(sig).toBeNull();
  });
});
