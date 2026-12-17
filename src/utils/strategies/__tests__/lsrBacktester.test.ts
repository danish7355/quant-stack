import { describe, it, expect, vi, afterEach } from 'vitest';
import * as lsrModule from '../liquiditySweepReversal';
import { runLsrBacktest, sliceCausalContextCandles } from '../lsrBacktester';
import { applyLsrPreset } from '../lsr.config';
import {
  COST_SCENARIOS,
  applyAdverseSlippage,
  calcRoundTripFeePctFromModel,
  computeTradeCostBreakdownR,
  countFundingSettlements,
} from '../../../backtest/costModel';
import type { Candle } from '../liquiditySweepReversal';

const FIFTEEN_MIN_MS = 15 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const BASE_TIME = Date.UTC(2025, 0, 1, 0, 0, 0);

function makeFlatCandles(count: number, basePrice = 100, startMs = BASE_TIME, stepMs = FIFTEEN_MIN_MS): Candle[] {
  return Array.from({ length: count }, (_, i) => ({
    time: startMs + i * stepMs,
    open: basePrice,
    high: basePrice + 0.5,
    low: basePrice - 0.5,
    close: basePrice,
    volume: 1000,
  }));
}

function makeExecuteSignal(overrides: Partial<any> = {}): any {
  return {
    symbol: 'TESTUSDT',
    direction: 'LONG',
    setupId: 'TEST_SETUP_1',
    timeframe: '15m',
    state: 'STATE_5_READY',
    stateNumber: 5,
    grade: 'A',
    finalDecision: 'EXECUTE',
    status: 'READY',
    score: 85,
    marketRegime: 'RANGING',
    coinRegime: 'RANGING',
    trendStrength: 15,
    marketAlignment: 'ALIGNED',
    marketAlignmentScore: 80,
    liquidityLevel: 99,
    liquidityType: 'RANGE_LOW',
    liquidityQualityScore: 85,
    liquidityTouches: 3,
    sweepDetected: true,
    sweepPrice: 98.8,
    sweepExtremePrice: 98.8,
    sweepDepth: 0.2,
    sweepDepthPct: 0.2,
    sweepDepthClass: 'NORMAL_SWEEP',
    sweepCandleTime: BASE_TIME,
    rejectionDetected: true,
    rejectionQuality: 'STRONG',
    reclaimConfirmed: true,
    reclaimPrice: 100,
    reclaimCandleIndex: 0,
    reclaimSpeed: 'FAST',
    microStructureShift: true,
    microStructureType: 'CHOCH',
    microBreakLevel: 100.1,
    volumeCondition: 'SPIKE',
    volumeSpikeRatio: 1.8,
    entryPrice: 100,
    stopLossPrice: 98, // 2.0 risk (2%)
    targetPrice: 106,
    tp1: 103,          // +1.5R
    tp2: 106,          // +3.0R
    stopDistancePct: 2,
    targetDistancePct: 6,
    riskRewardRatio: 3.0,
    minRequiredRR: 2.0,
    entryChased: false,
    timestamp: BASE_TIME,
    opposingLiquidityPrice: 106,
    opposingLiquidityType: 'RANGE_HIGH',
    atrValue: 1,
    locationPercentile: 10,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 3A: Repaired LSR Backtester & Cost Model', () => {
  it('Defect 1 — TP1 partial profit + remaining BE stop yields POSITIVE net profit (never hardcoded -0.5R)', () => {
    const candles = makeFlatCandles(70, 100);
    // Signal fires at bar 55 -> fills at bar 56 open = 100
    candles[56] = { time: BASE_TIME + 56 * FIFTEEN_MIN_MS, open: 100, high: 103.5, low: 99.5, close: 102.5, volume: 1200 }; // Hits TP1 (103), not SL (98), not TP2 (106)
    candles[57] = { time: BASE_TIME + 57 * FIFTEEN_MIN_MS, open: 102.5, high: 102.6, low: 99.8, close: 100.1, volume: 1200 }; // Returns to BE (100) and stops out remaining 60%

    const spy = vi.spyOn(lsrModule, 'evaluateLiquiditySweepReversal').mockImplementation((slice) => {
      if (slice.length === 56) return makeExecuteSignal(); // barIdx 55
      return null;
    });

    const cfg = applyLsrPreset('Balanced');
    cfg.partialTp1Enabled = true;

    const res = runLsrBacktest(candles, cfg, 'TESTUSDT', [], {
      tp1CloseFraction: 0.4,
      costModel: {
        takerFeePct: 0.05,
        gstPct: 18,
        entrySlippageBps: 0,
        exitSlippageBps: 0,
        fundingRatePer8hPct: 0,
      },
    });

    expect(spy).toHaveBeenCalled();
    expect(res.totalTrades).toBe(1);
    const trade = res.trades[0];
    expect(trade.exitReason).toBe('TP1_BE');
    expect(trade.partialTp1Taken).toBe(true);
    // Gross R = 0.40 * 1.5R + 0.60 * 0R = +0.60R
    expect(trade.grossPnlR).toBeCloseTo(0.6, 4);
    // Net R = +0.60R minus ~0.0595R fees -> strictly positive (~+0.54R), NOT -0.5R!
    expect(trade.pnlR).toBeGreaterThan(0.5);
    expect(trade.pnlR).toBeLessThan(trade.grossPnlR);
    expect(res.wins).toBe(1);
  });

  it('Defect 2 — Deducts trading fees, GST, entry/exit slippage, and 8h UTC funding from net pnlR', () => {
    // 10-hour hold crossing 08:00 UTC boundary: open at 00:15 UTC, exit at 10:15 UTC (1 settlement at 08:00 UTC)
    const entryMs = Date.UTC(2025, 0, 1, 0, 15, 0);
    const exitMs = Date.UTC(2025, 0, 1, 10, 15, 0);
    expect(countFundingSettlements(entryMs, exitMs)).toBe(1);

    const costModel = {
      ...COST_SCENARIOS.COINSWITCH_CONFIGURED_V2, // 0.05% + 18% GST = 0.118% RT
      entrySlippageBps: 10,
      exitSlippageBps: 10,
      fundingRatePer8hPct: 0.01,
      fundingMode: 'ADVERSE_CONSERVATIVE' as const,
    };

    expect(calcRoundTripFeePctFromModel(costModel)).toBeCloseTo(0.118, 5);
    expect(applyAdverseSlippage(100, 'LONG', 'ENTRY', 10)).toBeCloseTo(100.1, 6);
    expect(applyAdverseSlippage(100, 'LONG', 'EXIT', 10)).toBeCloseTo(99.9, 6);
    expect(applyAdverseSlippage(100, 'SHORT', 'ENTRY', 10)).toBeCloseTo(99.9, 6);
    expect(applyAdverseSlippage(100, 'SHORT', 'EXIT', 10)).toBeCloseTo(100.1, 6);

    const breakdown = computeTradeCostBreakdownR({
      direction: 'LONG',
      rawEntryPrice: 100,
      fillEntryPrice: applyAdverseSlippage(100, 'LONG', 'ENTRY', 10),
      initialStopPrice: 98, // 2% stop = 2.0
      entryTimeMs: entryMs,
      legs: [
        {
          fraction: 1.0,
          rawExitPrice: 104, // +2.0R gross
          fillExitPrice: applyAdverseSlippage(104, 'LONG', 'EXIT', 10),
          exitTimeMs: exitMs,
          exitBar: 40,
          exitReason: 'TP2',
        },
      ],
      costModel,
    });

    expect(breakdown.rawGrossPnlR).toBeCloseTo(2.0, 4);
    expect(breakdown.slippageCostR).toBeGreaterThan(0.09); // ~0.102R
    expect(breakdown.totalFeeR).toBeGreaterThan(0.055);    // ~0.060R
    expect(breakdown.fundingCostR).toBeGreaterThan(0.004); // ~0.0051R
    expect(breakdown.netPnlR).toBeCloseTo(breakdown.rawGrossPnlR - breakdown.totalCostR, 4);
    expect(breakdown.netPnlR).toBeLessThan(1.85);
  });

  it('Defect 3 — Passes causal higher-timeframe contextCandles (never empty [], never future HTF bars)', () => {
    const candles = makeFlatCandles(70, 100, BASE_TIME, FIFTEEN_MIN_MS);
    const htfCandles = makeFlatCandles(25, 100, BASE_TIME, ONE_HOUR_MS);

    // At bar 55 close: open=BASE + 55*15m, close=BASE + 56*15m = BASE + 14h
    // Closed 1h bars have open <= 13h (index 0..13 -> 14 bars), bar 14 (14h..15h) is NOT closed yet!
    const asOfMs = BASE_TIME + 56 * FIFTEEN_MIN_MS;
    const sliced = sliceCausalContextCandles(htfCandles, asOfMs, ONE_HOUR_MS);
    expect(sliced.length).toBe(14);
    expect(sliced[sliced.length - 1].time + ONE_HOUR_MS).toBeLessThanOrEqual(asOfMs);

    const receivedCtxCounts: number[] = [];
    vi.spyOn(lsrModule, 'evaluateLiquiditySweepReversal').mockImplementation((slice, ctx) => {
      receivedCtxCounts.push(ctx.length);
      // Verify every context bar passed was strictly closed <= current exec bar close
      const execClose = slice[slice.length - 1].time + FIFTEEN_MIN_MS;
      for (const c of ctx) {
        expect(c.time + ONE_HOUR_MS).toBeLessThanOrEqual(execClose);
      }
      return null;
    });

    const cfg = applyLsrPreset('Balanced');
    runLsrBacktest(candles, cfg, 'TESTUSDT', htfCandles, {
      executionTimeframe: '15m',
      contextTimeframe: '1H',
    });

    expect(receivedCtxCounts.length).toBeGreaterThan(0);
    expect(Math.max(...receivedCtxCounts)).toBeGreaterThan(0);
  });

  it('Defect 4 — Zero look-ahead: signal on closed bar i executes at NEXT bar (i+1) OPEN, never bar i close', () => {
    const candles = makeFlatCandles(70, 100);
    // Bar 55 closes at 100 (signal bar). Bar 56 opens at 100.8 (higher!) and reaches TP2 (106) on bar 57.
    candles[55] = { time: BASE_TIME + 55 * FIFTEEN_MIN_MS, open: 99.5, high: 100.2, low: 98.9, close: 100.0, volume: 1500 };
    candles[56] = { time: BASE_TIME + 56 * FIFTEEN_MIN_MS, open: 100.8, high: 102.0, low: 100.2, close: 101.8, volume: 1200 };
    candles[57] = { time: BASE_TIME + 57 * FIFTEEN_MIN_MS, open: 101.8, high: 106.5, low: 101.5, close: 106.2, volume: 1400 };

    vi.spyOn(lsrModule, 'evaluateLiquiditySweepReversal').mockImplementation((slice) => {
      if (slice.length === 56) return makeExecuteSignal({ entryPrice: 100.0, stopLossPrice: 98.0, tp1: 103.0, tp2: 106.0 });
      return null;
    });

    const cfg = applyLsrPreset('Balanced');
    cfg.partialTp1Enabled = false;

    const res = runLsrBacktest(candles, cfg, 'TESTUSDT', [], {
      costModel: { takerFeePct: 0, gstPct: 0, entrySlippageBps: 0, exitSlippageBps: 0, fundingRatePer8hPct: 0 },
    });

    expect(res.totalTrades).toBe(1);
    const trade = res.trades[0];
    expect(trade.signalBar).toBe(55);
    expect(trade.entryBar).toBe(56);
    expect(trade.signalPrice).toBe(100.0);
    expect(trade.rawEntryPrice).toBe(100.8);
    expect(trade.entryPrice).toBe(100.8);
    // Risk = 100.8 - 98.0 = 2.8; Reward = 106.0 - 100.8 = 5.2 -> 1.8571R (NOT 3.0R!)
    expect(trade.grossPnlR).toBeCloseTo(5.2 / 2.8, 4);
  });

  it('Defect 4b — Look-ahead invariance: mutating future candles after bar k NEVER alters signals or entries up to bar k', () => {
    const candlesA = makeFlatCandles(70, 100);
    const candlesB = makeFlatCandles(70, 100);
    // Massively mutate future bars 60..69 in candlesB
    for (let i = 60; i < 70; i++) {
      candlesB[i] = { ...candlesB[i], open: 500, high: 600, low: 10, close: 550, volume: 999999 };
    }

    const seenLengthsA: number[] = [];
    const seenLastCloseA: number[] = [];
    const seenLengthsB: number[] = [];
    const seenLastCloseB: number[] = [];

    const cfg = applyLsrPreset('Balanced');

    vi.spyOn(lsrModule, 'evaluateLiquiditySweepReversal').mockImplementation((slice) => {
      if (slice.length <= 59) {
        seenLengthsA.push(slice.length);
        seenLastCloseA.push(slice[slice.length - 1].close);
      }
      return null;
    });
    runLsrBacktest(candlesA, cfg, 'TESTUSDT');

    vi.restoreAllMocks();
    vi.spyOn(lsrModule, 'evaluateLiquiditySweepReversal').mockImplementation((slice) => {
      if (slice.length <= 59) {
        seenLengthsB.push(slice.length);
        seenLastCloseB.push(slice[slice.length - 1].close);
      }
      return null;
    });
    runLsrBacktest(candlesB, cfg, 'TESTUSDT');

    expect(seenLengthsA).toEqual(seenLengthsB);
    expect(seenLastCloseA).toEqual(seenLastCloseB);
  });

  it('Defect 5 — Conservative intrabar ordering: SL checked BEFORE TP when both touch in the same bar & gap-through fills at open', () => {
    const candles = makeFlatCandles(70, 100);
    // Signal bar 55 -> fills at bar 56 open = 100. Bar 56 has wild wick hitting BOTH SL (98) and TP2 (106)!
    candles[56] = { time: BASE_TIME + 56 * FIFTEEN_MIN_MS, open: 100, high: 107, low: 97, close: 105, volume: 2000 };

    vi.spyOn(lsrModule, 'evaluateLiquiditySweepReversal').mockImplementation((slice) => {
      if (slice.length === 56) return makeExecuteSignal({ entryPrice: 100, stopLossPrice: 98, tp1: 103, tp2: 106 });
      return null;
    });

    const cfg = applyLsrPreset('Balanced');
    const res = runLsrBacktest(candles, cfg, 'TESTUSDT', [], {
      costModel: { takerFeePct: 0, gstPct: 0, entrySlippageBps: 0, exitSlippageBps: 0, fundingRatePer8hPct: 0 },
    });

    expect(res.totalTrades).toBe(1);
    expect(res.trades[0].exitReason).toBe('SL');
    expect(res.trades[0].pnlR).toBeCloseTo(-1.0, 4);
    expect(res.trades[0].mfeR).toBeGreaterThanOrEqual(0);
    expect(res.trades[0].maeR).toBeGreaterThanOrEqual(0);
  });

  it('Defect 5b — Gap-through stop fills conservatively at open (worse than SL) when bar gaps below SL', () => {
    const candles = makeFlatCandles(70, 100);
    // Signal bar 55 -> bar 56 opens cleanly at 100, holds above SL
    candles[56] = { time: BASE_TIME + 56 * FIFTEEN_MIN_MS, open: 100, high: 101, low: 99, close: 99.5, volume: 1000 };
    // Bar 57 gaps down to open=96 (below SL=98!) -> must fill at 96 (-2.0R), NOT 98 (-1.0R)!
    candles[57] = { time: BASE_TIME + 57 * FIFTEEN_MIN_MS, open: 96, high: 97, low: 95, close: 96.5, volume: 2500 };

    vi.spyOn(lsrModule, 'evaluateLiquiditySweepReversal').mockImplementation((slice) => {
      if (slice.length === 56) return makeExecuteSignal({ entryPrice: 100, stopLossPrice: 98, tp1: 103, tp2: 106 });
      return null;
    });

    const cfg = applyLsrPreset('Balanced');
    const res = runLsrBacktest(candles, cfg, 'TESTUSDT', [], {
      costModel: { takerFeePct: 0, gstPct: 0, entrySlippageBps: 0, exitSlippageBps: 0, fundingRatePer8hPct: 0 },
    });

    expect(res.totalTrades).toBe(1);
    expect(res.trades[0].exitReason).toBe('SL');
    expect(res.trades[0].exitPrice).toBe(96);
    expect(res.trades[0].pnlR).toBeCloseTo(-2.0, 4);
  });
});
