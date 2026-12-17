import { describe, it, expect } from 'vitest';
import { evaluateMulticoinScalperPro } from '../../src/utils/strategies/multicoinScalperPro';
import { AutoTrader } from '../../server/services/AutoTrader';

function buildDowntrendCandles(count = 230, startPrice = 120) {
  const candles: any[] = [];
  let price = startPrice;
  const now = Date.now();
  const barMs = 15 * 60 * 1000;
  const currentBarStart = Math.floor(now / barMs) * barMs;
  const baseTime = currentBarStart - count * barMs;
  for (let i = 0; i < count; i++) {
    // Steady downtrend with realistic volatility so EMA20 < EMA50 < EMA200, ATR% in [0.12%, 5%], and ADX > 20
    const step = -0.15;
    const open = price;
    const close = Math.max(10, open + step);
    const high = Math.max(open, close) + 0.25;
    const low = Math.min(open, close) - 0.25;
    candles.push({
      time: baseTime + i * barMs,
      open,
      high,
      low,
      close,
      volume: 1500
    });
    price = close;
  }
  return candles;
}

describe('Multicoin Scalper PRO 15m_SWING & AutoTrader Loss-Streak Guards', () => {
  it('places 15m_SWING SHORT stop loss strictly ABOVE entry even when swing high exceeds maxSwingRisk', () => {
    const candles = buildDowntrendCandles(230, 120);
    const lastIdx = candles.length - 1;
    // Slight 4-bar bounce before the rejection candle to lift RSI and price near EMA20
    for (let j = lastIdx - 4; j < lastIdx; j++) {
      const prev = candles[j - 1].close;
      candles[j] = {
        ...candles[j],
        open: prev,
        close: prev + 0.3,
        high: prev + 0.4,
        low: prev - 0.05,
        volume: 1800
      };
    }
    const prevClose = candles[lastIdx - 1].close;
    // Rejection candle: opens near EMA20, wicks 1.9% above close (+ 0.35% buffer = 2.25%, landing inside the 2.0%-2.4% maxSwingRisk clamp zone)
    const rejClose = prevClose - 0.9;
    candles[lastIdx] = {
      ...candles[lastIdx],
      open: prevClose + 0.1,
      high: rejClose * 1.019,
      low: rejClose - 0.15,
      close: rejClose,
      volume: 2400
    };
    // Add forming live candle at currentBarStart (dropped by dropFormingCandle)
    const liveClose = candles[lastIdx].close;
    candles.push({
      time: candles[lastIdx].time + 15 * 60 * 1000,
      open: liveClose,
      high: liveClose * 1.001,
      low: liveClose * 0.999,
      close: liveClose,
      volume: 500
    });

    const settings: any = {
      symbol: 'AVAXUSDT',
      timeframe: '15m',
      multicoinProfile: '15m_SWING',
      multicoinUseHtfFilter: false,
      multicoinRequireVwap: false,
      multicoinAdxThreshold: 15,
      multicoinRsiShortMin: 20,
      multicoinRsiShortMax: 80,
      multicoinMinVolRatio: 0.5
    };

    const sig = evaluateMulticoinScalperPro(candles, [], liveClose, settings);
    expect(sig).not.toBeNull();
    expect(sig?.finalDecision).toBe('EXECUTE');
    expect(sig?.direction).toBe('SHORT');
    // Regression check: previously `sl = evalPrice - maxSwingRisk` placed SL BELOW entry on SHORT!
    expect(sig!.stopLossPrice).toBeGreaterThan(sig!.entryPrice);
    expect(sig!.tp1).toBeLessThan(sig!.entryPrice);
    const stopPct = ((sig!.stopLossPrice - sig!.entryPrice) / sig!.entryPrice) * 100;
    expect(stopPct).toBeGreaterThanOrEqual(0.74);
    expect(stopPct).toBeLessThanOrEqual(2.01);
  });

  it('rejects 15m_SWING entries when live price drifted > 0.4% from signal candle close', () => {
    const candles = buildDowntrendCandles(230, 120);
    const lastIdx = candles.length - 1;
    for (let j = lastIdx - 5; j < lastIdx; j++) {
      const prev = candles[j - 1].close;
      candles[j] = {
        ...candles[j],
        open: prev,
        close: prev + 0.35,
        high: prev + 0.45,
        low: prev - 0.05,
        volume: 1800
      };
    }
    const prevClose = candles[lastIdx - 1].close;
    candles[lastIdx] = {
      ...candles[lastIdx],
      open: prevClose + 0.2,
      high: prevClose * 1.01,
      low: prevClose - 0.1,
      close: prevClose - 0.05,
      volume: 2500
    };
    // Live price drifted 1.2% away from signal candle close
    const driftedPrice = candles[lastIdx].close * 0.988;
    candles.push({
      time: candles[lastIdx].time + 15 * 60 * 1000,
      open: driftedPrice,
      high: driftedPrice,
      low: driftedPrice,
      close: driftedPrice,
      volume: 500
    });

    const settings: any = {
      symbol: 'ELSAUSDT',
      timeframe: '15m',
      multicoinProfile: '15m_SWING',
      multicoinUseHtfFilter: false,
      multicoinRequireVwap: false,
      multicoinAdxThreshold: 10,
      multicoinRsiShortMin: 10,
      multicoinRsiShortMax: 90,
      multicoinMinVolRatio: 0.5
    };

    const sig = evaluateMulticoinScalperPro(candles, [], driftedPrice, settings);
    expect(sig === null || sig.finalDecision !== 'EXECUTE').toBe(true);
  });

  it('pauses only the losing strategy after 3 consecutive losses within 3h while allowing profitable strategies', () => {
    const trader = new AutoTrader();
    // Simulate 3 live stop-outs from MULTICOIN_SCALPER_PRO on 3 different coins
    trader.handleTradeClosed({ symbol: 'AVAXUSDT', direction: 'SHORT', strategy: 'MULTICOIN_SCALPER_PRO' }, 'SL', -45);
    trader.handleTradeClosed({ symbol: 'BNBUSDT', direction: 'SHORT', strategy: 'MULTICOIN_SCALPER_PRO' }, 'SL', -48);
    trader.handleTradeClosed({ symbol: 'DOTUSDT', direction: 'SHORT', strategy: 'MULTICOIN_SCALPER_PRO' }, 'SL', -42);

    // MULTICOIN_SCALPER_PRO must now be paused on a fresh symbol
    const scalperGate = trader.checkTradeManagementGate('SOLUSDT', 'SHORT', 'MULTICOIN_SCALPER_PRO');
    expect(scalperGate.allowed).toBe(false);
    expect(scalperGate.reason).toContain('MULTICOIN_SCALPER_PRO paused');

    // ORDER_BLOCK and COIL_BREAKOUT must still be allowed on a fresh symbol
    const obGate = trader.checkTradeManagementGate('SOLUSDT', 'SHORT', 'ORDER_BLOCK');
    expect(obGate.allowed).toBe(true);

    // A winning trade resets the strategy pause
    trader.handleTradeClosed({ symbol: 'VVVUSDT', direction: 'LONG', strategy: 'MULTICOIN_SCALPER_PRO' }, 'TP1', 105);
    const afterWinGate = trader.checkTradeManagementGate('ETHUSDT', 'LONG', 'MULTICOIN_SCALPER_PRO');
    expect(afterWinGate.allowed).toBe(true);
  });

  it('enforces CoinSwitch fee-safe minimum stop floor (>= 0.60%) in hybrid 5m_SCALP mode', () => {
    const now = Date.now();
    const barMs = 5 * 60 * 1000;
    const currentBarStart = Math.floor(now / barMs) * barMs;
    const count = 90;
    const baseTime = currentBarStart - count * barMs;
    const candles: any[] = [];
    let price = 100;
    for (let i = 0; i < count; i++) {
      const open = price;
      const close = open + 0.08;
      candles.push({
        time: baseTime + i * barMs,
        open,
        high: close + 0.05,
        low: open - 0.05,
        close,
        volume: 2000
      });
      price = close;
    }
    // 3-bar pullback toward EMA21 followed by tight-wick bounce closing above EMA21
    const lastIdx = candles.length - 1;
    for (let j = lastIdx - 3; j < lastIdx; j++) {
      const pClose = candles[j - 1].close;
      candles[j] = {
        ...candles[j],
        open: pClose,
        high: pClose + 0.04,
        low: pClose - 0.24,
        close: pClose - 0.20,
        volume: 1800
      };
    }
    const prev = candles[lastIdx - 1];
    candles[lastIdx] = {
      time: prev.time + barMs,
      open: prev.close - 0.02,
      high: prev.close + 0.30,
      low: prev.close - 0.14,
      close: prev.close + 0.25,
      volume: 3500
    };
    const liveClose = candles[lastIdx].close;
    candles.push({
      time: currentBarStart,
      open: liveClose,
      high: liveClose + 0.01,
      low: liveClose - 0.01,
      close: liveClose,
      volume: 400
    });

    const sig = evaluateMulticoinScalperPro(candles, [], liveClose, {
      symbol: 'SOLUSDT',
      timeframe: '5m',
      multicoinProfile: '5m_SCALP',
      takerFeePct: 0.05,
      gstPct: 18,
      maxFeeDragPctOf1R: 25,
      multicoinRsiLongMin: 10,
      multicoinRsiLongMax: 95,
      multicoinMinVolRatio: 0.5,
      multicoinMinAtrPct: 0.05,
      multicoinMaxAtrPct: 5
    } as any);

    expect(sig).not.toBeNull();
    expect(sig?.finalDecision).toBe('EXECUTE');
    expect(sig?.profile).toBe('5m_SCALP');
    const stopPct = ((sig!.entryPrice - sig!.stopLossPrice) / sig!.entryPrice) * 100;
    expect(stopPct).toBeGreaterThanOrEqual(0.59);
  });
});

