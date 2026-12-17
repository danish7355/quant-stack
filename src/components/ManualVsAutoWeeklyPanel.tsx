import React, { useMemo } from 'react';
import { TradeLog } from '../types';
import { analyzeTradeLogAccuracy } from '../shared/tradeLogUtils';
import { Calendar, Bot, UserCheck, Scale, CheckCircle2, Clock } from 'lucide-react';

interface ManualVsAutoWeeklyPanelProps {
  logs: TradeLog[];
  currencySymbol?: string;
}

export default function ManualVsAutoWeeklyPanel({
  logs,
  currencySymbol = '₹',
}: ManualVsAutoWeeklyPanelProps) {
  const report = useMemo(() => analyzeTradeLogAccuracy(logs as any), [logs]);
  const {
    automatedSampleProgress: sample,
    weeklyManualVsAuto,
    weeklyManualVsAutoMode,
    manualReasonSummary,
    segments,
  } = report;

  const manualSeg = weeklyManualVsAutoMode === 'LIVE' ? segments.liveManual : segments.paperManual;
  const autoSeg = weeklyManualVsAutoMode === 'LIVE' ? segments.liveAutomated : segments.paperAutomated;

  const fmtPnl = (val: number) => `${val >= 0 ? '+' : '-'}${currencySymbol}${Math.abs(val).toFixed(2)}`;

  return (
    <div className="space-y-4">
      {/* 1. 100-Automated-Trade Sample Readiness Tracker */}
      <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Scale className="w-4 h-4 text-sky-400" />
            <div>
              <h3 className="text-xs font-bold text-gray-100 uppercase tracking-wider">
                Automated Strategy Evaluation Sample ({sample.liveAutomatedTrades} / {sample.targetAutomatedTrades})
              </h3>
              <p className="text-[11px] text-gray-400 mt-0.5">
                Judge strategy expectancy on ~{sample.targetAutomatedTrades} automated trades, not {sample.liveAllTrades}. Keep sizing modest while collecting sample.
              </p>
            </div>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-md border ${
              sample.readyForVerdict
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                : 'bg-amber-500/15 text-amber-300 border-amber-500/40'
            }`}
          >
            {sample.readyForVerdict ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5" /> Sample Ready for Verdict
              </>
            ) : (
              <>
                <Clock className="w-3.5 h-3.5" /> {sample.remainingTrades} Auto Trades Remaining
              </>
            )}
          </span>
        </div>

        {/* Progress Bar */}
        <div className="space-y-1.5">
          <div className="flex justify-between text-[11px] font-mono text-gray-400">
            <span>
              Automated progress: <strong className="text-gray-100">{sample.liveAutomatedTrades}</strong> / {sample.targetAutomatedTrades} ({sample.progressPct}%)
            </span>
            <span>
              Total closed ({weeklyManualVsAutoMode}): <strong className="text-gray-200">{sample.liveAllTrades}</strong> ({sample.liveAllWinRatePct.toFixed(1)}% WR)
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-[#0D1117] border border-[#232B3B] overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${
                sample.readyForVerdict ? 'bg-emerald-500' : 'bg-sky-500'
              }`}
              style={{ width: `${Math.max(2, Math.min(100, sample.progressPct))}%` }}
            />
          </div>
        </div>

        {/* Variance & Sizing Discipline Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="bg-[#0D1117] border border-[#232B3B] rounded-lg p-3">
            <div className="text-[10px] uppercase tracking-wider text-gray-400 font-semibold">
              Losing Streak Context
            </div>
            <div className="mt-1 font-mono text-sm font-bold text-gray-100">
              Max Observed: {sample.longestObservedLosingStreak} losses
              <span className="text-[11px] text-gray-400 font-normal ml-1.5">
                (Expected ~{sample.expectedMaxLosingStreakAtCurrentWR} at {sample.liveAllWinRatePct.toFixed(0)}% WR)
              </span>
            </div>
            <p className="text-[10px] text-gray-500 mt-1">
              An 8-trade losing streak is statistically normal around a ~46% win rate.
            </p>
          </div>

          <div className="bg-[#0D1117] border border-[#232B3B] rounded-lg p-3">
            <div className="text-[10px] uppercase tracking-wider text-gray-400 font-semibold">
              Strategy Sizing Discipline
            </div>
            <div className="mt-1 font-mono text-xs text-gray-200 space-y-0.5">
              <div>
                <span className="text-emerald-400 font-bold">1.0x</span> TREND_PULLBACK · RANGE_REGIME_V1
              </div>
              <div>
                <span className="text-amber-300 font-bold">0.5x</span> COIL_BREAKOUT (until live auto wins)
              </div>
            </div>
          </div>

          <div className="bg-[#0D1117] border border-[#232B3B] rounded-lg p-3">
            <div className="text-[10px] uppercase tracking-wider text-gray-400 font-semibold">
              Autopilot Runner Trail
            </div>
            <div className="mt-1 font-mono text-xs text-gray-200">
              Tightened above <span className="text-sky-400 font-bold">+1.5R</span>
            </div>
            <p className="text-[10px] text-gray-500 mt-1">
              Locks ≥50% of peak gain (+0.75R at +1.5R) with tighter 1.6x → 1.1x ATR trail.
            </p>
          </div>
        </div>
      </div>

      {/* 2. Weekly Manual vs Automated P&L Comparison */}
      <div className="bg-[#161B22] border border-[#30363D] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-emerald-400" />
            <div>
              <h3 className="text-xs font-bold text-gray-100 uppercase tracking-wider">
                Weekly Manual vs Automated P&amp;L ({weeklyManualVsAutoMode})
              </h3>
              <p className="text-[11px] text-gray-400 mt-0.5">
                Track whether manual exits continue to outperform autopilot and review logged reasons weekly.
              </p>
            </div>
          </div>
        </div>

        {/* Summary Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="bg-[#0D1117] border border-[#232B3B] rounded-lg p-3.5 flex items-center justify-between">
            <div>
              <div className="text-[10px] uppercase font-bold tracking-wider text-amber-300 flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5" /> Manual Closes
              </div>
              <div className="text-xs text-gray-400 font-mono mt-1">
                {manualSeg.trades} trades · {manualSeg.wins}W / {manualSeg.losses}L ({manualSeg.winRatePct.toFixed(1)}% WR)
              </div>
            </div>
            <div className="text-right font-mono">
              <div className={`text-lg font-black ${manualSeg.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {fmtPnl(manualSeg.netProfit)}
              </div>
              <div className="text-[10px] text-gray-500">
                Avg {fmtPnl(manualSeg.expectancy)}/trade
              </div>
            </div>
          </div>

          <div className="bg-[#0D1117] border border-[#232B3B] rounded-lg p-3.5 flex items-center justify-between">
            <div>
              <div className="text-[10px] uppercase font-bold tracking-wider text-sky-300 flex items-center gap-1.5">
                <Bot className="w-3.5 h-3.5" /> Automated Closes
              </div>
              <div className="text-xs text-gray-400 font-mono mt-1">
                {autoSeg.trades} trades · {autoSeg.wins}W / {autoSeg.losses}L ({autoSeg.winRatePct.toFixed(1)}% WR)
              </div>
            </div>
            <div className="text-right font-mono">
              <div className={`text-lg font-black ${autoSeg.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {fmtPnl(autoSeg.netProfit)}
              </div>
              <div className="text-[10px] text-gray-500">
                Avg {fmtPnl(autoSeg.expectancy)}/trade
              </div>
            </div>
          </div>
        </div>

        {/* Weekly Breakdown Table */}
        {weeklyManualVsAuto.length === 0 ? (
          <div className="text-center py-6 text-xs text-gray-500">
            No closed trades yet to compare weekly Manual vs Automated P&amp;L.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse font-mono">
              <thead>
                <tr className="border-b border-[#232B3B] text-[10px] uppercase tracking-wider text-gray-400 font-sans">
                  <th className="py-2 pr-3">Week (UTC)</th>
                  <th className="py-2 px-2 text-right">Manual (W/T)</th>
                  <th className="py-2 px-2 text-right">Manual P&amp;L</th>
                  <th className="py-2 px-2 text-right">Auto (W/T)</th>
                  <th className="py-2 px-2 text-right">Auto P&amp;L</th>
                  <th className="py-2 px-2 text-right">Combined</th>
                  <th className="py-2 pl-3">Logged Manual Reasons</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2638]">
                {weeklyManualVsAuto.map((row) => (
                  <tr key={row.weekKey} className="hover:bg-[#1B2230]/50">
                    <td className="py-2.5 pr-3 text-gray-200 font-semibold whitespace-nowrap">
                      {row.weekLabel}
                    </td>
                    <td className="py-2.5 px-2 text-right text-gray-300">
                      {row.manual.wins}/{row.manual.trades}
                      {row.manual.trades > 0 && (
                        <span className="text-[10px] text-gray-500 ml-1">({row.manual.winRatePct.toFixed(0)}%)</span>
                      )}
                    </td>
                    <td className={`py-2.5 px-2 text-right font-bold ${row.manual.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {row.manual.trades > 0 ? fmtPnl(row.manual.netProfit) : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right text-gray-300">
                      {row.automated.wins}/{row.automated.trades}
                      {row.automated.trades > 0 && (
                        <span className="text-[10px] text-gray-500 ml-1">({row.automated.winRatePct.toFixed(0)}%)</span>
                      )}
                    </td>
                    <td className={`py-2.5 px-2 text-right font-bold ${row.automated.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {row.automated.trades > 0 ? fmtPnl(row.automated.netProfit) : '—'}
                    </td>
                    <td className={`py-2.5 px-2 text-right font-bold ${row.combinedNetProfit >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                      {fmtPnl(row.combinedNetProfit)}
                    </td>
                    <td className="py-2.5 pl-3 font-sans text-[11px] text-gray-400">
                      {row.manualReasons.length === 0 ? (
                        <span className="text-gray-600">—</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {row.manualReasons.slice(0, 3).map((r) => (
                            <span
                              key={r.category}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#0D1117] border border-[#2A3447] text-[10px] text-gray-300"
                            >
                              {r.label} ({r.count})
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Logged Manual Exit Reasons Breakdown */}
        {manualReasonSummary.length > 0 && (
          <div className="pt-3 border-t border-[#232B3B]">
            <div className="text-[10px] uppercase font-bold tracking-wider text-gray-400 mb-2">
              Manual Close Attribution by Logged Reason
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-xs">
              {manualReasonSummary.map((item) => (
                <div
                  key={item.category}
                  className="bg-[#0D1117] border border-[#232B3B] rounded-lg px-3 py-2 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-gray-200 font-medium truncate" title={item.label}>
                      {item.label}
                    </div>
                    <div className="text-[10px] font-mono text-gray-500">
                      {item.count} closes · {item.wins}W / {item.losses}L
                    </div>
                  </div>
                  <div className={`font-mono font-bold text-right shrink-0 ${item.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {fmtPnl(item.netProfit)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
