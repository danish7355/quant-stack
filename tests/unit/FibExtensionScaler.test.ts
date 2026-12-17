import { describe, it, expect } from 'vitest';
import {
  buildFibScalingPlan,
  evaluateFibScalingTrigger,
  extractFibSwingAnchors,
  sanitizeFibScaleTiers,
  DEFAULT_FIB_SCALE_TIERS
} from '../../src/shared/fibExtensionScaler';

describe('Automated Fibonacci Extension Scaling & Dynamic Profit Locking', () => {
  it('computes strictly monotonic LONG & SHORT targets in RISK_IMPULSE mode', () => {
    const longPlan = buildFibScalingPlan({
      entryPrice: 100,
      direction: 'LONG',
      stopLossPrice: 98, // R = 2
      settings: { fibScalingAnchorMode: 'RISK_IMPULSE', fibScaleTiers: DEFAULT_FIB_SCALE_TIERS }
    });

    expect(longPlan.resolvedAnchor).toBe('RISK_IMPULSE');
    expect(longPlan.tiers.map(t => t.targetPrice)).toEqual([102.544, 103.236, 105.236, 107.236]);

    const shortPlan = buildFibScalingPlan({
      entryPrice: 100,
      direction: 'SHORT',
      stopLossPrice: 102, // R = 2
      settings: { fibScalingAnchorMode: 'RISK_IMPULSE', fibScaleTiers: DEFAULT_FIB_SCALE_TIERS }
    });

    expect(shortPlan.resolvedAnchor).toBe('RISK_IMPULSE');
    expect(shortPlan.tiers.map(t => t.targetPrice)).toEqual([97.456, 96.764, 94.764, 92.764]);
  });

  it('uses SWING_IMPULSE anchors in AUTO mode when swing range yields healthy in-profit targets', () => {
    const plan = buildFibScalingPlan({
      entryPrice: 100,
      direction: 'LONG',
      stopLossPrice: 98, // R = 2
      swingLow: 96,
      swingHigh: 100, // swingRange = 4 -> 1.272 ext = 96 + 4*1.272 = 101.088 (+0.544R, valid!)
      settings: { fibScalingAnchorMode: 'AUTO', fibScaleTiers: DEFAULT_FIB_SCALE_TIERS }
    });

    expect(plan.resolvedAnchor).toBe('SWING_IMPULSE');
    expect(plan.tiers[0].targetPrice).toBeCloseTo(101.088, 3);
    expect(plan.tiers[1].targetPrice).toBeCloseTo(102.472, 3);
    expect(plan.tiers[2].targetPrice).toBeCloseTo(106.472, 3);
    expect(plan.tiers[3].targetPrice).toBeCloseTo(110.472, 3);
  });

  it('scales out sequentially relative to original quantity and ratchets SL dynamically on LONG', () => {
    const plan = buildFibScalingPlan({
      entryPrice: 100,
      direction: 'LONG',
      stopLossPrice: 98,
      settings: {
        fibScalingAnchorMode: 'RISK_IMPULSE',
        fibAutoLockStopLoss: true,
        fibSlLockBufferPct: 0.05,
        fibScaleTiers: DEFAULT_FIB_SCALE_TIERS
      }
    });

    const pos: any = {
      direction: 'LONG',
      entry_price: 100,
      sl: 98,
      quantity: 100,
      original_quantity: 100,
      fibScalingEnabled: true,
      fibAutoLockStopLoss: true,
      fibSlLockBufferPct: 0.05,
      fibScaleTiers: plan.tiers
    };

    // Before Fib 1.272 (102.544): no trigger
    expect(evaluateFibScalingTrigger(pos, 102.0, 0.16)).toBeNull();

    // Hit Fib 1.272 -> closes 25 of 100 (25% remaining), moves SL to fee-buffered BE (~100.21)
    const hit1 = evaluateFibScalingTrigger(pos, 102.6, 0.16)!;
    expect(hit1).not.toBeNull();
    expect(hit1.shouldFullClose).toBe(false);
    expect(hit1.closeQty).toBeCloseTo(25, 4);
    expect(hit1.closeRatioOfRemaining).toBeCloseTo(0.25, 4);
    expect(hit1.proposedNewSl).toBeGreaterThan(100.15);
    expect(hit1.exitReason).toBe('FIB_1.272_PARTIAL');

    // Apply hit1 to position
    pos.quantity -= hit1.closeQty; // 75 left
    pos.sl = hit1.proposedNewSl;
    pos.fibScaleTiers = hit1.updatedTiers;

    // Hit Fib 1.618 (103.236) -> closes 30 of original 100 (40% of remaining 75), locks SL near Fib 1.272 (102.544)
    const hit2 = evaluateFibScalingTrigger(pos, 103.3, 0.16)!;
    expect(hit2).not.toBeNull();
    expect(hit2.shouldFullClose).toBe(false);
    expect(hit2.closeQty).toBeCloseTo(30, 4);
    expect(hit2.closeRatioOfRemaining).toBeCloseTo(30 / 75, 4);
    expect(hit2.proposedNewSl).toBeGreaterThan(102.4);
    expect(hit2.proposedNewSl).toBeLessThanOrEqual(102.544);
    expect(hit2.exitReason).toBe('FIB_1.618_PARTIAL');

    // Apply hit2 -> 45 left
    pos.quantity -= hit2.closeQty;
    pos.sl = hit2.proposedNewSl;
    pos.fibScaleTiers = hit2.updatedTiers;

    // Hit Fib 2.618 (105.236) -> closes 25 of original 100, locks SL near Fib 1.618 (103.236)
    const hit3 = evaluateFibScalingTrigger(pos, 105.3, 0.16)!;
    expect(hit3.shouldFullClose).toBe(false);
    expect(hit3.closeQty).toBeCloseTo(25, 4);
    expect(hit3.proposedNewSl).toBeGreaterThan(103.1);
    expect(hit3.exitReason).toBe('FIB_2.618_PARTIAL');

    // Apply hit3 -> 20 left
    pos.quantity -= hit3.closeQty;
    pos.sl = hit3.proposedNewSl;
    pos.fibScaleTiers = hit3.updatedTiers;

    // Hit Fib 3.618 (107.236) -> FULL_EXIT of remaining 20
    const hit4 = evaluateFibScalingTrigger(pos, 107.3, 0.16)!;
    expect(hit4.shouldFullClose).toBe(true);
    expect(hit4.closeQty).toBeCloseTo(20, 4);
    expect(hit4.exitReason).toBe('FIB_3.618_FULL');
  });

  it('handles multi-tier gap spikes atomically on SHORT without double-triggering', () => {
    const plan = buildFibScalingPlan({
      entryPrice: 100,
      direction: 'SHORT',
      stopLossPrice: 102,
      settings: {
        fibScalingAnchorMode: 'RISK_IMPULSE',
        fibAutoLockStopLoss: true,
        fibSlLockBufferPct: 0.05,
        fibScaleTiers: DEFAULT_FIB_SCALE_TIERS
      }
    });

    const pos: any = {
      direction: 'SHORT',
      entry_price: 100,
      sl: 102,
      quantity: 100,
      original_quantity: 100,
      fibScalingEnabled: true,
      fibAutoLockStopLoss: true,
      fibSlLockBufferPct: 0.05,
      fibScaleTiers: plan.tiers
    };

    // Price drops straight through both 1.272 (97.456) and 1.618 (96.764) in one tick
    const spikeHit = evaluateFibScalingTrigger(pos, 96.5, 0.16)!;
    expect(spikeHit.triggeredTiers.length).toBe(2);
    expect(spikeHit.shouldFullClose).toBe(false);
    expect(spikeHit.closeQty).toBeCloseTo(55, 4); // 25% + 30%
    expect(spikeHit.exitReason).toBe('FIB_1.618_MULTI_PARTIAL');
    // SL ratchets downward to lock profit near Fib 1.272 (~97.50)
    expect(spikeHit.proposedNewSl).toBeLessThan(97.6);
    expect(spikeHit.proposedNewSl).toBeGreaterThan(96.5);
  });

  it('never loosens an already tighter stop loss', () => {
    const plan = buildFibScalingPlan({
      entryPrice: 100,
      direction: 'LONG',
      stopLossPrice: 98,
      settings: { fibScalingAnchorMode: 'RISK_IMPULSE', fibScaleTiers: DEFAULT_FIB_SCALE_TIERS }
    });

    const pos: any = {
      direction: 'LONG',
      entry_price: 100,
      sl: 101.8, // Already tighter than BE (~100.21)
      quantity: 100,
      original_quantity: 100,
      fibScalingEnabled: true,
      fibAutoLockStopLoss: true,
      fibSlLockBufferPct: 0.05,
      fibScaleTiers: plan.tiers
    };

    const hit1 = evaluateFibScalingTrigger(pos, 102.6, 0.16)!;
    expect(hit1.proposedNewSl).toBeNull();
  });

  it('extracts swing anchors and sanitizes unsorted custom tiers cleanly', () => {
    const anchors = extractFibSwingAnchors([
      { high: 105, low: 98 },
      { high: 112, low: 101 },
      { high: 109, low: 95 },
      { high: 110, low: 99 },
      { high: 108, low: 100 }
    ], 10);
    expect(anchors).toEqual({ swingHigh: 112, swingLow: 95 });

    const sanitized = sanitizeFibScaleTiers([
      { id: 'b', ratio: 2.618, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
      { id: 'a', ratio: 1.272, closePct: 25, slAction: 'MOVE_TO_BE', enabled: true }
    ]);
    expect(sanitized.map(t => t.ratio)).toEqual([1.272, 2.618]);
  });
});
