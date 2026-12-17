import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { analyzeTradeLogAccuracy } from '../tradeLogUtils.js';

describe('analyzeTradeLogAccuracy (Phase 3A Deliverable 4)', () => {
  it('groups partial exits with parent position and separates orphan partials', () => {
    const rawLogs = [
      // Parent + 2 partials
      {
        id: 'pos-1-part-1',
        parent_position_id: 'pos-1',
        symbol: 'ETHUSDT',
        direction: 'LONG',
        strategy: 'TREND_PULLBACK',
        is_simulation: false,
        margin_currency: 'INR',
        currency_symbol: '₹',
        exit_reason: 'TP1_PARTIAL',
        profit: 45,
        gross_profit: 50,
        total_fees: 5,
        fee_entry: 2.5,
        fee_exit: 2.5,
        allocated_balance: 500,
        time_open: '2026-04-08T10:00:00.000Z',
        time_close: '2026-04-08T11:00:00.000Z',
      },
      {
        id: 'pos-1',
        symbol: 'ETHUSDT',
        direction: 'LONG',
        strategy: 'TREND_PULLBACK',
        is_simulation: false,
        margin_currency: 'INR',
        currency_symbol: '₹',
        exit_reason: 'BE_STOP',
        profit: -5,
        gross_profit: 0,
        total_fees: 5,
        fee_entry: 2.5,
        fee_exit: 2.5,
        allocated_balance: 500,
        mfe: 1.8,
        mae: 0.4,
        actual_exit_fill_price: 2510,
        fee_source: 'ACTUAL_EXCHANGE',
        fill_verification: 'VERIFIED_EXCHANGE',
        time_open: '2026-04-08T10:00:00.000Z',
        time_close: '2026-04-08T12:00:00.000Z',
      },
      // Orphan partial whose parent never closed
      {
        id: 'orphan-99-part-1',
        parent_position_id: 'orphan-99',
        symbol: 'SOLUSDT',
        direction: 'SHORT',
        strategy: 'VCB',
        is_simulation: false,
        margin_currency: 'INR',
        currency_symbol: '₹',
        exit_reason: 'FIB_PARTIAL_1',
        profit: 18,
        gross_profit: 20,
        total_fees: 2,
        allocated_balance: 300,
        time_open: '2026-04-08T08:00:00.000Z',
        time_close: '2026-04-08T09:00:00.000Z',
      },
    ];

    const report = analyzeTradeLogAccuracy(rawLogs);
    expect(report.closedPositions.length).toBe(1);
    expect(report.orphanPartials.length).toBe(1);

    const parent = report.closedPositions[0];
    expect(parent.id).toBe('pos-1');
    expect(parent.partialCount).toBe(1);
    expect(parent.profit).toBeCloseTo(40, 4);
    expect(parent.grossProfit).toBeCloseTo(50, 4);
    expect(parent.totalFees).toBeCloseTo(10, 4);
    expect(parent.isOrphanPartial).toBe(false);
    expect(parent.fillVerification).toBe('VERIFIED_EXCHANGE');
    expect(parent.feeSource).toBe('ACTUAL_EXCHANGE');

    const orphan = report.orphanPartials[0];
    expect(orphan.id).toBe('orphan-99');
    expect(orphan.isOrphanPartial).toBe(true);
    expect(orphan.profit).toBeCloseTo(18, 4);

    // Orphan partial must NOT contaminate closedPositions aggregates
    expect(report.segments.liveAll.trades).toBe(1);
    expect(report.segments.liveAll.netProfit).toBeCloseTo(40, 2);
  });

  it('distinguishes manual vs automated, inferred vs verified fills, and actual vs estimated fees', () => {
    const rawLogs = [
      {
        id: 'live-inferred-1',
        symbol: 'BNBUSDT',
        direction: 'SHORT',
        strategy: 'RANGE_REGIME_V1',
        is_simulation: false,
        exit_reason: 'EXCHANGE_SL',
        execution_state: 'CLOSED_BY_RECONCILIATION',
        profit: -25,
        gross_profit: -21,
        total_fees: 4,
        time_close: '2026-04-08T10:00:00.000Z',
      },
      {
        id: 'live-manual-1',
        symbol: 'XRPUSDT',
        direction: 'LONG',
        strategy: 'COIL_BREAKOUT',
        is_simulation: false,
        exit_reason: 'MANUAL_CLOSE',
        profit: 30,
        gross_profit: 33,
        total_fees: 3,
        actual_exit_fill_price: 2.15,
        actual_exchange_fee_exit: 1.5,
        time_close: '2026-04-08T11:00:00.000Z',
      },
      {
        id: 'paper-auto-1',
        symbol: 'BTCUSDT',
        direction: 'LONG',
        strategy: 'TREND_PULLBACK',
        is_simulation: true,
        exit_reason: 'TP2_HIT',
        profit: 120,
        gross_profit: 125,
        total_fees: 5,
        time_close: '2026-04-08T12:00:00.000Z',
      },
    ];

    const report = analyzeTradeLogAccuracy(rawLogs);
    expect(report.inferredReconciliationCount).toBe(1);
    expect(report.actualFeeRecordCount).toBe(1);
    expect(report.estimatedFeeRecordCount).toBe(2);

    const inferred = report.closedPositions.find(t => t.id === 'live-inferred-1')!;
    expect(inferred.fillVerification).toBe('INFERRED_RECONCILIATION');
    expect(inferred.feeSource).toBe('ESTIMATED');
    expect(inferred.closeSource).toBe('AUTOMATED');

    const manual = report.closedPositions.find(t => t.id === 'live-manual-1')!;
    expect(manual.closeSource).toBe('MANUAL');
    expect(manual.fillVerification).toBe('VERIFIED_EXCHANGE');
    expect(manual.feeSource).toBe('ACTUAL_EXCHANGE');

    const paper = report.closedPositions.find(t => t.id === 'paper-auto-1')!;
    expect(paper.executionMode).toBe('PAPER');
    expect(paper.fillVerification).toBe('SIMULATED');

    // Inferred close must NOT appear in liveAutomatedVerified
    expect(report.segments.liveAutomated.trades).toBe(1);
    expect(report.segments.liveAutomatedVerified.trades).toBe(0);
    expect(report.segments.liveManual.trades).toBe(1);
    expect(report.segments.paperAutomated.trades).toBe(1);
  });

  it('normalizes legacy negative MFE/MAE anomalies without mutating raw source fields', () => {
    const rawLogs = [
      {
        id: 'legacy-neg-1',
        symbol: 'DOGEUSDT',
        direction: 'LONG',
        strategy: 'TREND_PULLBACK',
        is_simulation: true,
        exit_reason: 'SL_HIT',
        profit: -10,
        mfe: -0.25,
        mae: -0.92,
        time_close: '2026-04-08T10:00:00.000Z',
      },
    ];

    const report = analyzeTradeLogAccuracy(rawLogs);
    expect(report.legacyMfeMaeAnomalyCount).toBe(1);
    const t = report.closedPositions[0];
    expect(t.hasLegacyMfeMaeSignAnomaly).toBe(true);
    expect(t.rawMfe).toBe(-0.25);
    expect(t.rawMae).toBe(-0.92);
    expect(t.mfeRNormalized).toBe(0);
    expect(t.maeRNormalized).toBe(0);
    // Original source object was NOT mutated
    expect(rawLogs[0].mfe).toBe(-0.25);
    expect(rawLogs[0].mae).toBe(-0.92);
  });

  it('parses real data/trade_logs.jsonl non-destructively with consistent counts', () => {
    const logPath = path.join(process.cwd(), 'data', 'trade_logs.jsonl');
    if (!fs.existsSync(logPath)) return;
    const rawTextBefore = fs.readFileSync(logPath, 'utf-8');
    const rows = rawTextBefore
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => JSON.parse(l));

    const report = analyzeTradeLogAccuracy(rows);
    expect(report.rawRowCount).toBe(rows.length);
    expect(report.closedPositions.length).toBeGreaterThan(0);
    // Every normalized MFE/MAE must obey non-negative convention
    for (const pos of report.closedPositions) {
      if (pos.mfeRNormalized !== null) expect(pos.mfeRNormalized).toBeGreaterThanOrEqual(0);
      if (pos.maeRNormalized !== null) expect(pos.maeRNormalized).toBeGreaterThanOrEqual(0);
    }
    // Verify file was NOT altered
    expect(fs.readFileSync(logPath, 'utf-8')).toBe(rawTextBefore);
  });
});
