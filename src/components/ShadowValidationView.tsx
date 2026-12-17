import React, { useEffect, useState, useCallback } from 'react';
import {
  ShieldCheck,
  RefreshCw,
  Activity,
  FlaskConical,
  AlertTriangle,
  Layers,
  Clock,
  BarChart2,
  Eye,
} from 'lucide-react';
import type { ShadowPortfolioId } from '../shadow/shadowConfigs';
import type { ShadowPortfolioReport, CrossCandidateOverlapReport } from '../shadow/shadowAnalytics';
import type { LiveMarketTelemetryState } from '../../server/shadow/shadowStorage';

interface ShadowSummaryResponse {
  executionMode: 'SHADOW_PAPER_ONLY';
  isRunning: boolean;
  isScanning: boolean;
  lastCycleAtIso: string | null;
  lastCycleDurationMs: number | null;
  lastError: string | null;
  universeSymbols: string[];
  macroAnchorSymbol: 'BTCUSDT';
  isolationGuarantee: string;
  liveTelemetry: LiveMarketTelemetryState | null;
  overlapDiagnostics: CrossCandidateOverlapReport;
  portfolios: Record<ShadowPortfolioId, ShadowPortfolioReport>;
}

const PORTFOLIO_ORDER: ShadowPortfolioId[] = [
  'C6_SHADOW',
  'C8_SHADOW',
  'BASELINE_1H_PROD',
  'OBS_REGIME_COIL_COMP',
  'OBS_REGIME_RANGE_V1',
];

function fmtR(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(3)}R`;
}

function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}%`;
}

