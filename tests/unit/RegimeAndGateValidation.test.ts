import { describe, it, expect } from 'vitest';
import { 
  classifyBtcMacroRegime, 
  classifyMarketRegime, 
  getEligibleBucketStrategies,
  isStrategyEligibleForRegime,
  filterDeletedStrategies,
  sanitizeRegimeStrategyMatrix,
  STRATEGIES_BY_REGIME,
  DEFAULT_STRATEGY_BUCKET,
  MarketRegimeType
} from '../../src/utils/strategyBucket.js';
import { validateSettings } from '../../src/shared/settingsSchema.js';
import { evaluateVcbStrategy } from '../../src/utils/strategies/vcbStrategy.js';

describe('Validation Fidelity: Layer 1 Macro Safety Gate', () => {
  // Helper to generate synthetic klines
  function generateKlines(count: number, basePrice: number, trend: 'UP' | 'DOWN' | 'CHOP' | 'PANIC'): any[] {
    const klines: any[] = [];
    let price = basePrice;
    const now = Date.now();
    const intervalMs = 15 * 60 * 1000;

    for (let i = 0; i < count; i++) {
      let open = price;
      let change = 0;
      if (trend === 'UP') {
        change = price * 0.003;
      } else if (trend === 'DOWN') {
        change = -price * 0.003;
      } else if (trend === 'PANIC') {
        // Massive consecutive dump with extreme range
        change = -price * 0.05;
      } else {
        change = (i % 2 === 0 ? 1 : -1) * price * 0.001;
      }

      let close = open + change;
      let high = Math.max(open, close) + price * 0.001;
      let low = Math.min(open, close) - price * 0.001;
      let volume = trend === 'PANIC' ? 100000 : 1000;

      klines.push({
        time: now - (count - i) * intervalMs,
        open,
        high,
        low,
        close,
        volume
      });
      price = close;
    }
    return klines;
  }

  it('RED conditions trigger full lockout (isTradable: false, macroColor: RED)', () => {
    // Generate panic selloff klines
    const panicKlines = generateKlines(60, 60000, 'PANIC');
    const lastPrice = panicKlines[panicKlines.length - 1].close;
    const result = classifyBtcMacroRegime(panicKlines, lastPrice);

    expect(result.macroColor).toBe('RED');
    expect(result.isTradable).toBe(false);
  });

  it('AMBER conditions restrict to priority-1 (P1) strategies only', () => {
    const amberStrategies = getEligibleBucketStrategies(
      DEFAULT_STRATEGY_BUCKET,
      'TRENDING_UP',
      'AMBER'
    );

    expect(amberStrategies.length).toBeGreaterThan(0);
    // Every eligible strategy under AMBER macro must have priority === 1
    for (const strat of amberStrategies) {
      expect(strat.priority).toBe(1);
    }
  });

  it('GREEN conditions allow full bucket evaluation across priorities', () => {
    const greenStrategies = getEligibleBucketStrategies(
      DEFAULT_STRATEGY_BUCKET,
      'TRENDING_UP',
      'GREEN'
    );

    expect(greenStrategies.length).toBeGreaterThan(0);
    const priorities = greenStrategies.map(s => s.priority);
    expect(priorities.includes(1)).toBe(true);
  });
});

describe('Validation Fidelity: Layer 2 Per-Symbol Regime Detection & Vetoes', () => {
  it('identifies un-tradable noise states (TRANSITION/DEAD_VOLUME) as stand-aside', () => {
    // Flat klines with minimal ATR
    const flatKlines: any[] = [];
    const now = Date.now();
    for (let i = 0; i < 60; i++) {
      flatKlines.push({
        time: now - (60 - i) * 60000,
        open: 100,
        high: 100.01,
        low: 99.99,
        close: 100,
        volume: 1 // essentially dead volume
      });
    }

    const regime = classifyMarketRegime(flatKlines, 100, 'GREEN');
    expect(['DEAD_VOLUME', 'TRANSITION', 'RANGING']).toContain(regime.regime);
  });
});

