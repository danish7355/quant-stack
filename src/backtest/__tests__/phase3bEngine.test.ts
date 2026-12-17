import { describe, it, expect } from 'vitest';
import { Candle } from '../../utils/strategies/liquiditySweepReversal';
import { computeCausalRegimeSnapshot } from '../adapters';
import { runUnifiedReplay, ReplayDataset } from '../replayEngine';
import { COST_SCENARIOS } from '../costModel';
import {
  wilsonWinRateCI95Pct,
  computeOutlierDependence,
  computeStatisticalSummary,
  evaluateAcceptanceCriteria,
} from '../statistics';
import { validateReplayDatasets } from '../historicalDataFetcher';

function makeFlatSidewaysWideVolBars(count: number, tfSec: number): Candle[] {
  // Oscillating sideways market (low ADX, low ER, BBW percentile > 50, ATR% ~ 1.0% < 3.5% PANIC)
  const bars: Candle[] = [];
  const baseTs = 1700000000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.7) * 0.6;
    const widen = i > count - 30 ? 2.0 : 1.0; // recent expansion keeps BBW percentile > 50%
    const open = 100 + wave * widen;
    const close = 100 + Math.sin((i + 1) * 0.7) * 0.6 * widen;
    const high = Math.max(open, close) + 0.35 * widen;
    const low = Math.min(open, close) - 0.35 * widen;
    bars.push({ time: baseTs + i * tfSec, open, high, low, close, volume: 1000 });
  }
  return bars;
}

