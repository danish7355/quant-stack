import { describe, it, expect, vi, afterEach } from 'vitest';
import * as adapters from '../adapters';
import { runUnifiedReplay, ReplayDataset } from '../replayEngine';
import { runSlippageSensitivityGrid, runWalkForwardValidation } from '../walkForward';
import { COST_SCENARIOS } from '../costModel';
import type { Candle } from '../../utils/strategies/liquiditySweepReversal';

const BAR_SEC = 15 * 60;
const HOUR_SEC = 60 * 60;
const BASE_SEC = Math.floor(Date.UTC(2025, 0, 1, 0, 0, 0) / 1000);

function makeSeries(count: number, startSec = BASE_SEC, stepSec = BAR_SEC, basePrice = 100): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin(i * 0.15) * 1.2;
    const p = basePrice + wave;
    return {
      time: startSec + i * stepSec,
      open: p,
      high: p + 0.6,
      low: p - 0.6,
      close: p + 0.1,
      volume: 1000 + (i % 5) * 150,
    };
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 3A: Unified Replay Engine Guarantees', () => {
  it('Proof 1 — Strictly closed-candle slicing prevents future HTF candle leakage', () => {
    const htf1h = makeSeries(30, BASE_SEC, HOUR_SEC, 100);
    // At 15m bar index 23: open = BASE + 23*15m = 5h45m, close = 6h00m
    // Closed 1h bars: 0h..1h (idx 0) through 5h..6h (idx 5) -> exactly 6 bars!
    // Bar 6 (6h..7h) closes at 7h00m > 6h00m -> MUST NOT be included!
    const closeAt6hMs = (BASE_SEC + 6 * HOUR_SEC) * 1000;
    const sliced6 = adapters.sliceClosedCandles(htf1h, closeAt6hMs, '1h');
    expect(sliced6.length).toBe(6);
    expect(sliced6[sliced6.length - 1].time).toBe(BASE_SEC + 5 * HOUR_SEC);

    // At 5h45m (bar 22 close): 5h..6h bar is STILL FORMING -> only 5 closed 1h bars (0..4)!
    const closeAt5h45Ms = (BASE_SEC + 5 * HOUR_SEC + 45 * 60) * 1000;
    const sliced5 = adapters.sliceClosedCandles(htf1h, closeAt5h45Ms, '1h');
    expect(sliced5.length).toBe(5);
    expect(sliced5[sliced5.length - 1].time).toBe(BASE_SEC + 4 * HOUR_SEC);
  });

  it('Proof 2 — Next-bar open execution (signal on bar i fills strictly at bar i+1 OPEN)', () => {
    const exec = makeSeries(90, BASE_SEC, BAR_SEC, 100);
    const htf = makeSeries(25, BASE_SEC, HOUR_SEC, 100);

    // Control bars 65..68
    exec[65] = { time: BASE_SEC + 65 * BAR_SEC, open: 99.8, high: 100.3, low: 99.5, close: 100.0, volume: 1200 };
    exec[66] = { time: BASE_SEC + 66 * BAR_SEC, open: 100.5, high: 101.2, low: 100.1, close: 101.0, volume: 1200 }; // Next bar open = 100.5
    exec[67] = { time: BASE_SEC + 67 * BAR_SEC, open: 101.0, high: 101.1, low: 97.5, close: 98.0, volume: 1400 };  // Hits SL=98.5

    vi.spyOn(adapters, 'evaluateStrategyAdapter').mockImplementation(({ execCandles }) => {
      if (execCandles.length === 66) {
        // Bar index 65 closed!
        return {
          candidate: {
            strategy: 'TREND_PULLBACK',
            symbol: 'TESTUSDT',
            direction: 'LONG',
            score: 85,
            atr: 1.0,
            signalPrice: 100.0,
            sl: 98.5,
            tp1: 103.0,
            tp2: 105.0,
            tp3: 107.0,
            structuralRR: 4.67,
            marketRegimeLabel: 'TRENDING_UP',
            reason: 'TEST_SIGNAL',
            signalBarTimeSec: exec[65].time,
            tradeQuality: 'High',
            qualityScore: 85,
          },
        };
      }
      return { candidate: null };
    });

    const ds: ReplayDataset = { symbol: 'TESTUSDT', timeframe: '15m', execCandles: exec, htf1hCandles: htf };
    const res = runUnifiedReplay([ds], {
      strategies: ['TREND_PULLBACK'],
      settings: { fibScalingEnabled: false } as any,
      enforceRegimeMatrix: false,
      costModel: { takerFeePct: 0, gstPct: 0, entrySlippageBps: 0, exitSlippageBps: 0, fundingRatePer8hPct: 0 },
    });

    expect(res.trades.length).toBe(1);
    const t = res.trades[0];
    expect(t.signalBar).toBe(65);
    expect(t.entryBar).toBe(66);
    expect(t.signalPrice).toBe(100.0);
    expect(t.rawEntryPrice).toBe(100.5);
    expect(t.fillEntryPrice).toBe(100.5);
    expect(t.exitBar).toBe(67);
    expect(t.exitReason).toBe('SL');
    expect(t.netPnlR).toBeCloseTo(-1.0, 4);
  });

  it('Proof 3 — Look-ahead invariance: mutating candles after bar K produces IDENTICAL trades & signals up to bar K', () => {
    const execA = makeSeries(120, BASE_SEC, BAR_SEC, 100);
    const execB = execA.map((c, idx) =>
      idx >= 95
        ? { ...c, open: 400, high: 450, low: 50, close: 420, volume: 9_999_999 }
        : { ...c }
    );
    const htfA = makeSeries(35, BASE_SEC, HOUR_SEC, 100);
    const htfB = htfA.map((c, idx) =>
      idx >= 24
        ? { ...c, open: 400, high: 450, low: 50, close: 420, volume: 9_999_999 }
        : { ...c }
    );

    const dsA: ReplayDataset = { symbol: 'TESTUSDT', timeframe: '15m', execCandles: execA, htf1hCandles: htfA };
    const dsB: ReplayDataset = { symbol: 'TESTUSDT', timeframe: '15m', execCandles: execB, htf1hCandles: htfB };

    // Run both strictly through bar 90
    const resA = runUnifiedReplay([dsA], {
      strategies: ['TREND_PULLBACK', 'RANGE_REGIME_V1', 'COIL_BREAKOUT', 'VCB', 'LIQUIDITY_SWEEP_REVERSAL', 'DELTA_CLIMAX'],
      settings: {} as any,
      endBarIdx: 90,
      costModel: COST_SCENARIOS.COINSWITCH_CONFIGURED_V2,
    });
    const resB = runUnifiedReplay([dsB], {
      strategies: ['TREND_PULLBACK', 'RANGE_REGIME_V1', 'COIL_BREAKOUT', 'VCB', 'LIQUIDITY_SWEEP_REVERSAL', 'DELTA_CLIMAX'],
      settings: {} as any,
      endBarIdx: 90,
      costModel: COST_SCENARIOS.COINSWITCH_CONFIGURED_V2,
    });

    expect(resA.trades).toEqual(resB.trades);
    expect(resA.rejectCounts).toEqual(resB.rejectCounts);
  });

  it('Proof 4 — Slippage sensitivity grid (5, 10, 15, 25 bps) monotonically increases execution cost drag', () => {
    const exec = makeSeries(95, BASE_SEC, BAR_SEC, 100);
    const htf = makeSeries(25, BASE_SEC, HOUR_SEC, 100);
    exec[66] = { time: BASE_SEC + 66 * BAR_SEC, open: 100, high: 101, low: 99.5, close: 100.8, volume: 1200 };
    exec[67] = { time: BASE_SEC + 67 * BAR_SEC, open: 100.8, high: 108.5, low: 100.5, close: 108.0, volume: 1500 };

    vi.spyOn(adapters, 'evaluateStrategyAdapter').mockImplementation(({ execCandles }) => {
      if (execCandles.length === 66) {
        return {
          candidate: {
            strategy: 'RANGE_REGIME_V1',
            symbol: 'TESTUSDT',
            direction: 'LONG',
            score: 82,
            atr: 1.0,
            signalPrice: 100,
            sl: 98,
            tp1: 103,
            tp2: 105,
            tp3: 108,
            structuralRR: 4.0,
            marketRegimeLabel: 'RANGING',
            reason: 'TEST',
            signalBarTimeSec: exec[65].time,
            tradeQuality: 'Medium',
            qualityScore: 68,
          },
        };
      }
      return { candidate: null };
    });

    const ds: ReplayDataset = { symbol: 'TESTUSDT', timeframe: '15m', execCandles: exec, htf1hCandles: htf };
    const grid = runSlippageSensitivityGrid([ds], {
      strategies: ['RANGE_REGIME_V1'],
      settings: { fibScalingEnabled: true } as any,
      enforceRegimeMatrix: false,
      costModel: COST_SCENARIOS.COINSWITCH_DMA_OBSERVED,
    });

    expect(grid.map(g => g.slippageBps)).toEqual([5, 10, 15, 25]);
    expect(grid[0].overall.trades).toBe(1);
    // Strict monotonic cost increase & net profit decrease as slippage rises
    expect(grid[1].overall.slippageCostR).toBeGreaterThan(grid[0].overall.slippageCostR);
    expect(grid[2].overall.slippageCostR).toBeGreaterThan(grid[1].overall.slippageCostR);
    expect(grid[3].overall.slippageCostR).toBeGreaterThan(grid[2].overall.slippageCostR);
    expect(grid[0].overall.netProfitR).toBeGreaterThan(grid[3].overall.netProfitR);
  });

  it('Proof 5 — DELTA_CLIMAX adapter enforces 2-bar confirmation in strict mode vs single-bar in raw mode', () => {
    const bars = makeSeries(45, BASE_SEC, BAR_SEC, 100);
    // Make bar 43 a sharp downside climax rejection wick far below EMA20 with 3x volume
    bars[43] = {
      time: BASE_SEC + 43 * BAR_SEC,
      open: 94.0,
      high: 94.4,
      low: 90.0,
      close: 93.8, // lower wick = 3.8 / 4.4 = 86% > 45%, well below EMA20 (~100)
      volume: 6000, // > 2.2x SMA
    };
    // Bar 44 is bearish continuation (fails 2-bar bullish confirmation!)
    bars[44] = {
      time: BASE_SEC + 44 * BAR_SEC,
      open: 93.8,
      high: 94.0,
      low: 91.5,
      close: 92.0,
      volume: 1200,
    };

    const rawAtClimax = adapters.evaluateDeltaClimaxAdapter(bars.slice(0, 44), [], {}, false);
    expect(rawAtClimax).not.toBeNull();
    expect(rawAtClimax?.direction).toBe('LONG');

    const strictFailed = adapters.evaluateDeltaClimaxAdapter(bars, [], {}, true);
    expect(strictFailed).toBeNull();

    // Now make bar 44 a bullish confirming close above climax body midpoint (93.9) without breaking low (90.0)
    bars[44] = {
      time: BASE_SEC + 44 * BAR_SEC,
      open: 93.8,
      high: 95.2,
      low: 93.5,
      close: 94.9,
      volume: 1800,
    };
    const strictPassed = adapters.evaluateDeltaClimaxAdapter(bars, [], {}, true);
    expect(strictPassed).not.toBeNull();
    expect(strictPassed?.direction).toBe('LONG');
  });

  it('Proof 6 — Walk-forward validation enforces strictly chronological non-overlapping train/test folds', () => {
    const exec = makeSeries(400, BASE_SEC, BAR_SEC, 100);
    const htf = makeSeries(105, BASE_SEC, HOUR_SEC, 100);
    const ds: ReplayDataset = { symbol: 'TESTUSDT', timeframe: '15m', execCandles: exec, htf1hCandles: htf };

    const wf = runWalkForwardValidation(
      [ds],
      {
        strategies: ['RANGE_REGIME_V1'],
        settings: {} as any,
        costModel: COST_SCENARIOS.COINSWITCH_DMA_OBSERVED,
      },
      { numFolds: 4, warmupBars: 60 }
    );

    expect(wf.foldCount).toBe(4);
    for (let i = 0; i < wf.folds.length; i++) {
      const f = wf.folds[i];
      expect(f.trainEndBar).toBeLessThan(f.testStartBar);
      if (i > 0) {
        expect(f.testStartBar).toBeGreaterThan(wf.folds[i - 1].testEndBar);
      }
    }
  });
});
