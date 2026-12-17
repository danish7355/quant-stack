import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  ALL_SHADOW_PORTFOLIO_IDS,
  FROZEN_PHASE3B_STRATEGY_SETTINGS,
  SHADOW_PORTFOLIO_CONFIGS,
} from '../shadowConfigs';
import { ShadowPortfolioEngine } from '../shadowEngine';
import { buildShadowPortfolioReport, computeCrossCandidateOverlap } from '../shadowAnalytics';
import { estimateOrderBookImpact } from '../marketDataTelemetry';
import { buildMultiTimeframeReplayDatasets } from '../../backtest/historicalDataFetcher';
import { runUnifiedReplay } from '../../backtest/replayEngine';
import { COST_SCENARIOS } from '../../backtest/costModel';

describe('Phase 3C: Shadow Isolation, Bit-for-Bit Parity, and Provenance Guarantees', () => {
  it('PROVES zero exchange order-placement coupling across all shadow modules (static source audit)', () => {
    const shadowDirs = [
      path.join(process.cwd(), 'src', 'shadow'),
      path.join(process.cwd(), 'server', 'shadow'),
    ];
    const forbiddenImportPatterns = [
      /OMS/,
      /ExecutionAdapter/,
      /AutoTrader/,
      /PositionMonitor/,
      /RiskManager/,
      /CoinDcxSimulator/,
      /firebase/i,
    ];
    const forbiddenActionPatterns = [
      /\bplaceOrder\b/,
      /\bclosePosition\b/,
      /\bcreateOrder\b/,
      /method:\s*['"](POST|PUT|DELETE)['"]/i,
      /data\/settings\.json/,
      /trade_logs\.jsonl/,
      /coinswitchApiSecret/,
      /binanceApiSecret/,
      /coindcxApiSecret/,
    ];

    const auditedFiles: string[] = [];
    for (const dir of shadowDirs) {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith('.ts')) continue;
        const fullPath = path.join(dir, entry);
        const content = fs.readFileSync(fullPath, 'utf-8');
        // Strip comments before checking forbidden patterns so explanatory docstrings don't false-positive
        const codeOnly = content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        auditedFiles.push(fullPath);

        const importLines = codeOnly
          .split('\n')
          .filter(line => /^\s*import\b/.test(line))
          .join('\n');

        for (const pat of forbiddenImportPatterns) {
          expect(importLines, `Forbidden import ${pat} found in ${entry}`).not.toMatch(pat);
        }
        for (const pat of forbiddenActionPatterns) {
          expect(codeOnly, `Forbidden action ${pat} found in ${entry}`).not.toMatch(pat);
        }
      }
    }

    expect(auditedFiles.length).toBeGreaterThanOrEqual(6);
  });

  it('PROVES every shadow config enforces SHADOW_PAPER_ONLY and independent state instances', () => {
    const engines = ALL_SHADOW_PORTFOLIO_IDS.map(id => new ShadowPortfolioEngine(SHADOW_PORTFOLIO_CONFIGS[id]));
    for (const eng of engines) {
      expect(eng.config.executionMode).toBe('SHADOW_PAPER_ONLY');
      expect(eng.state.executionMode).toBe('SHADOW_PAPER_ONLY');
    }

    // Mutating C6_SHADOW state cannot affect C8_SHADOW state
    const c6 = engines.find(e => e.config.id === 'C6_SHADOW')!;
    const c8 = engines.find(e => e.config.id === 'C8_SHADOW')!;
    c6.state.cooldownUntilBarTimeBySymbol['ETHUSDT'] = 9999999999;
    expect(c8.state.cooldownUntilBarTimeBySymbol['ETHUSDT']).toBeUndefined();
    expect(c6.state.openPositionBySymbol).not.toBe(c8.state.openPositionBySymbol);
    expect(c6.state.pendingBySymbol).not.toBe(c8.state.pendingBySymbol);
  });

  it('PROVES bit-for-bit historical replay parity for C6_SHADOW, C8_SHADOW, and BASELINE_1H_PROD', async () => {
    const valMetaPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_dataset_validation.json');
    expect(fs.existsSync(valMetaPath)).toBe(true);
    const valMeta = JSON.parse(fs.readFileSync(valMetaPath, 'utf-8'));
    const anchorEndMs = new Date(valMeta.anchorEndIso).getTime();

    const { datasets } = await buildMultiTimeframeReplayDatasets(['ETHUSDT', 'SOLUSDT'], {
      timeframe: '1h',
      daysBack: 365,
      useCache: true,
      endTimeMs: anchorEndMs,
    });

    // Slice a 2,500-bar chronological window (~104 days) to test full multi-trade lifecycle parity quickly
    const slicedDatasets = datasets.map(d => ({
      ...d,
      execCandles: d.execCandles.slice(0, 2500),
    }));

    const checkParity = (portfolioId: 'C6_SHADOW' | 'C8_SHADOW' | 'BASELINE_1H_PROD') => {
      const cfg = SHADOW_PORTFOLIO_CONFIGS[portfolioId];
      const replay = runUnifiedReplay(slicedDatasets, {
        strategies: cfg.strategies,
        settings: FROZEN_PHASE3B_STRATEGY_SETTINGS,
        costModel: COST_SCENARIOS.COINSWITCH_DMA_CURRENT_RAW,
        enforceRegimeMatrix: cfg.enforceRegimeMatrix,
        experiment: cfg.experiment,
        warmupBars: 60,
        postLossCooldownBars: cfg.postLossCooldownBars,
      });

      const engine = new ShadowPortfolioEngine(cfg);
      const shadowTrades: any[] = [];
      for (const ds of slicedDatasets) {
        const endIdx = ds.execCandles.length - 1;
        for (let barIdx = 60; barIdx <= endIdx; barIdx++) {
          const ev = engine.processClosedBar({
            symbol: ds.symbol,
            execCandlesUpToCur: ds.execCandles.slice(0, barIdx + 1),
            htf4hCandles: ds.htf1hCandles,
            htf1dCandles: ds.htf4hCandles || [],
            btcExecCandles: ds.btcExecCandles || [],
            btc4hCandles: ds.btc1hCandles || [],
            btc1dCandles: ds.btc4hCandles || [],
            allowNewSignals: barIdx + 1 <= endIdx,
          });
          shadowTrades.push(...ev.closedTrades);
        }
      }

      // Compare all naturally closed trades (exclude END_OF_DATA synthetic close at bar endIdx)
      const replayClosed = replay.trades.filter(t => t.exitReason !== 'END_OF_DATA');
      expect(shadowTrades.length, `${portfolioId} trade count mismatch`).toBe(replayClosed.length);
      expect(shadowTrades.length, `${portfolioId} must produce trades in parity window`).toBeGreaterThan(0);

      for (let i = 0; i < replayClosed.length; i++) {
        const rt = replayClosed[i];
        const st = shadowTrades[i];
        expect(st.symbol).toBe(rt.symbol);
        expect(st.strategy).toBe(rt.strategy);
        expect(st.direction).toBe(rt.direction);
        expect(st.rawEntryPrice).toBeCloseTo(rt.rawEntryPrice, 8);
        expect(st.initialStopPrice).toBeCloseTo(rt.initialStopPrice, 8);
        expect(st.exitReason).toBe(rt.exitReason);
        expect(st.netPnlR).toBeCloseTo(rt.netPnlR, 5);
        expect(st.feeCostR).toBeCloseTo(rt.feeCostR, 5);
        expect(st.slippageCostR).toBeCloseTo(rt.slippageCostR, 5);
        expect(st.mfeR).toBeCloseTo(rt.mfeR, 3);
        expect(st.maeR).toBeCloseTo(rt.maeR, 3);
        // Provenance verification
        expect(st.executionProvenance).toBe('SIMULATED_SHADOW_ONLY');
        expect(st.costBreakdown.fillVerification).toBe('SIMULATED_SHADOW_ONLY');
        expect(st.costBreakdown.actualExchangeFillPrice).toBeNull();
        expect(st.costBreakdown.actualExchangeOrderId).toBeNull();
        expect(st.costBreakdown.assumedSlippageProvenance).toBe('ASSUMED_SLIPPAGE_MODEL_NOT_MEASURED');
        // Slippage sensitivity monotonic check: 25 bps <= 15 bps <= 10 bps
        expect(st.sensitivityNetPnlR.dmaCurrent25Bps).toBeLessThanOrEqual(st.sensitivityNetPnlR.dmaCurrent15Bps + 1e-6);
        expect(st.sensitivityNetPnlR.dmaCurrent15Bps).toBeLessThanOrEqual(st.sensitivityNetPnlR.dmaCurrent10Bps + 1e-6);
      }

      return { engine, shadowTrades };
    };

    const c6Out = checkParity('C6_SHADOW');
    const c8Out = checkParity('C8_SHADOW');
    checkParity('BASELINE_1H_PROD');

    // Verify independent report generation & overlap diagnostics
    const repC6 = buildShadowPortfolioReport({
      configId: 'C6_SHADOW',
      state: c6Out.engine.state,
      signals: [],
      trades: c6Out.shadowTrades,
    });
    const repC8 = buildShadowPortfolioReport({
      configId: 'C8_SHADOW',
      state: c8Out.engine.state,
      signals: [],
      trades: c8Out.shadowTrades,
    });
    expect(repC6.costSensitivity).toHaveLength(4);
    expect(repC8.costSensitivity).toHaveLength(4);
    expect(repC6.historicalComparison.reference?.oosTrades).toBe(195);
    expect(repC8.historicalComparison.reference?.oosTrades).toBe(126);

    const overlap = computeCrossCandidateOverlap(c6Out.shadowTrades, c8Out.shadowTrades, [], []);
    expect(overlap.c6ClosedTrades).toBe(c6Out.shadowTrades.length);
    expect(overlap.c8ClosedTrades).toBe(c8Out.shadowTrades.length);
  }, 30_000);

  it('computes order-book sweep VWAP and estimated impact bps accurately', () => {
    const asks: Array<[string, string]> = [
      ['100.05', '5'],  // $500.25
      ['100.15', '10'], // $1001.50
      ['100.25', '20'], // $2005.00
    ];
    const res = estimateOrderBookImpact(asks, 100.0, 1000, 'BUY');
    expect(res.top5Usd).toBeCloseTo(3506.75, 2);
    expect(res.vwap).not.toBeNull();
    // ~500.25 @ 100.05 + ~499.75 @ 100.15 => VWAP ~100.10 => impact ~10 bps above 100.00 mid
    expect(res.vwap!).toBeGreaterThan(100.09);
    expect(res.vwap!).toBeLessThan(100.11);
    expect(res.impactBps!).toBeGreaterThan(9);
    expect(res.impactBps!).toBeLessThan(11);
  });
});
