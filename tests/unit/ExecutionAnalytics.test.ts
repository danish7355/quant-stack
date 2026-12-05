import { describe, it, expect } from 'vitest';
import { ExecutionAnalyticsService } from '../../server/services/ExecutionAnalyticsService.js';

describe('ExecutionAnalyticsService', () => {
  it('computes accurate latency percentiles and detects starved vs underperforming vs healthy strategies', () => {
    const svc = new ExecutionAnalyticsService();

    // Cycle 1 with beginScanCycle -> recordStrategyEvaluation -> recordScanCycle
    svc.beginScanCycle();
    for (let i = 0; i < 40; i++) {
      svc.recordStrategyEvaluation('TREND_PULLBACK', 'BTCUSDT', 8 + (i % 5), i < 4, i >= 4 ? 'WAITING_FOR_FAVORABLE_REGIME' : undefined);
    }
    for (let i = 0; i < 40; i++) {
      svc.recordStrategyEvaluation('MULTICOIN_SCALPER_PRO', 'ETHUSDT', i === 39 ? 140 : 12 + (i % 4), i < 3);
    }
    for (let i = 0; i < 30; i++) {
      svc.recordStrategyEvaluation('ORDER_BLOCK', 'SOLUSDT', 18 + (i % 6), false, 'OB_INVALIDATED');
    }
    for (let i = 0; i < 40; i++) {
      svc.recordStrategyEvaluation('COIL_BREAKOUT', 'BNBUSDT', 15, i < 8);
    }
    svc.recordScanCycle(420.5, 50, ['TREND_PULLBACK', 'ORDER_BLOCK', 'MULTICOIN_SCALPER_PRO', 'COIL_BREAKOUT'], 2);

    // Cycle 2
    svc.beginScanCycle();
    svc.recordScanCycle(510.2, 50, ['TREND_PULLBACK', 'ORDER_BLOCK', 'MULTICOIN_SCALPER_PRO', 'COIL_BREAKOUT'], 1);

    for (let i = 0; i < 4; i++) {
      svc.recordOrderExecution('TREND_PULLBACK', 'BTCUSDT', 'LONG', 10, 45 + i * 5, 55 + i * 5, true);
    }
    for (let i = 0; i < 3; i++) {
      svc.recordOrderExecution('MULTICOIN_SCALPER_PRO', 'ETHUSDT', 'LONG', 13, 60, 73, true);
    }
    for (let i = 0; i < 7; i++) {
      svc.recordGateBlock('COIL_BREAKOUT', 'BNBUSDT', 'LONG', 'Gate 5 Failed: 4H HTF misaligned', 80);
    }
    svc.recordOrderExecution('COIL_BREAKOUT', 'BNBUSDT', 'LONG', 15, 90, 105, true);

    const report = svc.buildReport({
      window: '24h',
      activeStrategies: ['TREND_PULLBACK', 'MULTICOIN_SCALPER_PRO', 'ORDER_BLOCK', 'COIL_BREAKOUT'],
      deletedStrategies: ['BINANCE_COMPOSITE'],
      activeRegime: 'TRENDING_UP',
      scanIntervalSec: 5,
      coinUniverseSize: 50,
      currencySymbol: '₹',
      tradeLogsOverride: [],
      scanLogsOverride: [],
      auditLogsOverride: [],
    });

    const byId = new Map(report.strategies.map((s) => [s.strategy, s]));

    const tp = byId.get('TREND_PULLBACK')!;
    const scalper = byId.get('MULTICOIN_SCALPER_PRO')!;
    const ob = byId.get('ORDER_BLOCK')!;
    const coil = byId.get('COIL_BREAKOUT')!;

    expect(tp.opportunityStatus).toBe('HEALTHY');
    expect(tp.executedCount).toBe(4);
    expect(tp.scansCount).toBe(40);
    expect(tp.executionsPer1000Scans).toBe(100);
    expect(tp.avgEvalLatencyMs).toBeGreaterThan(7);
    expect(tp.p95EvalLatencyMs).toBeGreaterThanOrEqual(tp.p50EvalLatencyMs!);
    expect(tp.avgDispatchLatencyMs).toBeCloseTo(52.5, 1);

    // Tail latency spike captured in p99 & max
    expect(scalper.p99EvalLatencyMs).toBe(140);
    expect(scalper.maxEvalLatencyMs).toBe(140);

    expect(ob.opportunityStatus).toBe('STARVED');
    expect(ob.executedCount).toBe(0);
    expect(ob.scansCount).toBe(30);
    expect(ob.topBlockers[0].reason).toBe('Order Block Invalidated');

    expect(coil.opportunityStatus).toBe('UNDERPERFORMING');
    expect(coil.gateBlockedCount).toBe(7);
    expect(coil.gateBlockRatePct).toBeGreaterThanOrEqual(70);

    expect(report.summary.starvedCount).toBe(1);
    expect(report.summary.underperformingCount).toBe(1);
    expect(report.summary.healthyActiveCount).toBe(2);
    expect(report.summary.totalScanCycles).toBe(2);
    expect(report.summary.avgCycleDurationMs).toBeCloseTo(465.4, 0);
    expect(report.summary.cycleUtilizationPct).toBeCloseTo(9.3, 0);
    expect(report.flaggedStrategies.map((f) => f.strategy)).toEqual(['ORDER_BLOCK', 'COIL_BREAKOUT']);
  });

  it('does not inflate gateBlocked from strategy-level no-setup audits or report bogus 1000/1k yield for pre-telemetry trades', () => {
    const svc = new ExecutionAnalyticsService();
    const nowIso = new Date(Date.now() - 3600_000).toISOString();

    const report = svc.buildReport({
      window: '7d',
      activeStrategies: ['TREND_PULLBACK'],
      activeRegime: 'TRENDING_UP',
      scanIntervalSec: 5,
      tradeLogsOverride: [
        { id: 't1', strategy: 'COIL_BREAKOUT', symbol: 'BTCUSDT', profit: 120, time_open: nowIso, time_close: nowIso },
        { id: 't2', strategy: 'COIL_BREAKOUT', symbol: 'ETHUSDT', profit: 80, time_open: nowIso, time_close: nowIso },
      ],
      scanLogsOverride: [],
      auditLogsOverride: [
        // Strategy-internal rejection logged with stage=GATE should NOT count as downstream gateBlocked
        { createdAt: nowIso, strategy: 'TREND_PULLBACK', stage: 'GATE', decision: 'REJECT', rejectionReasons: ['WAITING_FOR_FAVORABLE_REGIME'] },
        { createdAt: nowIso, strategy: 'TREND_PULLBACK', stage: 'GATE', decision: 'REJECT', rejectionReasons: ['Market regime is RANGING'] },
        // Real downstream execution gate SHOULD count as gateBlocked
        { createdAt: nowIso, strategy: 'TREND_PULLBACK', stage: 'GATE', decision: 'REJECT', rejectionReasons: ['Gate 5 Failed: 4H HTF Bearish'] },
      ],
    });

    const byId = new Map(report.strategies.map((s) => [s.strategy, s]));
    const tp = byId.get('TREND_PULLBACK')!;
    const coil = byId.get('COIL_BREAKOUT')!;

    expect(tp.gateBlockedCount).toBe(1);
    expect(tp.signalsTriggered).toBe(1);

    // Pre-telemetry historical trades must not create bogus 1000/1k yield
    expect(coil.executedCount).toBe(2);
    expect(coil.scansCount).toBe(0);
    expect(coil.executionsPer1000Scans).toBeNull();
    expect(coil.executionRatePct).toBeNull();
  });
});
