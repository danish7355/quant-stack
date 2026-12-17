import { describe, it, expect } from 'vitest';
import { evaluateProgressiveRunnerStop } from '../../src/shared/fibExtensionScaler.js';
import { ExecutionAdapter } from '../../server/services/ExecutionAdapter.js';

describe('Progressive Runner Profit-Locking & Dynamic ATR Trailing (Issue #2)', () => {
  it('does not move stop prematurely before 1.50R (preserves retest breathing room)', () => {
    const res = evaluateProgressiveRunnerStop({
      direction: 'SHORT',
      entryPrice: 44.42,
      currentSl: 44.3267, // already at BE after Fib 1.272
      initialSl: 45.1178, // 1R = 0.6978
      extremePrice: 43.539, // 1.26R
      exitPrice: 43.539,
      entryAtr: 0.2891,
      initialTpHit: true,
      roundTripFeePct: 0.16
    });
    expect(res).toBeNull();
  });

  it('locks meaningful profit between Fib 1.272 and Fib 2.0 (INJUSDT 1.53R reversal protection)', () => {
    // INJUSDT SHORT: entry 5.056, initialSl 5.150 (1R = 0.094 = 1.86%), hit Fib 1.272 (SL at BE 5.0466), peaked at 1.53R (4.912)
    const res = evaluateProgressiveRunnerStop({
      direction: 'SHORT',
      entryPrice: 5.056,
      currentSl: 5.0466,
      initialSl: 5.15,
      extremePrice: 4.912,
      exitPrice: 4.912,
      entryAtr: 0.045,
      initialTpHit: true,
      roundTripFeePct: 0.16
    });
    expect(res).not.toBeNull();
    // Should lock >= +0.50R above entry (much better than flat BE 5.0466)
    expect(res!.lockedR).toBeGreaterThanOrEqual(0.5);
    expect(res!.proposedNewSl).toBeLessThan(5.01);
    expect(res!.forceSync).toBe(true);
  });

  it('automatically protects big breakout gains hands-free (PIEVERSEUSDT +7.26% surge)', () => {
    // PIEVERSEUSDT LONG: entry 3.647, initialSl 3.567 (1R = 0.080 = 2.19%), SL stuck at BE 3.655, price surged +7.26% to 3.912 (3.31R)
    const res = evaluateProgressiveRunnerStop({
      direction: 'LONG',
      entryPrice: 3.647,
      currentSl: 3.655,
      initialSl: 3.567,
      extremePrice: 3.912,
      exitPrice: 3.912,
      entryAtr: 0.045,
      initialTpHit: true,
      roundTripFeePct: 0.16
    });
    expect(res).not.toBeNull();
    // Should ratchet SL far above BE (locking >= +2.0R / >= +4.4% profit automatically)
    expect(res!.peakR).toBeGreaterThanOrEqual(3.2);
    expect(res!.lockedR).toBeGreaterThanOrEqual(2.0);
    expect(res!.proposedNewSl).toBeGreaterThan(3.80);
    expect(res!.proposedNewSl).toBeLessThan(3.912);
    expect(res!.forceSync).toBe(true);
  });

  it('ratchets progressively higher on CRWVUSDT SHORT when Fib 2.0 is far away (3.8R)', () => {
    // CRWVUSDT SHORT: entry 44.42, initialSl 45.1178 (1R = 0.6978), entryAtr 0.2891
    const step1 = evaluateProgressiveRunnerStop({
      direction: 'SHORT',
      entryPrice: 44.42,
      currentSl: 44.3267,
      initialSl: 45.1178,
      extremePrice: 43.37, // 1.50R
      exitPrice: 43.37,
      entryAtr: 0.2891,
      initialTpHit: true
    });
    expect(step1).not.toBeNull();
    expect(step1!.proposedNewSl).toBeLessThan(44.10);

    const step2 = evaluateProgressiveRunnerStop({
      direction: 'SHORT',
      entryPrice: 44.42,
      currentSl: step1!.proposedNewSl,
      initialSl: 45.1178,
      extremePrice: 42.85, // 2.25R
      exitPrice: 42.85,
      entryAtr: 0.2891,
      initialTpHit: true
    });
    expect(step2).not.toBeNull();
    expect(step2!.proposedNewSl).toBeLessThan(step1!.proposedNewSl);
    expect(step2!.lockedR).toBeGreaterThanOrEqual(1.1);
  });

  it('strictly enforces monotonic SL (never loosens stop on pullback)', () => {
    const res = evaluateProgressiveRunnerStop({
      direction: 'LONG',
      entryPrice: 100,
      currentSl: 104.5, // already locked +2.25R
      initialSl: 98,    // 1R = 2
      extremePrice: 106,
      exitPrice: 104.8,
      entryAtr: 1.5,
      initialTpHit: true
    });
    expect(res).toBeNull();
  });
});

