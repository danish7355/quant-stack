import { describe, it, expect } from 'vitest';
import { AutoTrader } from '../../server/services/AutoTrader.js';
import {
  STRATEGIES_BY_REGIME,
  DEFAULT_STRATEGY_BUCKET,
  getEligibleBucketStrategies,
} from '../../src/utils/strategyBucket.js';
import { migrateSettings, DEFAULT_SETTINGS } from '../../src/shared/settingsSchema.js';
import { evaluateProgressiveRunnerStop } from '../../src/shared/fibExtensionScaler.js';
import { analyzeTradeLogAccuracy } from '../../src/shared/tradeLogUtils.js';

describe('Matrix Fix, Strategy Sizing Probation & Manual/Auto Weekly Tracking', () => {
  it('routes COMPRESSION to RANGE_REGIME_V1 (P1) ahead of COIL_BREAKOUT (P2) without widening COMPRESSION thresholds', () => {
    expect(STRATEGIES_BY_REGIME.COMPRESSION[0]).toBe('RANGE_REGIME_V1');
    expect(STRATEGIES_BY_REGIME.COMPRESSION).toContain('COIL_BREAKOUT');
    expect(STRATEGIES_BY_REGIME.COMPRESSION).not.toContain('VCB');

    // COMPRESSION detection thresholds remain frozen (not widened)
    expect(DEFAULT_SETTINGS.regimeBbwCompressionPct).toBe(20);
    expect(DEFAULT_SETTINGS.regimeBbwCompressionWidth).toBe(0.03);

    // RANGE_REGIME_V1 is P1 so AMBER macro (typical for COMPRESSION/RANGING) keeps it eligible
    const amberCompression = getEligibleBucketStrategies(DEFAULT_STRATEGY_BUCKET, 'COMPRESSION', 'AMBER');
    expect(amberCompression.map(s => s.id)).toEqual(['RANGE_REGIME_V1']);

    // GREEN macro permits RANGE_REGIME_V1 first, then COIL_BREAKOUT (P2)
    const greenCompression = getEligibleBucketStrategies(DEFAULT_STRATEGY_BUCKET, 'COMPRESSION', 'GREEN');
    expect(greenCompression.map(s => s.id)).toEqual(['RANGE_REGIME_V1', 'COIL_BREAKOUT']);
  });

  it('migrates v6 settings to v7 with fixed matrix, P1 RANGE_REGIME_V1, and 0.5x COIL_BREAKOUT probation', () => {
    const migrated = migrateSettings({
      schemaVersion: 6,
      deletedStrategies: ['ORDER_BLOCK', 'MULTICOIN_SCALPER_PRO', 'BINANCE_COMPOSITE'],
      regimeStrategyMatrix: {
        COMPRESSION: ['COIL_BREAKOUT', 'VCB'],
        BREAKOUT_UP: ['COIL_BREAKOUT'],
      },
      strategyBucket: [
        { id: 'RANGE_REGIME_V1', priority: 2, enabled: true },
        { id: 'COIL_BREAKOUT', priority: 1, enabled: true },
      ],
    });

    expect(migrated.schemaVersion).toBe(7);
    expect(migrated.regimeStrategyMatrix.COMPRESSION).toEqual(['RANGE_REGIME_V1', 'COIL_BREAKOUT']);
    expect(migrated.regimeStrategyMatrix.BREAKOUT_UP).toEqual(['TREND_PULLBACK', 'COIL_BREAKOUT']);
    expect(migrated.strategyBucket.find((b: any) => b.id === 'RANGE_REGIME_V1').priority).toBe(1);
    expect(migrated.strategyBucket.find((b: any) => b.id === 'COIL_BREAKOUT').priority).toBe(2);
    expect(migrated.strategySizeMultipliers.TREND_PULLBACK).toBe(1.0);
    expect(migrated.strategySizeMultipliers.RANGE_REGIME_V1).toBe(1.0);
    expect(migrated.strategySizeMultipliers.COIL_BREAKOUT).toBe(0.5);
  });

  it('keeps TREND_PULLBACK and RANGE_REGIME_V1 at 1.0x full size and holds COIL_BREAKOUT at 0.5x until live automated wins', async () => {
    const trader = new AutoTrader();
    await trader.waitUntilSettingsLoaded();
    trader.resetCircuitBreakers();

    // Ensure clean baseline for test
    trader.setLiveAutomatedWinsForTest('COIL_BREAKOUT', 0);

    const tpScale = trader.getStrategySizeScale('TREND_PULLBACK');
    const rangeScale = trader.getStrategySizeScale('RANGE_REGIME_V1');
    const coilScale = trader.getStrategySizeScale('COIL_BREAKOUT');

    expect(tpScale.scale).toBe(1.0);
    expect(rangeScale.scale).toBe(1.0);
    expect(coilScale.scale).toBe(0.5);
    expect(coilScale.paused).toBe(false);

    // RANGE_REGIME_V1 and TREND_PULLBACK stay at 1.0x in AMBER/RANGING regimes (no silent 0.60x slash)
    const amberRange: any = { macroColor: 'AMBER', regime: 'RANGING', recommendedDirection: 'BOTH' };
    expect(trader.getAdaptiveRiskScale(amberRange, Date.now(), 'RANGE_REGIME_V1').scale).toBe(1.0);
    expect(trader.getAdaptiveRiskScale(amberRange, Date.now(), 'TREND_PULLBACK').scale).toBe(1.0);

    // Manual wins must NOT graduate COIL_BREAKOUT
    trader.handleTradeClosed(
      { symbol: 'SOLUSDT', direction: 'LONG', strategy: 'COIL_BREAKOUT', is_simulation: false },
      'MANUAL',
      85
    );
    expect(trader.getStrategySizeScale('COIL_BREAKOUT').scale).toBe(0.5);

    // 2 live automated wins graduate COIL_BREAKOUT back to 1.0x
    trader.handleTradeClosed(
      { symbol: 'SOLUSDT', direction: 'LONG', strategy: 'COIL_BREAKOUT', is_simulation: false },
      'TP1_PARTIAL',
      45
    );
    expect(trader.getStrategySizeScale('COIL_BREAKOUT').scale).toBe(0.5);
    trader.handleTradeClosed(
      { symbol: 'ETHUSDT', direction: 'LONG', strategy: 'COIL_BREAKOUT', is_simulation: false },
      'FIB_2000',
      62
    );
    expect(trader.getStrategySizeScale('COIL_BREAKOUT').scale).toBe(1.0);

    // Loss-streak defense still protects even core strategies
    trader.handleTradeClosed({ symbol: 'BTCUSDT', direction: 'LONG', strategy: 'RANGE_REGIME_V1' }, 'SL', -50);
    trader.handleTradeClosed({ symbol: 'AVAXUSDT', direction: 'LONG', strategy: 'RANGE_REGIME_V1' }, 'SL', -50);
    expect(trader.getAdaptiveRiskScale(amberRange, Date.now(), 'RANGE_REGIME_V1').scale).toBe(0.60);

    trader.stopLoop();
  });

  it('tightens runner trail past +1.5R to lock >= 50% of excursion (+0.75R at +1.53R)', () => {
    const res = evaluateProgressiveRunnerStop({
      direction: 'SHORT',
      entryPrice: 5.056,
      currentSl: 5.0466,
      initialSl: 5.15,
      extremePrice: 4.912, // +1.53R
      exitPrice: 4.912,
      entryAtr: 0.045,
      initialTpHit: true,
      roundTripFeePct: 0.16,
    });
    expect(res).not.toBeNull();
    expect(res!.lockedR).toBeGreaterThanOrEqual(0.72);
    expect(res!.forceSync).toBe(true);
  });

  it('computes weekly Manual vs Automated P&L, logged manual reasons, and 100-automated-trade tracker accurately', () => {
    const sampleLogs = [
      {
        id: 't1',
        symbol: 'XPLUSDT',
        direction: 'SHORT',
        strategy: 'RANGE_REGIME_V1',
        is_simulation: false,
        profit: 79.68,
        exit_reason: 'FIB_2000',
        time_open: '2026-12-10T10:00:00.000Z',
        time_close: '2026-12-10T18:00:00.000Z',
      },
      {
        id: 't2',
        symbol: 'QNTUSDT',
        direction: 'LONG',
        strategy: 'TREND_PULLBACK',
        is_simulation: false,
        profit: 112.5,
        exit_reason: 'MANUAL',
        manual_close_category: 'PROFIT_LOCK_1_5R',
        manual_close_reason: 'Locking +1.5R+ profit: Resistance rejection at +1.8R',
        time_open: '2026-12-10T11:00:00.000Z',
        time_close: '2026-12-10T19:00:00.000Z',
      },
      {
        id: 't3',
        symbol: 'COILUSDT',
        direction: 'LONG',
        strategy: 'COIL_BREAKOUT',
        is_simulation: false,
        profit: -42.0,
        exit_reason: 'SL',
        time_open: '2026-12-03T10:00:00.000Z',
        time_close: '2026-12-03T14:00:00.000Z',
      },
    ];

    const report = analyzeTradeLogAccuracy(sampleLogs);
    expect(report.weeklyManualVsAutoMode).toBe('LIVE');
    expect(report.weeklyManualVsAuto.length).toBe(2);
    // Most recent week first (Dec 07 - Dec 13)
    expect(report.weeklyManualVsAuto[0].manual.trades).toBe(1);
    expect(report.weeklyManualVsAuto[0].manual.netProfit).toBe(112.5);
    expect(report.weeklyManualVsAuto[0].automated.trades).toBe(1);
    expect(report.weeklyManualVsAuto[0].automated.netProfit).toBe(79.68);
    expect(report.manualReasonSummary[0].category).toBe('PROFIT_LOCK_1_5R');
    expect(report.manualReasonSummary[0].netProfit).toBe(112.5);
    expect(report.automatedSampleProgress.liveAutomatedTrades).toBe(2);
    expect(report.automatedSampleProgress.targetAutomatedTrades).toBe(100);
    expect(report.automatedSampleProgress.remainingTrades).toBe(98);
    expect(report.automatedSampleProgress.readyForVerdict).toBe(false);
  });
});
