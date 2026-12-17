import { describe, it, expect } from 'vitest';
import { CoinDcxSimulator } from '../../server/services/CoinDcxSimulator';
import { consolidateAndDeduplicateTradeLogs } from '../../src/shared/tradeLogUtils';

describe('Realized Profit After Fee Deduction Accuracy', () => {
  it('deducts exact entry + exit + GST + funding fees and satisfies gross - total_fees === net', () => {
    const sim = new CoinDcxSimulator();
    sim.setFeeSchedule(0.05, 18); // 0.05% taker + 18% GST = 0.059% per side

    const usdtRate = 100;
    const fill = sim.simulateOrderFill('SOLUSDT', 'LONG', 1, 100, 20, usdtRate);
    // Entry notional ~₹10,002 -> entry fee ~₹5.90
    expect(fill.feeEntryInr).toBeCloseTo(5.9, 1);

    const pos = {
      symbol: 'SOLUSDT',
      direction: 'LONG',
      quantity: 1,
      entry_price: fill.fillPrice,
      allocated_balance: 500,
      leverage: 20,
      fee_entry: fill.feeEntryInr,
      time_open: new Date().toISOString()
    };

    const close = sim.calculateSimulatedClose(pos, 102, usdtRate, 'TP1');
    expect(close.entryFeeInr).toBe(fill.feeEntryInr);
    expect(close.exitFeeInr).toBeGreaterThan(5.9);
    expect(Number((close.entryFeeInr + close.exitFeeInr + close.fundingFeeInr).toFixed(2))).toBe(close.totalFeesInr);
    expect(Number((close.grossPnlInr - close.totalFeesInr).toFixed(2))).toBe(close.netPnlInr);
    expect(close.netPnlInr).toBeLessThan(close.grossPnlInr);
  });

  it('never skips entry fee when live position has fee_entry === 0 (un-prorated)', () => {
    const sim = new CoinDcxSimulator();
    sim.setFeeSchedule(0.05, 18);

    const pos = {
      symbol: 'BTCUSDT',
      direction: 'SHORT',
      quantity: 0.1,
      entry_price: 1000,
      allocated_balance: 500,
      leverage: 20,
      fee_entry: 0, // Legacy/live position without recorded entry fee
      time_open: new Date().toISOString()
    };

    const close = sim.calculateSimulatedClose(pos, 990, 100, 'TP1', { applySlippage: false });
    expect(close.exitPrice).toBe(990);
    // Entry notional = 0.1 * 1000 * 100 = ₹10,000 -> entry fee = ₹5.90
    expect(close.entryFeeInr).toBeCloseTo(5.9, 1);
    expect(close.exitFeeInr).toBeCloseTo(5.84, 1);
    expect(Number((close.grossPnlInr - close.totalFeesInr).toFixed(2))).toBe(close.netPnlInr);
  });

  it('pro-rates entry fee across partial scale-outs and final close so total entry fee equals 100% (never 2x-3x)', () => {
    const sim = new CoinDcxSimulator();
    sim.setFeeSchedule(0.05, 18);

    const totalQty = 10;
    const totalAllocated = 200;
    const totalEntryFee = 5.90;
    const usdtRate = 100;

    // Leg 1: Close 25%
    const frac1 = 0.25;
    const fee1 = Number((totalEntryFee * frac1).toFixed(2));
    const remFee1 = Number((totalEntryFee - fee1).toFixed(2));
    const leg1 = sim.calculateSimulatedClose(
      {
        symbol: 'ETHUSDT',
        direction: 'LONG',
        quantity: totalQty * frac1,
        entry_price: 100,
        allocated_balance: totalAllocated * frac1,
        leverage: 5,
        fee_entry: fee1,
        fee_entry_prorated: true,
        time_open: new Date().toISOString()
      },
      103,
      usdtRate,
      'FIB_1.618_PARTIAL',
      { applySlippage: false }
    );

    // Leg 2: Close 40% of remaining (30% of original)
    const frac2OfRem = 3 / 7.5;
    const fee2 = Number((remFee1 * frac2OfRem).toFixed(2));
    const remFee2 = Number((remFee1 - fee2).toFixed(2));
    const leg2 = sim.calculateSimulatedClose(
      {
        symbol: 'ETHUSDT',
        direction: 'LONG',
        quantity: 3,
        entry_price: 100,
        allocated_balance: 60,
        leverage: 5,
        fee_entry: fee2,
        fee_entry_prorated: true,
        time_open: new Date().toISOString()
      },
      105,
      usdtRate,
      'FIB_2.272_PARTIAL',
      { applySlippage: false }
    );

    // Leg 3: Final close of remaining 45%
    const leg3 = sim.calculateSimulatedClose(
      {
        symbol: 'ETHUSDT',
        direction: 'LONG',
        quantity: 4.5,
        entry_price: 100,
        allocated_balance: 90,
        leverage: 5,
        fee_entry: remFee2,
        fee_entry_prorated: true,
        time_open: new Date().toISOString()
      },
      101,
      usdtRate,
      'TRAIL_BE',
      { applySlippage: false }
    );

    const sumEntryFees = Number((leg1.entryFeeInr + leg2.entryFeeInr + leg3.entryFeeInr).toFixed(2));
    expect(sumEntryFees).toBe(totalEntryFee);

    // Consolidate all 3 legs and verify fee & profit rollup + ROI accuracy
    const consolidated = consolidateAndDeduplicateTradeLogs([
      {
        id: 'pos_1_fib1618_1001',
        parent_position_id: 'pos_1',
        symbol: 'ETHUSDT',
        direction: 'LONG',
        profit: leg1.netPnlInr,
        gross_profit: leg1.grossPnlInr,
        fee_entry: leg1.entryFeeInr,
        fee_exit: leg1.exitFeeInr,
        funding_fee: leg1.fundingFeeInr,
        total_fees: leg1.totalFeesInr,
        allocated_balance: 50,
        pct_return: leg1.netReturnPct,
        exit_reason: 'FIB_1.618_PARTIAL',
        time_close: '2026-12-03T10:00:00.000Z'
      },
      {
        id: 'pos_1_fib2272_1002',
        parent_position_id: 'pos_1',
        symbol: 'ETHUSDT',
        direction: 'LONG',
        profit: leg2.netPnlInr,
        gross_profit: leg2.grossPnlInr,
        fee_entry: leg2.entryFeeInr,
        fee_exit: leg2.exitFeeInr,
        funding_fee: leg2.fundingFeeInr,
        total_fees: leg2.totalFeesInr,
        allocated_balance: 60,
        pct_return: leg2.netReturnPct,
        exit_reason: 'FIB_2.272_PARTIAL',
        time_close: '2026-12-03T10:30:00.000Z'
      },
      {
        id: 'pos_1',
        symbol: 'ETHUSDT',
        direction: 'LONG',
        profit: leg3.netPnlInr,
        gross_profit: leg3.grossPnlInr,
        fee_entry: leg3.entryFeeInr,
        fee_exit: leg3.exitFeeInr,
        funding_fee: leg3.fundingFeeInr,
        total_fees: leg3.totalFeesInr,
        allocated_balance: 90,
        pct_return: leg3.netReturnPct,
        exit_reason: 'TRAIL_BE',
        time_close: '2026-12-03T11:00:00.000Z'
      }
    ]);

    expect(consolidated).toHaveLength(1);
    const trade = consolidated[0];
    expect(trade.fee_entry).toBeCloseTo(totalEntryFee, 2);
    expect(trade.allocated_balance).toBe(200);
    expect(Number((trade.fee_entry + trade.fee_exit + trade.funding_fee).toFixed(2))).toBeCloseTo(trade.total_fees, 2);
    expect(Number((trade.gross_profit - trade.total_fees).toFixed(2))).toBeCloseTo(trade.profit, 2);
    expect(trade.pct_return).toBeCloseTo((trade.profit / 200) * 100, 1);
  });

  it('defensively scales un-prorated fee_entry by remaining fraction on legacy partially-closed positions', () => {
    const sim = new CoinDcxSimulator();
    sim.setFeeSchedule(0.05, 18);

    // Mirrors FETUSDT scenario where 40% closed via legacy path leaving 60% open with original full fee_entry untouched
    const pos = {
      symbol: 'FETUSDT',
      direction: 'SHORT',
      quantity: 181.2,
      original_quantity: 302,
      entry_price: 0.119076,
      allocated_balance: 74.35,
      leverage: 30,
      fee_entry: 2.19,
      // fee_entry_prorated intentionally omitted/false
      time_open: new Date().toISOString()
    };

    const close = sim.calculateSimulatedClose(pos, 0.117915, 102.62, 'TRAIL_BE', { applySlippage: false });
    // Should charge 60% of ₹2.19 = ₹1.31 instead of full ₹2.19
    expect(close.entryFeeInr).toBeCloseTo(1.31, 2);
    expect(Number((close.grossPnlInr - close.totalFeesInr).toFixed(2))).toBe(close.netPnlInr);
  });
});