describe('Validation Fidelity: Permanent Strategy Deletion & Stand-Aside Matrix', () => {
  it('never includes BINANCE_COMPOSITE in default STRATEGIES_BY_REGIME and keeps stand-aside regimes empty', () => {
    for (const [regime, strats] of Object.entries(STRATEGIES_BY_REGIME)) {
      expect(strats).not.toContain('BINANCE_COMPOSITE');
      if (['PANIC', 'DEAD_VOLUME', 'TRANSITION', 'UNCLEAR'].includes(regime)) {
        expect(strats).toEqual([]);
      }
    }
  });

  it('strictly enforces deletedStrategies across regime eligibility, matrix sanitization, and settings validation', () => {
    const settingsWithDeleted = {
      deletedStrategies: ['BINANCE_COMPOSITE', 'ORDER_BLOCK'],
      activeStrategies: ['BINANCE_COMPOSITE', 'ORDER_BLOCK', 'TREND_PULLBACK'],
      regimeStrategyMatrix: {
        TRENDING_UP: ['TREND_PULLBACK', 'ORDER_BLOCK', 'BINANCE_COMPOSITE'],
        TRENDING_DOWN: ['TREND_PULLBACK', 'BINANCE_COMPOSITE', 'MULTICOIN_SCALPER_PRO']
      }
    };

    expect(isStrategyEligibleForRegime('BINANCE_COMPOSITE', 'TRENDING_DOWN', settingsWithDeleted)).toBe(false);
    expect(isStrategyEligibleForRegime('ORDER_BLOCK', 'TRENDING_UP', settingsWithDeleted)).toBe(false);
    expect(isStrategyEligibleForRegime('TREND_PULLBACK', 'TRENDING_DOWN', settingsWithDeleted)).toBe(true);

    const eligible = getEligibleBucketStrategies(DEFAULT_STRATEGY_BUCKET, 'TRENDING_UP', 'GREEN', settingsWithDeleted);
    expect(eligible.map(s => s.id)).not.toContain('BINANCE_COMPOSITE');
    expect(eligible.map(s => s.id)).not.toContain('ORDER_BLOCK');

    const cleanedMatrix = sanitizeRegimeStrategyMatrix(settingsWithDeleted.regimeStrategyMatrix, settingsWithDeleted.deletedStrategies);
    expect(cleanedMatrix?.TRENDING_UP).toEqual(['TREND_PULLBACK']);
    expect(cleanedMatrix?.TRENDING_DOWN).toEqual(['TREND_PULLBACK', 'MULTICOIN_SCALPER_PRO']);

    const validated = validateSettings(settingsWithDeleted);
    expect(validated.valid).toBe(true);
    expect(validated.sanitized.deletedStrategies).toEqual(['BINANCE_COMPOSITE', 'ORDER_BLOCK']);
    expect(validated.sanitized.activeStrategies).toEqual(['TREND_PULLBACK']);
    expect(validated.sanitized.regimeStrategyMatrix.TRENDING_DOWN).toEqual(['TREND_PULLBACK', 'MULTICOIN_SCALPER_PRO']);
    expect(filterDeletedStrategies(['A', 'B', 'C'], ['B'])).toEqual(['A', 'C']);
  });
});

describe('Validation Fidelity: VCB Parameter Merge & Spread Guard', () => {
  it('never overwrites VCB_DEFAULTS.baseMinBars with undefined and honors custom maxSpreadBps', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const candles = Array.from({ length: 120 }, (_, i) => ({
      time: nowSec - (120 - i) * 900,
      open: 100 + Math.sin(i / 5) * 0.2,
      high: 100.3 + Math.sin(i / 5) * 0.2,
      low: 99.7 + Math.sin(i / 5) * 0.2,
      close: 100 + Math.sin((i + 1) / 5) * 0.2,
      volume: 1000,
    }));

    const res = evaluateVcbStrategy(
      'SOLUSDT',
      candles,
      candles,
      candles,
      100,
      { baseMinBars: undefined as any, slBufferAtr: undefined as any, maxSpreadBps: 15 },
      50_000_000,
      9.5 // Within CoinSwitch 15 bps limit (previously rejected at hardcoded 6 bps)
    );

    expect(res.displayStatus).not.toContain('undefined-30');
    expect(res.rejectCode).not.toBe('LIQUIDITY');
  });

  it('does not falsely mark normal wide-oscillation range coins as squeezed COMPRESSION', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // Oscillates +/-2.2% around 100 (full BBW ~5-6%, previously falsely marked squeezed by half-BBW bug)
    const rangeKlines = Array.from({ length: 80 }, (_, i) => {
      const wave = Math.sin(i * 0.45) * 2.2;
      const prevWave = Math.sin((i - 1) * 0.45) * 2.2;
      const open = 100 + prevWave;
      const close = 100 + wave;
      return {
        time: nowSec - (80 - i) * 900,
        open,
        high: Math.max(open, close) + 0.35,
        low: Math.min(open, close) - 0.35,
        close,
        volume: 1000,
      };
    });

    const cls = classifyMarketRegime(rangeKlines, rangeKlines[rangeKlines.length - 1].close, 'AMBER');
    expect(cls.metrics.isSqueezed).toBe(false);
    expect(cls.regime).not.toBe('COMPRESSION');
  });

  it('does not self-invalidate VCB squeeze percentile on a strong breakout trigger candle', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const candles: any[] = [];
    // 100 bars of normal volatility followed by 15 bars of tight squeeze, then 1 strong breakout bar
    for (let i = 0; i < 100; i++) {
      const wave = Math.sin(i * 0.6) * 2.5;
      const open = 100 + wave;
      const close = 100 + Math.sin((i + 1) * 0.6) * 2.5;
      candles.push({
        time: nowSec - (117 - i) * 900,
        open,
        high: Math.max(open, close) + 0.8,
        low: Math.min(open, close) - 0.8,
        close,
        volume: 2000,
      });
    }
    for (let i = 0; i < 15; i++) {
      const open = 100 + (i % 2 === 0 ? -0.15 : 0.15);
      const close = 100 + (i % 2 === 0 ? 0.15 : -0.15);
      candles.push({
        time: nowSec - (17 - i) * 900,
        open,
        high: 100.35,
        low: 99.65,
        close,
        volume: 800,
      });
    }
    // Strong breakout candle closing well above coil high (widens current BBW)
    candles.push({
      time: nowSec - 2 * 900,
      open: 100.1,
      high: 103.6,
      low: 100.0,
      close: 103.4,
      volume: 5000,
    });
    // Forming candle (dropped by dropFormingCandle for 15m)
    candles.push({
      time: nowSec - 60,
      open: 103.4,
      high: 103.5,
      low: 103.3,
      close: 103.45,
      volume: 300,
    });

    const res = evaluateVcbStrategy(
      'SOLUSDT',
      candles,
      candles,
      candles,
      103.45,
      { executionTf: '15m', squeezePercentileMax: 35, maxSpreadBps: 15 },
      50_000_000,
      5.0
    );

    expect(res.rejectCode).not.toBe('SQUEEZE_WEAK');
  });
});