export const ShadowValidationView: React.FC = () => {
  const [summary, setSummary] = useState<ShadowSummaryResponse | null>(null);
  const [selectedId, setSelectedId] = useState<ShadowPortfolioId>('C6_SHADOW');
  const [loading, setLoading] = useState<boolean>(true);
  const [scanning, setScanning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    try {
      const res = await fetch('/api/shadow/summary');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as ShadowSummaryResponse;
      setSummary(data);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Failed to load shadow validation state');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSummary();
    const t = setInterval(loadSummary, 30_000);
    return () => clearInterval(t);
  }, [loadSummary]);

  const handleRunScan = async () => {
    setScanning(true);
    try {
      const res = await fetch('/api/shadow/scan', { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data?.summary) setSummary(data.summary);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Shadow scan failed');
    } finally {
      setScanning(false);
    }
  };

  if (loading && !summary) {
    return (
      <div className="max-w-7xl mx-auto p-6 bg-[#121721] border border-[#232B3B] rounded-xl flex items-center gap-3 text-gray-300 text-sm">
        <RefreshCw size={16} className="animate-spin text-sky-400" />
        <span>Loading Phase 3C Shadow Validation environment...</span>
      </div>
    );
  }

  const active = summary?.portfolios?.[selectedId];
  const c6 = summary?.portfolios?.C6_SHADOW;
  const c8 = summary?.portfolios?.C8_SHADOW;
  const base = summary?.portfolios?.BASELINE_1H_PROD;

  return (
    <div className="max-w-7xl mx-auto space-y-5 pb-10">
      {/* Strict Paper-Only Isolation Header */}
      <div className="bg-[#121721] border border-sky-500/30 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <FlaskConical size={18} className="text-sky-400" />
            <h2 className="text-base font-bold text-gray-100 tracking-tight">
              Phase 3C: Paper-Only Shadow Validation Lab
            </h2>
            <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 rounded">
              SHADOW_PAPER_ONLY
            </span>
          </div>
          <p className="text-xs text-gray-400 max-w-3xl">
            Strictly isolated prospective validation for <strong className="text-gray-200">C6_SHADOW</strong> and{' '}
            <strong className="text-gray-200">C8_SHADOW</strong> alongside the unchanged{' '}
            <strong className="text-gray-200">1H Production Reference Baseline</strong> and experimental regime
            observers. Zero exchange orders possible; production engine and settings remain completely untouched.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <div className="text-right text-[11px] text-gray-400 font-mono">
            <div>Last Scan: {summary?.lastCycleAtIso ? new Date(summary.lastCycleAtIso).toLocaleTimeString() : 'Pending'}</div>
            <div>BTC 4H Macro: <span className="text-gray-200 font-semibold">{summary?.liveTelemetry?.btcMacroRegimeExpRangeFix ?? '—'}</span> ({summary?.liveTelemetry?.btcMacroColor ?? '—'})</div>
          </div>
          <button
            type="button"
            onClick={handleRunScan}
            disabled={scanning}
            className="px-3 py-2 bg-sky-500/20 hover:bg-sky-500/30 disabled:opacity-50 text-sky-200 border border-sky-500/40 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
          >
            <RefreshCw size={13} className={scanning ? 'animate-spin' : ''} />
            <span>{scanning ? 'Scanning Live Feed...' : 'Run Shadow Scan'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded-lg px-4 py-2.5 text-xs flex items-center gap-2">
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {/* Independent Side-by-Side Candidate Cards (Never Combined) */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {[c6, c8, base].filter((p): p is ShadowPortfolioReport => Boolean(p)).map(p => {
          const isSelected = selectedId === p.configId;
          const ref = p.historicalComparison.reference;
          return (
            <button
              key={p.configId}
              type="button"
              onClick={() => setSelectedId(p.configId)}
              className={`text-left p-4 rounded-xl border transition cursor-pointer ${
                isSelected
                  ? 'bg-[#161E2E] border-sky-400/70'
                  : 'bg-[#121721] border-[#232B3B] hover:border-[#364156]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-2">
                <span className="text-xs font-bold text-gray-100 font-mono">{p.configId}</span>
                <span
                  className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                    p.role === 'CANDIDATE'
                      ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                      : 'bg-gray-700/40 text-gray-300 border-gray-600/40'
                  }`}
                >
                  {p.role === 'CANDIDATE' ? 'CANDIDATE' : 'BASELINE'}
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2 my-3 text-center bg-[#0E1117] rounded-lg p-2.5 border border-[#1E2534]">
                <div>
                  <div className="text-[10px] text-gray-500 uppercase">Closed</div>
                  <div className="text-sm font-bold font-mono text-gray-100">
                    {p.overall.trades}
                    <span className="text-[10px] text-gray-500 font-normal">/{p.forwardValidation.minTradesRequired}</span>
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-gray-500 uppercase">Win Rate</div>
                  <div className="text-sm font-bold font-mono text-gray-100">
                    {p.overall.trades > 0 ? fmtPct(p.overall.winRatePct) : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-gray-500 uppercase">Net R</div>
                  <div
                    className={`text-sm font-bold font-mono ${
                      p.overall.netProfitR > 0
                        ? 'text-emerald-400'
                        : p.overall.netProfitR < 0
                          ? 'text-rose-400'
                          : 'text-gray-300'
                    }`}
                  >
                    {p.overall.trades > 0 ? fmtR(p.overall.netProfitR) : '0.000R'}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px] text-gray-400">
                <span>
                  Open: <strong className="text-gray-200">{p.openPositions.length}</strong> | Pending:{' '}
                  <strong className="text-gray-200">{p.pendingOrders.length}</strong>
                </span>
                <span>
                  Signals: <strong className="text-gray-200">{p.counters.acceptedSignals}</strong> acc
                </span>
              </div>

              {ref && (
                <div className="mt-2.5 pt-2.5 border-t border-[#1E2534] text-[10px] text-gray-400 flex items-center justify-between font-mono">
                  <span>Phase 3B OOS Ref:</span>
                  <span className="text-gray-300">
                    {ref.winRatePct}% WR | {fmtR(ref.expectancyR)} | PF {ref.profitFactor.toFixed(2)}
                  </span>
                </div>
              )}
            </button>
          );
        })}
      </div>

      {/* Portfolio Selector Strip Including Experimental Regime Observers */}
      <div className="flex flex-wrap items-center gap-2">
        {PORTFOLIO_ORDER.map(id => {
          const p = summary?.portfolios?.[id];
          if (!p) return null;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setSelectedId(id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-mono border transition cursor-pointer flex items-center gap-1.5 ${
                selectedId === id
                  ? 'bg-[#21262D] border-sky-400/60 text-sky-200 font-bold'
                  : 'bg-[#121721] border-[#232B3B] text-gray-400 hover:text-gray-200'
              }`}
            >
              {p.role === 'EXPERIMENTAL_OBSERVATION' && <Eye size={12} className="text-amber-400" />}
              <span>{id}</span>
              <span className="text-[10px] text-gray-500">({p.overall.trades}T)</span>
            </button>
          );
        })}
      </div>

      {/* Selected Portfolio Deep Detail */}
      {active && (
        <div className="space-y-4">
          <div className="bg-[#121721] border border-[#232B3B] rounded-xl p-4 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 border-b border-[#232B3B] pb-3">
              <div>
                <h3 className="text-sm font-bold text-gray-100">{active.label}</h3>
                <div className="text-[11px] text-gray-400 font-mono mt-0.5">
                  Prospective Window Start: {new Date(active.prospectiveStartIso).toLocaleString()} ({active.observationDaysElapsed}d elapsed) • Bars Evaluated: {active.counters.barsEvaluated}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={`px-2.5 py-1 rounded text-[11px] font-bold font-mono border ${
                    active.forwardValidation.status === 'PASSING_INITIAL_CRITERIA'
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                      : active.forwardValidation.status === 'INVESTIGATE_DETERIORATION'
                        ? 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                        : 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                  }`}
                >
                  {active.forwardValidation.status}
                </span>
              </div>
            </div>

            {/* Prospective Metrics Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
              {[
                { label: 'Closed Trades', val: `${active.overall.trades} (eff ${active.statistics.effectiveIndependentClusters})` },
                {
                  label: 'Win Rate (95% CI)',
                  val:
                    active.overall.trades > 0
                      ? `${active.overall.winRatePct}% [${active.statistics.winRateCI95Pct.lower95}–${active.statistics.winRateCI95Pct.upper95}%]`
                      : 'Collecting...',
                },
                {
                  label: 'Expectancy (Cluster CI)',
                  val:
                    active.overall.trades > 0
                      ? `${fmtR(active.overall.expectancyR)} [${active.statistics.clusterAdjustedExpectancyCI95R.lower95}..${active.statistics.clusterAdjustedExpectancyCI95R.upper95}]`
                      : 'Collecting...',
                },
                { label: 'Profit Factor', val: active.overall.trades > 0 ? active.overall.profitFactor.toFixed(3) : '—' },
                { label: 'Max Drawdown', val: active.overall.trades > 0 ? `${active.overall.maxDrawdownR.toFixed(2)}R` : '0.00R' },
                {
                  label: 'Avg MFE / MAE',
                  val: active.overall.trades > 0 ? `${active.overall.avgMfeR.toFixed(2)}R / ${active.overall.avgMaeR.toFixed(2)}R` : '—',
                },
              ].map(m => (
                <div key={m.label} className="bg-[#0E1117] border border-[#1E2534] rounded-lg p-2.5">
                  <div className="text-[10px] text-gray-500 uppercase">{m.label}</div>
                  <div className="text-xs font-bold font-mono text-gray-100 mt-1">{m.val}</div>
                </div>
              ))}
            </div>

            {/* Cost Sensitivity Table (10 / 15 / 25 bps + V2) & Long/Short Split */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="bg-[#0E1117] border border-[#1E2534] rounded-lg p-3">
                <div className="text-xs font-bold text-gray-200 mb-2 flex items-center gap-1.5">
                  <BarChart2 size={13} className="text-sky-400" />
                  <span>Execution-Cost & Slippage Sensitivity (Assumed Slippage)</span>
                </div>
                <table className="w-full text-[11px] font-mono">
                  <thead className="text-gray-500 border-b border-[#1E2534]">
                    <tr>
                      <th className="text-left py-1">Scenario</th>
                      <th className="text-right py-1">WR</th>
                      <th className="text-right py-1">Exp R</th>
                      <th className="text-right py-1">PF</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1A202E] text-gray-300">
                    {active.costSensitivity.map(row => (
                      <tr key={row.scenarioLabel}>
                        <td className="py-1.5 pr-2">{row.scenarioLabel}</td>
                        <td className="text-right py-1.5">{row.trades > 0 ? fmtPct(row.winRatePct) : '—'}</td>
                        <td className="text-right py-1.5">{row.trades > 0 ? fmtR(row.expectancyR) : '—'}</td>
                        <td className="text-right py-1.5">{row.trades > 0 ? row.profitFactor.toFixed(2) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="bg-[#0E1117] border border-[#1E2534] rounded-lg p-3 space-y-2.5">
                <div className="text-xs font-bold text-gray-200 flex items-center gap-1.5">
                  <Layers size={13} className="text-sky-400" />
                  <span>Direction Split & Cross-Candidate Overlap</span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                  <div className="p-2 rounded bg-[#121721] border border-[#1E2534]">
                    <div className="text-emerald-400 font-bold">LONG</div>
                    <div>N={active.byDirection.LONG.trades} | WR={active.byDirection.LONG.trades > 0 ? fmtPct(active.byDirection.LONG.winRatePct) : '—'}</div>
                    <div>Net={fmtR(active.byDirection.LONG.netProfitR)} | PF={active.byDirection.LONG.trades > 0 ? active.byDirection.LONG.profitFactor.toFixed(2) : '—'}</div>
                  </div>
                  <div className="p-2 rounded bg-[#121721] border border-[#1E2534]">
                    <div className="text-rose-400 font-bold">SHORT</div>
                    <div>N={active.byDirection.SHORT.trades} | WR={active.byDirection.SHORT.trades > 0 ? fmtPct(active.byDirection.SHORT.winRatePct) : '—'}</div>
                    <div>Net={fmtR(active.byDirection.SHORT.netProfitR)} | PF={active.byDirection.SHORT.trades > 0 ? active.byDirection.SHORT.profitFactor.toFixed(2) : '—'}</div>
                  </div>
                </div>
                {summary?.overlapDiagnostics && (
                  <div className="text-[11px] text-gray-400 border-t border-[#1E2534] pt-2 font-mono">
                    C6 vs C8 Overlap Diagnostic (separate ledgers): {summary.overlapDiagnostics.overlappingTradeWindows} overlapping trade windows • {summary.overlapDiagnostics.overlappingSameSymbolDirection} same symbol/dir • {summary.overlapDiagnostics.overlappingSignalBars} adjacent signal bars
                  </div>
                )}
                <div className="text-[10px] text-amber-300/90 bg-amber-950/20 border border-amber-500/20 rounded p-2">
                  {active.telemetryCoverage.assumedSlippageNote}
                </div>
              </div>
            </div>

            {/* Active / Pending Shadow Orders */}
            {(active.openPositions.length > 0 || active.pendingOrders.length > 0) && (
              <div className="bg-[#0E1117] border border-[#1E2534] rounded-lg p-3">
                <div className="text-xs font-bold text-gray-200 mb-2 flex items-center gap-1.5">
                  <Activity size={13} className="text-emerald-400" />
                  <span>Open Simulated Positions ({active.openPositions.length}) & Pending Triggers ({active.pendingOrders.length})</span>
                </div>
                <div className="space-y-1.5 text-[11px] font-mono">
                  {active.openPositions.map(pos => (
                    <div key={pos.id} className="flex flex-wrap items-center justify-between gap-2 bg-[#121721] px-2.5 py-1.5 rounded border border-[#1E2534]">
                      <span>
                        <strong className="text-gray-100">{pos.symbol}</strong>{' '}
                        <span className={pos.direction === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}>{pos.direction}</span>{' '}
                        @ {pos.rawEntryPrice} (SL {pos.sl.toFixed(4)})
                      </span>
                      <span>
                        Unr: <strong>{fmtR(pos.liveUnrealizedR)}</strong> | MFE {pos.mfeR.toFixed(2)}R | Bars {pos.barsHeld}
                      </span>
                    </div>
                  ))}
                  {active.pendingOrders.map(pend => (
                    <div key={pend.signalId} className="flex flex-wrap items-center justify-between gap-2 bg-[#121721] px-2.5 py-1.5 rounded border border-amber-500/30">
                      <span>
                        <span className="text-amber-300">[PENDING]</span> <strong>{pend.candidate.symbol}</strong>{' '}
                        {pend.candidate.direction} • Trig: {pend.breakoutTriggerPrice ? pend.breakoutTriggerPrice.toFixed(4) : 'Next 1H Open'}
                      </span>
                      <span className="text-gray-400">
                        Expires: {new Date(pend.expiresAtBarTimeSec * 1000).toLocaleTimeString()}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Live L2 Order-Book & Multi-Timeframe Context Telemetry */}
          {summary?.liveTelemetry && (
            <div className="bg-[#121721] border border-[#232B3B] rounded-xl p-4">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <ShieldCheck size={15} className="text-emerald-400" />
                  <h3 className="text-xs font-bold uppercase tracking-wider text-gray-200">
                    Live Public Order-Book Depth & 1H/4H/1D Context Telemetry (8-Coin Universe)
                  </h3>
                </div>
                <span className="text-[10px] font-mono text-gray-400 flex items-center gap-1">
                  <Clock size={11} />
                  Observed Binance Public L2 • $1,000 Research Notional
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono">
                  <thead className="text-gray-500 border-b border-[#232B3B]">
                    <tr>
                      <th className="text-left py-1.5">Symbol</th>
                      <th className="text-left py-1.5">1H / 4H / 1D Bias</th>
                      <th className="text-left py-1.5">Regime (Prod / ExpFix)</th>
                      <th className="text-right py-1.5">Best Bid / Ask</th>
                      <th className="text-right py-1.5">Spread</th>
                      <th className="text-right py-1.5">Top-20 Depth</th>
                      <th className="text-right py-1.5">Est Impact</th>
                      <th className="text-right py-1.5">8h Funding</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1A202E] text-gray-300">
                    {Object.values(summary.liveTelemetry.symbols).map(sym => (
                      <tr key={sym.symbol}>
                        <td className="py-1.5 font-bold text-gray-100">{sym.symbol}</td>
                        <td className="py-1.5">
                          {sym.mtfContext.tf1h.trendDirection[0]}/{sym.mtfContext.tf4h.trendDirection[0]}/{sym.mtfContext.tf1d.trendDirection[0]}
                        </td>
                        <td className="py-1.5 text-[10px]">
                          {sym.coinRegimeProdExact} / <span className="text-sky-300">{sym.coinRegimeExpRangeFix}</span>
                        </td>
                        <td className="text-right py-1.5">
                          {sym.orderBook.bestBid ?? '—'} / {sym.orderBook.bestAsk ?? '—'}
                        </td>
                        <td className="text-right py-1.5">
                          {sym.orderBook.spreadBps !== null ? `${sym.orderBook.spreadBps.toFixed(2)} bps` : '—'}
                        </td>
                        <td className="text-right py-1.5">
                          {sym.orderBook.askDepthTop20Usd !== null
                            ? `$${Math.round((sym.orderBook.askDepthTop20Usd + (sym.orderBook.bidDepthTop20Usd || 0)) / 2).toLocaleString()}`
                            : '—'}
                        </td>
                        <td className="text-right py-1.5">
                          {sym.orderBook.estimatedMarketImpactBps !== null
                            ? `${sym.orderBook.estimatedMarketImpactBps.toFixed(3)} bps`
                            : '—'}
                        </td>
                        <td className="text-right py-1.5">
                          {sym.orderBook.observedFundingRate8hPct !== null
                            ? `${sym.orderBook.observedFundingRate8hPct.toFixed(4)}%`
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
