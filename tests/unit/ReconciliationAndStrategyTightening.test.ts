import { describe, it, expect } from 'vitest';
import { inferReconciliationCloseDetails } from '../../server/services/PositionReconciliationWorker';
import {
  isTokenizedEquityPerp,
  isExcludedFromCryptoUniverse
} from '../../src/shared/symbolFilters';
import { BASE, minAtrPct, evaluateGates } from '../../src/utils/strategies/lsr.config';
import { evaluateCoilBreakout, Candle as CoilCandle } from '../../src/utils/strategies/coilBreakout';
import { evaluateOrderBlockStrategy, Candle as ObCandle } from '../../src/utils/strategies/orderBlockStrategy';
import { AppSettings } from '../../src/types';

describe('1. PositionReconciliationWorker Close Inference', () => {
  it('classifies MRVLUSDT Dec 10 stop-loss sweep as EXCHANGE_SL at exact SL price', () => {
    const res = inferReconciliationCloseDetails(
      {
        direction: 'LONG',
        entry_price: 151.57,
        current_price: 150.10,
        sl: 149.4942,
        tp1: 155.12,
        tp2: 157.80,
        tp3: 162.00,
        trailing_stop_active: 0,
        initialTpHit: false,
        unrealized_profit: -18.5
      },
      149.04
    );

    expect(res.exitReason).toBe('EXCHANGE_SL');
    expect(res.closePrice).toBeCloseTo(149.4942, 4);
  });

  it('classifies stop hit after trailing/TP1 lock as EXCHANGE_TRAIL_SL', () => {
    const res = inferReconciliationCloseDetails(
      {
        direction: 'SHORT',
        entry_price: 100,
        current_price: 97.5,
        sl: 98.2,
        tp1: 96,
        tp2: 92,
        tp3: 88,
        trailing_stop_active: 1,
        initialTpHit: true,
        unrealized_profit: 15
      },
      98.5
    );

    expect(res.exitReason).toBe('EXCHANGE_TRAIL_SL');
    expect(res.closePrice).toBeCloseTo(98.2, 4);
  });

  it('classifies price crossing final TP as EXCHANGE_TP', () => {
    const res = inferReconciliationCloseDetails(
      {
        direction: 'LONG',
        entry_price: 100,
        sl: 97,
        tp1: 104,
        tp2: 108,
        tp3: 112
      },
      112.4
    );

    expect(res.exitReason).toBe('EXCHANGE_TP');
    expect(res.closePrice).toBeCloseTo(112, 4);
  });

  it('falls back to EXCHANGE_CLOSED at live price for mid-range manual exchange close', () => {
    const res = inferReconciliationCloseDetails(
      {
        direction: 'LONG',
        entry_price: 100,
        sl: 95,
        tp1: 108,
        tp2: 112,
        tp3: 118,
        unrealized_profit: 20
      },
      103.25
    );

    expect(res.exitReason).toBe('EXCHANGE_CLOSED');
    expect(res.closePrice).toBeCloseTo(103.25, 4);
  });
});

describe('2. Tokenized Equity Perps — Tighten, Do Not Block', () => {
  it('identifies active tokenized stock/sector perpetuals while keeping them tradable in crypto universe', () => {
    const activeEquityPerps = ['MRVLUSDT', 'NBISUSDT', 'CRWVUSDT', 'SAMSUNGUSDT', 'DRAMUSDT'];
    for (const sym of activeEquityPerps) {
      expect(isTokenizedEquityPerp(sym)).toBe(true);
      expect(isExcludedFromCryptoUniverse(sym)).toBe(false);
    }
    expect(isTokenizedEquityPerp('NVDAUSDT')).toBe(true);
  });

  it('does not misclassify native crypto pairs as tokenized equity perps', () => {
    for (const sym of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'ZECUSDT']) {
      expect(isTokenizedEquityPerp(sym)).toBe(false);
      expect(isExcludedFromCryptoUniverse(sym)).toBe(false);
    }
  });

  it('still excludes traditional metals like XAUUSDT', () => {
    expect(isExcludedFromCryptoUniverse('XAUUSDT')).toBe(true);
  });
});

describe('3. LSR Calibration (Unstarving COIN_TOO_QUIET & POOL_WEAK)', () => {
  it('reduces minAtrPct on CoinSwitch 0.25% fee floor from ~0.93% down to ~0.52%', () => {
    const threshold = minAtrPct(BASE, 0.25);
    expect(threshold).toBeLessThan(0.55);
    expect(threshold).toBeGreaterThan(0.45);
  });

  it('allows healthy 0.60% ATR ranging coin through evaluateGates while still rejecting dead 0.30% ATR coin', () => {
    const macro = {
      habitat: 'range' as const,
      confidence: 75,
      bias: 'neutral' as const,
      tradable: true,
      shock: false,
      barsBehind: 0,
      btc: { habitat: 'range' as const, bias: 'neutral' as const },
      eth: { habitat: 'range' as const, bias: 'neutral' as const }
    };

    const activeCoin = {
      isBtcOrEth: false,
      barsBehind: 0,
      rank: 20,
      spreadBps: 3,
      atrPct: 0.60,
      habitat: 'range' as const,
      confidence: 72,
      bias: 'neutral' as const,
      prevFavorable: true,
      barsAboveEnter: 3
    };

    const deadCoin = { ...activeCoin, atrPct: 0.30 };

    const activeRes = evaluateGates({
      cfg: BASE,
      mode: 'balanced',
      macro,
      coin: activeCoin,
      side: 'long',
      feeFloorPct: 0.25
    });
    expect(activeRes.ok).toBe(true);

    const deadRes = evaluateGates({
      cfg: BASE,
      mode: 'balanced',
      macro,
      coin: deadCoin,
      side: 'long',
      feeFloorPct: 0.25
    });
    expect(deadRes.ok).toBe(false);
    if (!deadRes.ok) {
      expect(deadRes.reason).toBe('COIN_TOO_QUIET');
    }
  });
});

