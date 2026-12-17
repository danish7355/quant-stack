import { describe, it, expect } from 'vitest';
import {
  consolidateAndDeduplicateTradeLogs,
  deduplicateRawTradeLogs,
  extractParentTradeId,
} from '../../src/shared/tradeLogUtils.js';
import { ExecutionAnalyticsService } from '../../server/services/ExecutionAnalyticsService.js';

describe('Trade Log Retention, Deduplication & Consolidation', () => {
  it('extracts parent IDs from explicit fields, _tp suffixes, and _fib_ suffixes', () => {
    expect(
      extractParentTradeId({
        id: 'sig_123_abc_tp1_1796000001',
        parent_position_id: 'sig_123_abc',
      })
    ).toBe('sig_123_abc');

    expect(
      extractParentTradeId({
        id: 'sig_123_abc_tp2_1796000002',
      })
    ).toBe('sig_123_abc');

    expect(
      extractParentTradeId({
        id: 'sig_123_abc_fib_1272_partial_1796000003',
      })
    ).toBe('sig_123_abc');

    expect(
      extractParentTradeId({
        id: 'sig_123_abc',
        parent_position_id: 'sig_123_abc',
      })
    ).toBeNull();
  });

  it('deduplicates overlapping Firestore + disk raw rows without double-counting', () => {
    const row1 = { id: 't1', symbol: 'BTCUSDT', profit: 50, time_close: '2026-11-30T10:00:00Z' };
    const row2 = { id: 't2', symbol: 'ETHUSDT', profit: -20, time_close: '2026-11-30T11:00:00Z' };
    const combined = [row1, row2, { ...row1 }, { ...row2 }];

    const deduped = deduplicateRawTradeLogs(combined);
    expect(deduped).toHaveLength(2);
    const total = deduped.reduce((s, r) => s + r.profit, 0);
    expect(total).toBeCloseTo(30, 4);
  });

  it('consolidates _tp and _fib_ partials with parent close, strips parent_position_id, and is idempotent', () => {
    const raw = [
      {
        id: 'sig_eth_1_tp1_1001',
        parent_position_id: 'sig_eth_1',
        symbol: 'ETHUSDT',
        strategy: 'TREND_PULLBACK',
        profit: 38.65,
        gross_profit: 41.0,
        total_fees: 2.35,
        allocated_balance: 80,
        exit_reason: 'TP1_PARTIAL',
        time_open: '2026-11-30T13:00:00Z',
        time_close: '2026-11-30T13:58:00Z',
      },
      {
        id: 'sig_eth_1_fib_1272_partial_1002',
        symbol: 'ETHUSDT',
        strategy: 'TREND_PULLBACK',
        profit: 37.76,
        gross_profit: 40.0,
        total_fees: 2.24,
        allocated_balance: 60,
        exit_reason: 'FIB_1.272_PARTIAL',
        time_open: '2026-11-30T13:00:00Z',
        time_close: '2026-11-30T14:16:00Z',
      },
      {
        id: 'sig_eth_1',
        symbol: 'ETHUSDT',
        strategy: 'TREND_PULLBACK',
        profit: 9.26,
        gross_profit: 11.0,
        total_fees: 1.74,
        allocated_balance: 60,
        exit_reason: 'TRAIL_BE',
        time_open: '2026-11-30T13:00:00Z',
        time_close: '2026-11-30T14:30:00Z',
      },
    ];

    const once = consolidateAndDeduplicateTradeLogs(raw);
    expect(once).toHaveLength(1);
    expect(once[0].id).toBe('sig_eth_1');
    expect(once[0].profit).toBeCloseTo(85.67, 2);
    expect(once[0].gross_profit).toBeCloseTo(92.0, 2);
    expect(once[0].total_fees).toBeCloseTo(6.33, 2);
    expect(once[0].exit_reason).toBe('TRAIL_BE');
    expect(once[0].parent_position_id).toBeUndefined();
    expect(once[0].parentPositionId).toBeUndefined();

    // Idempotency: running consolidation a second time (e.g. backend -> frontend) keeps exact totals
    const twice = consolidateAndDeduplicateTradeLogs(once);
    expect(twice).toHaveLength(1);
    expect(twice[0].profit).toBeCloseTo(85.67, 2);
  });

  it('preserves ALL trades beyond 2,500 rows with zero truncation of cumulative Realized P&L', () => {
    const rows: any[] = [];
    let expectedSum = 0;
    const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);

    for (let i = 0; i < 2600; i++) {
      const profit = i % 3 === 0 ? -15.5 : 22.25;
      expectedSum += profit;
      rows.push({
        id: `trade_${i}`,
        symbol: 'SOLUSDT',
        strategy: 'VCB',
        profit,
        gross_profit: profit + 1.5,
        total_fees: 1.5,
        time_open: new Date(baseMs + i * 60000).toISOString(),
        time_close: new Date(baseMs + i * 60000 + 30000).toISOString(),
      });
    }

    const consolidated = consolidateAndDeduplicateTradeLogs(rows);
    expect(consolidated).toHaveLength(2600);
    const actualSum = consolidated.reduce((s, r) => s + r.profit, 0);
    expect(actualSum).toBeCloseTo(expectedSum, 2);
  });

  it('ExecutionAnalyticsService counts trades with partial TP/Fib closes accurately in executedCount & wins', () => {
    const svc = new ExecutionAnalyticsService();
    const nowIso = new Date().toISOString();
    const rawLogs = [
      {
        id: 'sig_swarms_fib_1272_partial_1',
        parent_position_id: 'sig_swarms',
        symbol: 'SWARMSUSDT',
        strategy: 'TREND_PULLBACK',
        profit: 14.73,
        exit_reason: 'FIB_1.272_PARTIAL',
        time_open: nowIso,
        time_close: nowIso,
      },
      {
        id: 'sig_swarms',
        symbol: 'SWARMSUSDT',
        strategy: 'TREND_PULLBACK',
        profit: 26.23,
        exit_reason: 'TRAIL_BE',
        time_open: nowIso,
        time_close: nowIso,
      },
    ];

    const consolidated = consolidateAndDeduplicateTradeLogs(rawLogs);
    const report = svc.buildReport({
      window: 'all',
      activeStrategies: ['TREND_PULLBACK'],
      tradeLogsOverride: consolidated,
      scanLogsOverride: [],
      auditLogsOverride: [],
    });

    const tp = report.strategies.find((s) => s.strategy === 'TREND_PULLBACK');
    expect(tp).toBeDefined();
    expect(tp!.executedCount).toBe(1);
    expect(tp!.winRatePct).toBe(100);
    expect(tp!.netProfit).toBeCloseTo(40.96, 2);
  });
});
