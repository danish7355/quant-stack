import { describe, it, expect } from 'vitest';
import {
  computeAdverseSlippageBps,
  computeBasisBps,
  buildEntryTelemetryFields,
  buildCloseTelemetryFields,
} from '../executionTelemetry.js';

describe('executionTelemetry (Phase 3A Deliverable 5 — Logging-Only)', () => {
  it('computes adverse slippage bps with consistent sign for LONG and SHORT entries/exits', () => {
    // LONG entry filled 0.10% higher = +10 bps adverse slippage
    expect(computeAdverseSlippageBps('LONG', 'ENTRY', 100, 100.1)).toBeCloseTo(10, 2);
    // LONG entry filled 0.05% lower = -5 bps (price improvement)
    expect(computeAdverseSlippageBps('LONG', 'ENTRY', 100, 99.95)).toBeCloseTo(-5, 2);
    // SHORT entry filled 0.10% lower = +10 bps adverse slippage
    expect(computeAdverseSlippageBps('SHORT', 'ENTRY', 100, 99.9)).toBeCloseTo(10, 2);
    // LONG exit filled 0.15% lower = +15 bps adverse slippage
    expect(computeAdverseSlippageBps('LONG', 'EXIT', 100, 99.85)).toBeCloseTo(15, 2);
    // SHORT exit filled 0.20% higher = +20 bps adverse slippage
    expect(computeAdverseSlippageBps('SHORT', 'EXIT', 100, 100.2)).toBeCloseTo(20, 2);
  });

  it('computes Binance vs CoinSwitch basis difference in bps', () => {
    // CoinSwitch traded 8 bps above Binance reference
    expect(computeBasisBps(2500, 2502)).toBeCloseTo(8, 2);
    // CoinSwitch traded 4 bps below Binance reference
    expect(computeBasisBps(2500, 2499)).toBeCloseTo(-4, 2);
    expect(computeBasisBps(null, 2500)).toBeNull();
  });

  it('builds verified live close telemetry with actual exchange fees and reconciled INR PnL', () => {
    // Matches the real verified BNBUSDT CoinSwitch DMA trade from our API probe
    const fields = buildCloseTelemetryFields({
      direction: 'SHORT',
      signalExitPrice: 440.15,
      binanceExitRefPrice: 440.1,
      actualExitFillPrice: 440.21,
      actualEntryFeeUsdt: 0.004627,
      actualExitFeeUsdt: 0.004622,
      actualFundingUsdt: 0,
      exchangeClosedPnlUsdt: 0.0183,
      usdtToInrRate: 98.5,
      isInr: true,
      isLive: true,
      isReconciliationClose: true,
    });

    expect(fields.fill_verification).toBe('VERIFIED_EXCHANGE');
    expect(fields.fee_source).toBe('ACTUAL_EXCHANGE');
    expect(fields.realized_exit_slippage_bps).toBeCloseTo(1.36, 1);
    expect(fields.binance_coinswitch_exit_basis_bps).toBeCloseTo(2.5, 1);
    expect(fields.exchange_reconciled_pnl_usdt).toBeCloseTo(0.0183, 4);
    expect(fields.exchange_reconciled_pnl_inr).toBeCloseTo(1.8, 1);
    expect(fields.actual_exchange_fee_exit).toBeCloseTo(0.4553, 3);
  });

  it('tags reconciliation close without exchange fill as INFERRED_RECONCILIATION and ESTIMATED fees', () => {
    const fields = buildCloseTelemetryFields({
      direction: 'LONG',
      signalExitPrice: 100,
      binanceExitRefPrice: 100.05,
      actualExitFillPrice: null,
      isLive: true,
      isReconciliationClose: true,
    });

    expect(fields.fill_verification).toBe('INFERRED_RECONCILIATION');
    expect(fields.fee_source).toBe('ESTIMATED');
    expect(fields.realized_exit_slippage_bps).toBeNull();
  });

  it('builds entry telemetry safely even when exchange fee is unavailable', () => {
    const entry = buildEntryTelemetryFields({
      direction: 'LONG',
      signalEntryPrice: 2000,
      binanceRefPrice: 1999.5,
      actualFillPrice: 2001,
      actualEntryFeeUsdt: null,
      isInr: true,
      usdtToInrRate: 98,
    });
    expect(entry.realized_entry_slippage_bps).toBeCloseTo(5, 2);
    expect(entry.binance_coinswitch_entry_basis_bps).toBeCloseTo(7.5, 1);
    expect(entry.actual_exchange_fee_entry).toBeNull();
  });
});