describe('Phase 3B Engine — Parity, Execution Methods, Exits & Statistics', () => {
  it('1. Distinguishes PRODUCTION_EXACT vs EXPERIMENTAL_RANGE_FIX regime tie-break', () => {
    const bars = makeFlatSidewaysWideVolBars(130, 900);
    const prod = computeCausalRegimeSnapshot(bars, {}, 'PRODUCTION_EXACT');
    const exp = computeCausalRegimeSnapshot(bars, {}, 'EXPERIMENTAL_RANGE_FIX');

    expect(prod.bbwPercentile).toBeGreaterThan(35);
    expect(prod.regime).toBe('COMPRESSION');
    expect(exp.regime).toBe('RANGING');
  });

  it('2. LIMIT_RETEST flags isEstimateWithoutOrderBook and enforces unfilled/partial/maker rules', () => {
    const baseTs = 1700000000;
    const exec: Candle[] = [];
    for (let i = 0; i < 85; i++) {
      const p = 100 + Math.sin(i * 0.4) * 0.25;
      exec.push({
        time: baseTs + i * 3600,
        open: p,
        high: p + 0.35,
        low: p - 0.35,
        close: p + 0.05,
        volume: 1000,
      });
    }
    // Bar 70: sharp drop + deep lower rejection wick + 4.5x volume spike -> triggers LONG DELTA_CLIMAX
    exec[70] = {
      time: baseTs + 70 * 3600,
      open: 98.4,
      high: 98.6,
      low: 96.4,
      close: 98.2,
      volume: 4500,
    };
    // Bars 71..84: price rallies immediately without retesting limit -> cancels unfilled & logs missed winner!
    for (let i = 71; i < 85; i++) {
      const base = 98.7 + (i - 71) * 0.7;
      exec[i] = {
        time: baseTs + i * 3600,
        open: base,
        high: base + 0.6,
        low: base - 0.05,
        close: base + 0.5,
        volume: 1100,
      };
    }

    const ds: ReplayDataset = {
      symbol: 'TESTUSDT',
      timeframe: '1h',
      directionTimeframe: '4h',
      macroTimeframe: '1d',
      execCandles: exec,
      htf1hCandles: exec,
    };

    const marketRes = runUnifiedReplay([ds], {
      strategies: ['DELTA_CLIMAX'],
      settings: {},
      enforceRegimeMatrix: false,
      costModel: COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW,
      experiment: { name: 'MKT', executionMethod: 'MARKET_NEXT_OPEN' },
    });

    const limitRes = runUnifiedReplay([ds], {
      strategies: ['DELTA_CLIMAX'],
      settings: {},
      enforceRegimeMatrix: false,
      costModel: COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW,
      experiment: { name: 'LIM', executionMethod: 'LIMIT_RETEST', limitRetestOffsetR: 0.3, limitRetestTtlBars: 3 },
    });

    expect(marketRes.executionDiagnostics.isEstimateWithoutOrderBook).toBe(false);
    expect(limitRes.executionDiagnostics.isEstimateWithoutOrderBook).toBe(true);
    expect(marketRes.overall.trades).toBeGreaterThanOrEqual(1);
    expect(limitRes.executionDiagnostics.ordersCancelledUnfilled).toBeGreaterThanOrEqual(1);
    expect(limitRes.executionDiagnostics.missedWinnersCount).toBeGreaterThanOrEqual(1);
  });

  it('3. Dataset validator detects gaps, duplicates, and corrupt OHLC bars accurately', () => {
    const baseTs = 1700000000;
    const c: Candle[] = [
      { time: baseTs, open: 100, high: 102, low: 99, close: 101, volume: 10 },
      { time: baseTs + 3600, open: 101, high: 103, low: 100, close: 102, volume: 10 },
      { time: baseTs + 3600, open: 101, high: 103, low: 100, close: 102, volume: 10 }, // duplicate
      { time: baseTs + 3 * 3600, open: 102, high: 100, low: 105, close: 102, volume: 10 }, // 1 missing bar + corrupt OHLC
    ];
    const rep = validateReplayDatasets([
      { symbol: 'TESTUSDT', timeframe: '1h', execCandles: c, htf1hCandles: c, htf4hCandles: c },
    ]);
    expect(rep.totalMissingBars).toBe(1);
    expect(rep.totalDuplicateBars).toBe(1);
    expect(rep.totalCorruptBars).toBe(1);
  });

  it('4. Statistical confidence, outlier dependence, and 7-criteria Acceptance Gate work accurately', () => {
    const ci = wilsonWinRateCI95Pct(55, 100);
    expect(ci.point).toBe(55);
    expect(ci.lower95).toBeGreaterThan(44);
    expect(ci.upper95).toBeLessThan(66);

    // Build synthetic trades where 1 giant outlier accounts for >50% of profit -> must fail single-trade dependence!
    const fakeTrades: any[] = [];
    for (let i = 0; i < 45; i++) {
      fakeTrades.push({
        entryTimeSec: 1700000000 + i * 10000,
        exitTimeSec: 1700000000 + i * 10000 + 3600,
        netPnlR: i === 0 ? 15.0 : i % 2 === 0 ? 0.4 : -0.7,
      });
    }
    const out = computeOutlierDependence(fakeTrades);
    expect(out.dependentOnSingleTrade).toBe(true);
    expect(out.netExcludingBest1R).toBeLessThan(0);

    const stats = computeStatisticalSummary(fakeTrades, 200);
    expect(stats.effectiveIndependentClusters).toBe(45);

    const gate = evaluateAcceptanceCriteria({
      oosOverall: {
        trades: 45,
        wins: 23,
        losses: 22,
        winRatePct: 51.1,
        grossProfitR: 12,
        totalCostR: 4,
        feeCostR: 1,
        slippageCostR: 2.5,
        fundingCostR: 0.5,
        netProfitR: out.netProfitR,
        expectancyR: out.netProfitR / 45,
        profitFactor: 1.5,
        avgWinR: 1.0,
        avgLossR: -0.7,
        payoffRatio: 1.4,
        maxDrawdownR: 3,
        maxConsecutiveWins: 3,
        maxConsecutiveLosses: 3,
        avgHoldMinutes: 120,
        avgStopDistancePct: 1.2,
        avgCostShareOf1RPct: 15,
        avgMfeR: 1.5,
        avgMaeR: 0.6,
        avgCaptureEfficiency: 0.5,
      },
      oosTrades: fakeTrades,
      profitableFoldsPct: 80,
      oosNetExpectancyAt15Bps: 0.05,
    });
    expect(gate.criteria.notSingleTradeDependent.pass).toBe(false);
    expect(gate.passedAll).toBe(false);
  });
});
