import { describe, it, expect } from 'vitest';
import { isExcludedFromCryptoUniverse, isNonCryptoAsset } from '../../src/shared/symbolFilters';
import { evaluateGates, resolveConfig } from '../../src/utils/strategies/lsr.config';
import { RiskManager } from '../../server/services/RiskManager';
import { DEFAULT_FIB_SCALE_TIERS, buildFibScalingPlan, evaluateFibScalingTrigger } from '../../src/shared/fibExtensionScaler';
import { DEFAULT_SETTINGS, migrateSettings } from '../../src/shared/settingsSchema';

describe('Strategy Win-Rate & Capital-Growth Optimizations', () => {
  it('excludes tokenized metals, equities, ETFs, and stablecoins while keeping real crypto pairs', () => {
    expect(isNonCryptoAsset('XAGUSDT')).toBe(true);
    expect(isNonCryptoAsset('XAUTUSDT')).toBe(true);
    expect(isNonCryptoAsset('PAXGUSDT')).toBe(true);
    expect(isNonCryptoAsset('GOOGLUSDT')).toBe(true);
    expect(isNonCryptoAsset('SOXSUSDT')).toBe(true);
    expect(isNonCryptoAsset('CRCLUSDT')).toBe(true);
    expect(isExcludedFromCryptoUniverse('XAGUSDT', false)).toBe(true);
    expect(isExcludedFromCryptoUniverse('GOOGLUSDT', false)).toBe(true);
    expect(isExcludedFromCryptoUniverse('USDCUSDT', true)).toBe(true);

    expect(isExcludedFromCryptoUniverse('BTCUSDT', true)).toBe(false);
    expect(isExcludedFromCryptoUniverse('ETHUSDT', true)).toBe(false);
    expect(isExcludedFromCryptoUniverse('SOLUSDT', true)).toBe(false);
    expect(isExcludedFromCryptoUniverse('ZECUSDT', true)).toBe(false);
    expect(isExcludedFromCryptoUniverse('ADAUSDT', true)).toBe(false);
  });

  it('unblocks LSR v2 macro confidence gate under Balanced preset with realistic tradable confidence (>=66)', () => {
    const resolved = resolveConfig({ mode: 'balanced', regimeLabel: 'RANGING' });
    expect(resolved.status).toBe('ACTIVE');
    if (resolved.status !== 'ACTIVE') return;

    const gate = evaluateGates({
      cfg: resolved.cfg,
      mode: 'balanced',
      macro: {
        barsBehind: 0,
        tradable: true,
        habitat: 'range',
        confidence: 68,
        bias: 'short',
        btc: { habitat: 'range', bias: 'short' },
        eth: { habitat: 'range', bias: 'neutral' },
        shock: false
      },
      coin: {
        symbol: 'SOLUSDT',
        isBtcOrEth: false,
        barsBehind: 0,
        rank: 5,
        spreadBps: 3,
        atrPct: 0.9,
        habitat: 'range',
        confidence: 70,
        bias: 'neutral',
        prevFavorable: true,
        barsAboveEnter: 2
      },
      side: 'short',
      feeFloorPct: 0.14
    });

    expect(gate.ok).toBe(true);
  });

  it('caps auto-calibrated leverage to 20x by default to prevent 35x-50x fee drag & noise stop-outs', () => {
    const rm = new RiskManager();
    const res = rm.calculateSlCalibratedPositionSize(2000, 100, 98.65, 'LONG', {
      marginAllocationPct: 10,
      slPctOfAllocatedMargin: 100,
      isMarginInr: true,
      maxMarginInr: 200,
      maxRiskInr: 100,
      usdtToInrRate: 100
    });

    expect(res.rejected).toBe(false);
    expect(res.leverage).toBeLessThanOrEqual(20);
  });

  it('locks profit & moves SL to fee-buffered breakeven earlier at 1.272R while preserving runner upside', () => {
    expect(DEFAULT_SETTINGS.earlyBreakevenAtR).toBe(1.2);
    expect(DEFAULT_SETTINGS.maxAutoLeverage).toBe(20);
    expect(DEFAULT_SETTINGS.lsrPreset).toBe('Balanced');
    expect(DEFAULT_SETTINGS.multicoinTimeExitMinutes).toBe(165);
    expect(DEFAULT_FIB_SCALE_TIERS[0].ratio).toBe(1.272);
    expect(DEFAULT_FIB_SCALE_TIERS[0].slAction).toBe('MOVE_TO_BE');

    const plan = buildFibScalingPlan({
      direction: 'LONG',
      entryPrice: 100,
      stopLoss: 98.5, // 1.50 risk (1.5% SL)
      settings: {
        fibScalingEnabled: true,
        fibScalingAnchorMode: 'RISK_IMPULSE',
        fibScaleTiers: DEFAULT_FIB_SCALE_TIERS
      }
    });

    expect(plan.enabled).toBe(true);
    // Tier 1 triggers at 100 + 1.5 * 1.272 = 101.908
    expect(plan.tiers[0].targetPrice).toBeCloseTo(101.908, 2);

    const evalRes = evaluateFibScalingTrigger(
      {
        direction: 'LONG',
        entry_price: 100,
        sl: 98.5,
        quantity: 10,
        original_quantity: 10,
        fibScalingEnabled: true,
        fibAutoLockStopLoss: true,
        fibSlLockBufferPct: 0.15,
        fibScaleTiers: plan.tiers
      },
      102.0,
      0.16
    );

    expect(evalRes).not.toBeNull();
    expect(evalRes!.triggeredTiers).toHaveLength(1);
    expect(evalRes!.closeQty).toBeCloseTo(2.5, 2);
    expect(evalRes!.proposedNewSl).not.toBeNull();
    expect(evalRes!.proposedNewSl!).toBeGreaterThan(100); // Fee-buffered BE above entry
  });

  it('migrates schemaVersion 5 settings cleanly to v6 win-rate & capital-preservation settings', () => {
    const legacy = {
      schemaVersion: 5,
      lsrPreset: 'Strict',
      maxAutoLeverage: 50,
      earlyBreakevenAtR: 1.6,
      multicoinProfile: '5m_SCALP',
      multicoinTimeExitMinutes: 75,
      fibScaleTiers: [
        { id: 'fib_1618', ratio: 1.618, closePct: 25, slAction: 'MOVE_TO_BE', enabled: true },
        { id: 'fib_2272', ratio: 2.272, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
        { id: 'fib_3000', ratio: 3.0, closePct: 25, slAction: 'LOCK_PREV_FIB', enabled: true },
        { id: 'fib_4000', ratio: 4.0, closePct: 20, slAction: 'FULL_EXIT', enabled: true }
      ]
    };

    const migrated = migrateSettings(legacy);
    expect(migrated.schemaVersion).toBe(6);
    expect(migrated.lsrPreset).toBe('Balanced');
    expect(migrated.maxAutoLeverage).toBe(20);
    expect(migrated.minStopDistancePct).toBe(1.35);
    expect(migrated.earlyBreakevenAtR).toBe(1.2);
    expect(migrated.multicoinProfile).toBe('15m_SWING');
    expect(migrated.multicoinTimeExitMinutes).toBe(165);
    expect(migrated.fibScaleTiers[0].ratio).toBe(1.272);
  });
});
