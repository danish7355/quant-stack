import { describe, it, expect } from 'vitest';
import { getRecommendedRegimeDirection } from '../../src/utils/regimeEngine.js';
import { STRATEGIES_BY_REGIME } from '../../src/utils/strategyBucket.js';
import { AutoTrader } from '../../server/services/AutoTrader.js';

describe('Turnaround Detection & Sideways Chop Protection', () => {
  const neutralBias: any = { totalScore: 0 };
  const rangeLayer2: any = { primaryRegime: 'RANGE', metrics: { emaAlignment: 'TANGLED' } };

  it('keeps direction two-sided (BOTH) when market breadth is split or turning around (narrow margin < 12pt)', () => {
    const res = getRecommendedRegimeDirection(neutralBias, rangeLayer2, {
      totalCoins: 50,
      trendingUpPct: 26,
      trendingDownPct: 22,
    });
    expect(res.recommendedDirection).toBe('BOTH');
  });

  it('locks directional bias when breadth has a clear >=28% and >=12pt lead', () => {
    const bull = getRecommendedRegimeDirection(neutralBias, rangeLayer2, {
      totalCoins: 50,
      trendingUpPct: 38,
      trendingDownPct: 12,
    });
    expect(bull.recommendedDirection).toBe('LONG');

    const bear = getRecommendedRegimeDirection(neutralBias, rangeLayer2, {
      totalCoins: 50,
      trendingUpPct: 10,
      trendingDownPct: 36,
    });
    expect(bear.recommendedDirection).toBe('SHORT');
  });

  it('keeps RANGING regime active with ORDER_BLOCK and COIL_BREAKOUT alongside range/reversal strategies', () => {
    expect(STRATEGIES_BY_REGIME.RANGING).toContain('RANGE_REGIME_V1');
    expect(STRATEGIES_BY_REGIME.RANGING).toContain('ORDER_BLOCK');
    expect(STRATEGIES_BY_REGIME.RANGING).toContain('COIL_BREAKOUT');
  });

  it('pauses only the failing direction after 3 losses (ignoring tiny ₹0.81 scratches) while keeping opposite direction active', async () => {
    const trader = new AutoTrader();
    await trader.waitUntilSettingsLoaded();
    trader.resetCircuitBreakers();

    // 2 LONG losses followed by a tiny ₹0.81 TRAIL_BE scratch (must NOT wipe streak!) then a 3rd LONG loss
    trader.handleTradeClosed({ symbol: 'LITUSDT', direction: 'LONG', strategy: 'MULTICOIN_SCALPER_PRO' }, 'SL', -57);
    trader.handleTradeClosed({ symbol: 'NEARUSDT', direction: 'LONG', strategy: 'MULTICOIN_SCALPER_PRO' }, 'TIME_STOP', -28);
    trader.handleTradeClosed({ symbol: 'HYPEUSDT', direction: 'LONG', strategy: 'MULTICOIN_SCALPER_PRO' }, 'TRAIL_BE', 0.81);
    trader.handleTradeClosed({ symbol: 'BCHUSDT', direction: 'LONG', strategy: 'MULTICOIN_SCALPER_PRO' }, 'SL', -58);

    expect(trader.isDirectionPaused('LONG').paused).toBe(true);
    expect(trader.isDirectionPaused('SHORT').paused).toBe(false);

    // A meaningful win (>= ₹15) resets the direction pause cleanly
    trader.handleTradeClosed({ symbol: 'ETHUSDT', direction: 'LONG', strategy: 'ORDER_BLOCK' }, 'TP1_PARTIAL', 45);
    expect(trader.isDirectionPaused('LONG').paused).toBe(false);
    trader.stopLoop();
  });

  it('scales risk adaptively: 1.0x in clean GREEN trend, 0.6x in sideways/AMBER or 2 losses, 0.45x after 3 losses', async () => {
    const trader = new AutoTrader();
    await trader.waitUntilSettingsLoaded();
    trader.resetCircuitBreakers();

    const greenTrend: any = { macroColor: 'GREEN', regime: 'TRENDING_UP', recommendedDirection: 'LONG' };
    const amberRange: any = { macroColor: 'AMBER', regime: 'RANGING', recommendedDirection: 'BOTH' };

    expect(trader.getAdaptiveRiskScale(greenTrend).scale).toBe(1.0);
    expect(trader.getAdaptiveRiskScale(amberRange).scale).toBe(0.60);

    trader.handleTradeClosed({ symbol: 'BTCUSDT', direction: 'LONG', strategy: 'ORDER_BLOCK' }, 'SL', -50);
    trader.handleTradeClosed({ symbol: 'ETHUSDT', direction: 'LONG', strategy: 'ORDER_BLOCK' }, 'SL', -50);
    expect(trader.getAdaptiveRiskScale(greenTrend).scale).toBe(0.60);

    trader.handleTradeClosed({ symbol: 'SOLUSDT', direction: 'LONG', strategy: 'ORDER_BLOCK' }, 'SL', -50);
    expect(trader.getAdaptiveRiskScale(greenTrend).scale).toBe(0.45);
    trader.stopLoop();
  });
});