describe('4. COIL_BREAKOUT Tightening (Wick Fakeout & 1H HTF Counter-Trend Filter)', () => {
  function buildCoilWithBreakout(breakoutCandle: CoilCandle, htfDowntrend: boolean): {
    candles15m: CoilCandle[];
    candles1h: CoilCandle[];
    btcCandles1h: CoilCandle[];
  } {
    const baseTime = 1700000000000;
    const candles15m: CoilCandle[] = [];

    // 40 initial candles with normal volatility (~2.0 ATR) establishing resistance far above (135) for 1:5 RR
    for (let i = 0; i < 40; i++) {
      const base = 100 + Math.sin(i / 3) * 2;
      candles15m.push({
        time: baseTime + i * 900_000,
        open: base,
        high: i === 10 ? 140 : base + 1.4,
        low: base - 1.4,
        close: base + 0.2,
        volume: 1000
      });
    }

    // 10 tight coil candles compressed between 100.0 and 101.0 (height 1.0 <= 1.25 * ATR)
    for (let i = 40; i < 50; i++) {
      candles15m.push({
        time: baseTime + i * 900_000,
        open: 100.4,
        high: 100.9,
        low: 100.1,
        close: 100.6,
        volume: 800
      });
    }

    // Breakout candle at index 50
    candles15m.push({ ...breakoutCandle, time: baseTime + 50 * 900_000 });
    // Add forming candle (will be dropped by dropFormingCandle)
    candles15m.push({
      time: baseTime + 51 * 900_000,
      open: breakoutCandle.close,
      high: breakoutCandle.close + 0.1,
      low: breakoutCandle.close - 0.1,
      close: breakoutCandle.close,
      volume: 100
    });

    // 1H candles (60 bars): either downtrend or uptrend
    const candles1h: CoilCandle[] = [];
    const btcCandles1h: CoilCandle[] = [];
    for (let i = 0; i < 65; i++) {
      const price = htfDowntrend ? 130 - i * 0.45 : 85 + i * 0.30;
      candles1h.push({
        time: baseTime + i * 3_600_000,
        open: price,
        high: price + 0.8,
        low: price - 0.8,
        close: htfDowntrend ? price - 0.3 : price + 0.3,
        volume: 2000
      });
      btcCandles1h.push({
        time: baseTime + i * 3_600_000,
        open: 60000 + i * 40,
        high: 60200 + i * 40,
        low: 59900 + i * 40,
        close: 60100 + i * 40,
        volume: 5000
      });
    }

    return { candles15m, candles1h, btcCandles1h };
  }

  it('rejects spike-and-fade breakout candles with heavy opposing rejection wick', () => {
    // Huge upper wick: range = 5.0 (100.5 to 105.5), body = 1.2 (100.5 to 101.7 => bodyRatio 0.24 < 0.45, upperWick 3.8 => 0.76 > 0.35)
    const { candles15m, candles1h, btcCandles1h } = buildCoilWithBreakout(
      { time: 0, open: 100.5, high: 105.5, low: 100.5, close: 101.7, volume: 2500 },
      false
    );
    const sig = evaluateCoilBreakout(candles15m, candles1h, btcCandles1h, 101.7, {
      coilRequireRetest: false
    } as AppSettings);

    expect(sig).not.toBeNull();
    expect(sig?.status).not.toBe('TRIGGERED');
  });

  it('rejects counter-trend LONG coil breakout when 1H EMA20 < EMA50 and price is below 1H EMA20', () => {
    // Clean strong breakout candle, but 1H is in a steady downtrend
    const { candles15m, candles1h, btcCandles1h } = buildCoilWithBreakout(
      { time: 0, open: 100.5, high: 102.6, low: 100.4, close: 102.4, volume: 2500 },
      true
    );
    const sig = evaluateCoilBreakout(candles15m, candles1h, btcCandles1h, 102.4, {
      coilRequireRetest: false
    } as AppSettings);

    expect(sig).not.toBeNull();
    expect(sig?.status).not.toBe('TRIGGERED');
    if (sig?.rejectionReason) {
      expect(sig.rejectionReason.toLowerCase()).toMatch(/1h|trend|htf|coil|breakout/);
    }
  });
});

describe('5. ORDER_BLOCK Tightening (Chop ER Floor)', () => {
  it('blocks choppy low-ER market with tightened default obChopErThreshold (0.20)', () => {
    const baseTime = 1700000000000;
    const choppyCandles: ObCandle[] = [];
    // Alternating up/down candles => near-zero Efficiency Ratio (< 0.20)
    for (let i = 0; i < 80; i++) {
      const up = i % 2 === 0;
      choppyCandles.push({
        time: baseTime + i * 900_000,
        open: up ? 100 : 101,
        high: 101.5,
        low: 99.5,
        close: up ? 101 : 100,
        volume: 1000
      });
    }

    const sig = evaluateOrderBlockStrategy(choppyCandles, choppyCandles, 100.5, {} as AppSettings);
    expect(sig).not.toBeNull();
    expect(sig?.finalDecision).not.toBe('EXECUTE');
    expect(sig?.status).toBe('REJECTED');
  });
});