describe('Hard maxAutoLeverage Cap on CoinSwitch INR Orders (Issue #4)', () => {
  it('never bumps leverage to 21x-22x when lot rounding slightly exceeds INR margin budget', () => {
    const adapter = new ExecutionAdapter();
    adapter.setInrRiskCaps(200, 100, 20);
    // Mock exchange stepSize for BNBUSDT-like contract
    (adapter as any).exchangeInfoCache['BNBUSDT'] = {
      stepSize: 0.01,
      minQty: 0.01,
      minNotional: 5,
      tickSize: 0.01
    };

    // Notional at 0.09 BNB * $455 * ₹99 = ₹4,054 -> needs 21x to stay under ₹200 margin!
    // Must clamp quantity down to 0.08 BNB at 20x (margin = ₹180.18) instead of leaking to 21x.
    const res = adapter.resolveCappedInrOrderParams({
      symbol: 'BNBUSDT',
      requestedQty: 0.09,
      requestedLeverage: 20,
      currentPrice: 455,
      inrRate: 99,
      effectiveMarginBudgetInr: 200,
      hardMaxTradeMarginInr: 200,
      exchangeMaxLev: 50
    });

    expect(res.rejectedReason).toBeUndefined();
    expect(res.orderLev).toBeLessThanOrEqual(20);
    expect(res.orderQty).toBe(0.08);
    expect((res.orderQty * 455 * 99) / res.orderLev).toBeLessThanOrEqual(200);
  });

  it('rejects cleanly when even 1 minimum lot exceeds ₹200 margin cap at 20x instead of raising leverage', () => {
    const adapter = new ExecutionAdapter();
    adapter.setInrRiskCaps(200, 100, 20);
    (adapter as any).exchangeInfoCache['BTCUSDT'] = {
      stepSize: 0.001,
      minQty: 0.001,
      minNotional: 50,
      tickSize: 0.1
    };

    // 0.001 BTC at $90,000 * ₹99 = ₹8,910 notional -> needs ₹445.50 margin at 20x (45x to fit ₹200)
    const res = adapter.resolveCappedInrOrderParams({
      symbol: 'BTCUSDT',
      requestedQty: 0.001,
      requestedLeverage: 20,
      currentPrice: 90000,
      inrRate: 99,
      effectiveMarginBudgetInr: 200,
      hardMaxTradeMarginInr: 200,
      exchangeMaxLev: 50
    });

    expect(res.orderLev).toBe(20);
    expect(res.rejectedReason).toMatch(/MIN_ORDER_VALUE/);
  });

  it('allows normal leverage bumps ONLY up to configured maxAutoLeverage (e.g., 14x -> 18x <= 20x)', () => {
    const adapter = new ExecutionAdapter();
    adapter.setInrRiskCaps(200, 100, 20);
    (adapter as any).exchangeInfoCache['SOLUSDT'] = {
      stepSize: 0.1,
      minQty: 0.1,
      minNotional: 5,
      tickSize: 0.01
    };

    // 0.6 SOL * $60 * ₹99 = ₹3,564 notional -> at 14x margin is ₹254.57, needs 18x (<= 20x)
    const res = adapter.resolveCappedInrOrderParams({
      symbol: 'SOLUSDT',
      requestedQty: 0.6,
      requestedLeverage: 14,
      currentPrice: 60,
      inrRate: 99,
      effectiveMarginBudgetInr: 200,
      hardMaxTradeMarginInr: 200,
      exchangeMaxLev: 50
    });

    expect(res.rejectedReason).toBeUndefined();
    expect(res.orderLev).toBe(18);
    expect(res.orderLev).toBeLessThanOrEqual(20);
    expect(res.orderQty).toBe(0.6);
  });
});
