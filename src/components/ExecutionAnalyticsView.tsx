import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  ResponsiveContainer,
  ComposedChart,
  BarChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ReferenceLine,
  Cell,
} from 'recharts';
import {
  RefreshCw,
  AlertTriangle,
  AlertOctagon,
  CheckCircle2,
  PauseCircle,
  Archive,
  Search,
  ChevronDown,
  ChevronRight,
  ArrowUpDown,
  Sliders,
  Layers,
  Clock,
  Activity,
  Gauge,
} from 'lucide-react';

export type AnalyticsWindow = '24h' | '7d' | '14d' | '30d' | 'all';
export type OpportunityStatus = 'HEALTHY' | 'UNDERPERFORMING' | 'STARVED' | 'INACTIVE' | 'ARCHIVED';

export interface StrategyExecutionMetrics {
  strategy: string;
  label: string;
  isActive: boolean;
  isArchived: boolean;
  opportunityStatus: OpportunityStatus;
  statusReason: string;
  scansCount: number;
  signalsTriggered: number;
  gateBlockedCount: number;
  executedCount: number;
  executionsPer1000Scans: number | null;
  executionRatePct: number | null;
  signalCapturePct: number;
  gateBlockRatePct: number;
  tradesPerDay: number;
  avgTimeBetweenTradesMin: number | null;
  avgEvalLatencyMs: number | null;
  p50EvalLatencyMs: number | null;
  p95EvalLatencyMs: number | null;
  p99EvalLatencyMs: number | null;
  maxEvalLatencyMs: number | null;
  avgDispatchLatencyMs: number | null;
  p95DispatchLatencyMs: number | null;
  avgEndToEndLatencyMs: number | null;
  p95EndToEndLatencyMs: number | null;
  latencySampleCount: number;
  netProfit: number;
  winRatePct: number;
  profitFactor: number | null;
  topBlockers: { reason: string; count: number; pct: number }[];
  lastExecutedAt: string | null;
  lastScannedAt: string | null;
}

export interface ExecutionAnalyticsReport {
  generatedAt: string;
  window: AnalyticsWindow;
  windowHours: number;
  activeRegime: string;
  activeStrategies: string[];
  scanIntervalSec: number;
  coinUniverseSize: number;
  currencySymbol: string;
  summary: {
    totalScanCycles: number;
    scansPerHour: number;
    avgCycleDurationMs: number | null;
    p95CycleDurationMs: number | null;
    cycleUtilizationPct: number | null;
    peakCycleUtilizationPct: number | null;
    totalStrategyScans: number;
    totalSignalsTriggered: number;
    totalGateBlocked: number;
    totalExecuted: number;
    portfolioExecPer1000Scans: number;
    medianActiveExecPer1000Scans: number;
    avgEvalLatencyMs: number | null;
    p95EvalLatencyMs: number | null;
    p99EvalLatencyMs: number | null;
    maxEvalLatencyMs: number | null;
    avgDispatchLatencyMs: number | null;
    p95DispatchLatencyMs: number | null;
    avgEndToEndLatencyMs: number | null;
    underperformingCount: number;
    starvedCount: number;
    healthyActiveCount: number;
  };
  strategies: StrategyExecutionMetrics[];
  flaggedStrategies: {
    strategy: string;
    label: string;
    status: 'STARVED' | 'UNDERPERFORMING';
    scansCount: number;
    executedCount: number;
    executionsPer1000Scans: number;
    benchmarkPer1000Scans: number;
    reason: string;
    topBlocker: string | null;
  }[];
  timeline: {
    bucket: string;
    label: string;
    scans: number;
    signals: number;
    executions: number;
    avgLatencyMs: number | null;
  }[];
  recentEvents: {
    timestamp: string;
    type: 'EXECUTION' | 'GATE_BLOCK';
    strategy: string;
    symbol: string;
    direction: string;
    evalLatencyMs: number | null;
    dispatchLatencyMs: number | null;
    endToEndLatencyMs: number | null;
    outcome: string;
  }[];
}

interface ExecutionAnalyticsViewProps {
  onNavigateStrategies?: () => void;
  onNavigateSettings?: () => void;
}

type FilterMode = 'ALL' | 'FLAGGED' | 'ACTIVE';
type SortKey =
  | 'opportunityStatus'
  | 'scansCount'
  | 'signalsTriggered'
  | 'gateBlockedCount'
  | 'executedCount'
  | 'executionsPer1000Scans'
  | 'tradesPerDay'
  | 'avgEvalLatencyMs'
  | 'netProfit';

const WINDOWS: { value: AnalyticsWindow; label: string }[] = [
  { value: '24h', label: '24H' },
  { value: '7d', label: '7D' },
  { value: '14d', label: '14D' },
  { value: '30d', label: '30D' },
  { value: 'all', label: 'ALL' },
];

const STATUS_META: Record<
  OpportunityStatus,
  { label: string; colorClass: string; barHex: string; rank: number }
> = {
  STARVED: { label: 'Starved', colorClass: 'text-rose-400', barHex: '#F43F5E', rank: 0 },
  UNDERPERFORMING: { label: 'Underperforming', colorClass: 'text-amber-400', barHex: '#F59E0B', rank: 1 },
  HEALTHY: { label: 'Healthy', colorClass: 'text-emerald-400', barHex: '#10B981', rank: 2 },
  INACTIVE: { label: 'Inactive', colorClass: 'text-slate-400', barHex: '#475569', rank: 3 },
  ARCHIVED: { label: 'Archived', colorClass: 'text-slate-500', barHex: '#334155', rank: 4 },
};

function fmtMs(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  if (val >= 1000) return `${(val / 1000).toFixed(2)}s`;
  return `${val.toFixed(1)}ms`;
}

function fmtGapMinutes(min: number | null): string {
  if (min === null || !Number.isFinite(min)) return '—';
  if (min < 60) return `${min.toFixed(0)}m`;
  const hrs = min / 60;
  if (hrs < 24) return `${hrs.toFixed(1)}h`;
  return `${(hrs / 24).toFixed(1)}d`;
}

function fmtShortTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function fmtShortDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })}`;
}

function StatusIcon({ status }: { status: OpportunityStatus }) {
  switch (status) {
    case 'STARVED':
      return <AlertOctagon className="w-3.5 h-3.5 text-rose-400 shrink-0" />;
    case 'UNDERPERFORMING':
      return <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
    case 'HEALTHY':
      return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case 'INACTIVE':
      return <PauseCircle className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
    case 'ARCHIVED':
      return <Archive className="w-3.5 h-3.5 text-slate-500 shrink-0" />;
  }
}

export const ExecutionAnalyticsView: React.FC<ExecutionAnalyticsViewProps> = ({
  onNavigateStrategies,
  onNavigateSettings,
}) => {
  const [windowRange, setWindowRange] = useState<AnalyticsWindow>('7d');
  const [report, setReport] = useState<ExecutionAnalyticsReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [filterMode, setFilterMode] = useState<FilterMode>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortKey, setSortKey] = useState<SortKey>('opportunityStatus');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [expandedStrategy, setExpandedStrategy] = useState<string | null>(null);
  const [rightChartTab, setRightChartTab] = useState<'latency' | 'timeline'>('latency');

  const fetchReport = useCallback(
    async (win: AnalyticsWindow, silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/analytics/execution?window=${encodeURIComponent(win)}`, {
          cache: 'no-store',
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(text || `Request failed with status ${res.status}`);
        }
        const data: ExecutionAnalyticsReport = await res.json();
        setReport(data);
      } catch (err: any) {
        setError(err?.message || 'Unable to load execution analytics telemetry.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    []
  );

  useEffect(() => {
    fetchReport(windowRange, false);
    const id = setInterval(() => {
      fetchReport(windowRange, true);
    }, 30000);
    return () => clearInterval(id);
  }, [windowRange, fetchReport]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'opportunityStatus' ? 'asc' : 'desc');
    }
  };

  const filteredStrategies = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    const list = report.strategies.filter((s) => {
      if (filterMode === 'FLAGGED' && s.opportunityStatus !== 'STARVED' && s.opportunityStatus !== 'UNDERPERFORMING') {
        return false;
      }
      if (filterMode === 'ACTIVE' && !s.isActive) {
        return false;
      }
      if (q && !s.label.toLowerCase().includes(q) && !s.strategy.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });

    const mult = sortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (sortKey === 'opportunityStatus') {
        const rA = STATUS_META[a.opportunityStatus].rank;
        const rB = STATUS_META[b.opportunityStatus].rank;
        if (rA !== rB) return (rA - rB) * mult;
        return (b.scansCount - a.scansCount);
      }
      const valA = (a[sortKey] ?? -1) as number;
      const valB = (b[sortKey] ?? -1) as number;
      return (valA - valB) * mult;
    });
  }, [report, filterMode, searchQuery, sortKey, sortDir]);

  const yieldChartData = useMemo(() => {
    if (!report) return [];
    return report.strategies
      .filter((s) => !s.isArchived && (s.isActive || (s.scansCount >= 15 && s.executionsPer1000Scans !== null)))
      .map((s) => ({
        strategy: s.strategy,
        name: s.label.length > 16 ? `${s.label.slice(0, 15)}…` : s.label,
        fullName: s.label,
        scans: s.scansCount,
        yieldPer1k: s.executionsPer1000Scans ?? 0,
        executions: s.executedCount,
        status: s.opportunityStatus,
        fill: STATUS_META[s.opportunityStatus].barHex,
      }));
  }, [report]);

  const latencyChartData = useMemo(() => {
    if (!report) return [];
    return report.strategies
      .filter((s) => !s.isArchived && (s.avgEvalLatencyMs !== null || s.avgDispatchLatencyMs !== null))
      .map((s) => ({
        name: s.label.length > 15 ? `${s.label.slice(0, 14)}…` : s.label,
        fullName: s.label,
        avgEval: s.avgEvalLatencyMs ?? 0,
        p95Eval: s.p95EvalLatencyMs ?? 0,
        p99Eval: s.p99EvalLatencyMs ?? 0,
        maxEval: s.maxEvalLatencyMs ?? 0,
        avgDispatch: s.avgDispatchLatencyMs ?? 0,
        samples: s.latencySampleCount,
      }));
  }, [report]);

  // Loading Skeleton
  if (loading && !report) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-[#232B3B] pb-4">
          <div className="space-y-2">
            <div className="h-6 w-52 bg-[#161E2E] rounded" />
            <div className="h-3.5 w-80 bg-[#161E2E] rounded" />
          </div>
          <div className="h-8 w-64 bg-[#161E2E] rounded" />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="bg-[#121721] border border-[#232B3B] rounded-lg p-5 space-y-3">
              <div className="h-3 w-28 bg-[#1C2536] rounded" />
              <div className="h-7 w-24 bg-[#1C2536] rounded" />
              <div className="h-3 w-40 bg-[#1C2536] rounded" />
            </div>
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-7 bg-[#121721] border border-[#232B3B] rounded-lg h-80" />
          <div className="lg:col-span-5 bg-[#121721] border border-[#232B3B] rounded-lg h-80" />
        </div>
        <div className="bg-[#121721] border border-[#232B3B] rounded-lg h-72" />
      </div>
    );
  }

  // Error State
  if (error && !report) {
    return (
      <div className="bg-[#121721] border border-rose-500/30 rounded-lg p-8 flex flex-col items-center justify-center text-center space-y-4">
        <AlertOctagon className="w-8 h-8 text-rose-400" />
        <div>
          <h2 className="text-base font-semibold text-slate-100">Execution Analytics Unavailable</h2>
          <p className="text-sm text-slate-400 mt-1 max-w-md">{error}</p>
        </div>
        <button
          onClick={() => fetchReport(windowRange, false)}
          className="px-4 py-2 text-xs font-semibold text-slate-100 bg-sky-600 hover:bg-sky-500 rounded-md transition-colors inline-flex items-center gap-2"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Retry Telemetry Load
        </button>
      </div>
    );
  }

  if (!report) return null;

  const { summary, flaggedStrategies, timeline, recentEvents, currencySymbol } = report;
  const totalFlagged = summary.starvedCount + summary.underperformingCount;

  return (
    <div className="space-y-6 pb-8">
      {/* Page Header & Global Controls */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-[#232B3B] pb-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-100 tracking-tight">Execution Analytics</h1>
          <p className="text-xs text-slate-400 mt-1 font-mono tabular-nums">
            Regime: <span className="text-slate-200">{report.activeRegime.replace(/_/g, ' ')}</span>
            {' · '}Cadence: <span className="text-slate-200">{report.scanIntervalSec}s</span>
            {' · '}Universe: <span className="text-slate-200">{report.coinUniverseSize} pairs</span>
            {' · '}Active Strategies: <span className="text-slate-200">{report.activeStrategies.length}</span>
            {' · '}Updated <span className="text-slate-300">{fmtShortTime(report.generatedAt)}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex bg-[#121721] border border-[#232B3B] rounded-md p-0.5">
            {WINDOWS.map((w) => (
              <button
                key={w.value}
                onClick={() => setWindowRange(w.value)}
                className={`px-2.5 py-1 text-xs font-mono font-medium rounded transition-colors ${
                  windowRange === w.value
                    ? 'bg-sky-500/20 text-sky-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {w.label}
              </button>
            ))}
          </div>

          <button
            onClick={() => fetchReport(windowRange, true)}
            disabled={refreshing}
            className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#121721] hover:bg-[#192232] border border-[#232B3B] rounded-md inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-sky-400' : 'text-slate-400'}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Inline non-blocking error banner if background refresh fails */}
      {error && (
        <div className="bg-[#121721] border border-rose-500/30 rounded-lg px-4 py-2.5 flex items-center justify-between text-xs text-rose-300">
          <span>Refresh warning: {error}</span>
          <button
            onClick={() => fetchReport(windowRange, true)}
            className="text-sky-400 hover:text-sky-300 font-medium"
          >
            Retry
          </button>
        </div>
      )}

      {/* 4-Column Flat KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* KPI 1: Scan Cadence & Cycle Duration */}
        <div className="bg-[#121721] border border-[#232B3B] rounded-lg p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs text-slate-400 font-medium">
            <span>Scan Frequency</span>
            <Activity className="w-4 h-4 text-slate-500" />
          </div>
          <div className="mt-3">
            <div className="text-2xl font-semibold text-slate-100 font-mono tabular-nums">
              {summary.scansPerHour.toLocaleString()}{' '}
              <span className="text-xs font-normal text-slate-400">cycles/hr</span>
            </div>
            <div className="text-xs text-slate-400 mt-1.5 font-mono tabular-nums">
              Avg {fmtMs(summary.avgCycleDurationMs)} · P95 {fmtMs(summary.p95CycleDurationMs)}
              {summary.peakCycleUtilizationPct !== null && (
                <span className={summary.peakCycleUtilizationPct >= 85 ? 'text-amber-400' : 'text-slate-500'}>
                  {' '}({summary.peakCycleUtilizationPct.toFixed(0)}% peak budget)
                </span>
              )}
            </div>
          </div>
        </div>

        {/* KPI 2: Evaluation & Order Latency */}
        <div className="bg-[#121721] border border-[#232B3B] rounded-lg p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs text-slate-400 font-medium">
            <span>Execution Latency</span>
            <Clock className="w-4 h-4 text-slate-500" />
          </div>
          <div className="mt-3">
            <div className="text-2xl font-semibold text-slate-100 font-mono tabular-nums">
              {fmtMs(summary.avgEvalLatencyMs)}{' '}
              <span className="text-xs font-normal text-slate-400">avg eval</span>
            </div>
            <div className="text-xs text-slate-400 mt-1.5 font-mono tabular-nums">
              P95 {fmtMs(summary.p95EvalLatencyMs)} · P99 {fmtMs(summary.p99EvalLatencyMs)} · Fill {fmtMs(summary.avgDispatchLatencyMs)}
            </div>
          </div>
        </div>

        {/* KPI 3: Portfolio Execution Opportunity Yield */}
        <div className="bg-[#121721] border border-[#232B3B] rounded-lg p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs text-slate-400 font-medium">
            <span>Opportunity Conversion</span>
            <Gauge className="w-4 h-4 text-slate-500" />
          </div>
          <div className="mt-3">
            <div className="text-2xl font-semibold text-slate-100 font-mono tabular-nums">
              {summary.portfolioExecPer1000Scans.toFixed(2)}{' '}
              <span className="text-xs font-normal text-slate-400">exec / 1k scans</span>
            </div>
            <div className="text-xs text-slate-400 mt-1.5 font-mono tabular-nums">
              {summary.totalExecuted.toLocaleString()} fills across {summary.totalStrategyScans.toLocaleString()} scans
            </div>
          </div>
        </div>

        {/* KPI 4: Flagged Underperformance */}
        <div className="bg-[#121721] border border-[#232B3B] rounded-lg p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs text-slate-400 font-medium">
            <span>Opportunity Health</span>
            {totalFlagged > 0 ? (
              <AlertTriangle className="w-4 h-4 text-amber-400" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            )}
          </div>
          <div className="mt-3">
            <div
              className={`text-2xl font-semibold font-mono tabular-nums ${
                summary.starvedCount > 0
                  ? 'text-rose-400'
                  : summary.underperformingCount > 0
                  ? 'text-amber-400'
                  : 'text-emerald-400'
              }`}
            >
              {totalFlagged > 0 ? `${totalFlagged} Flagged` : 'Nominal'}
            </div>
            <div className="text-xs text-slate-400 mt-1.5 font-mono tabular-nums">
              {summary.starvedCount} starved · {summary.underperformingCount} low-yield · {summary.healthyActiveCount} healthy active
            </div>
          </div>
        </div>
      </div>

      {/* Conditional Underperformance / Starvation Callout */}
      {flaggedStrategies.length > 0 && (
        <div className="bg-[#121721] border border-amber-500/30 rounded-lg p-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3.5 border-b border-[#232B3B]">
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Underperforming Execution Opportunities Detected
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Comparing strategy execution yield against portfolio median benchmark (
                  <span className="font-mono tabular-nums text-slate-200">
                    {summary.medianActiveExecPer1000Scans.toFixed(2)} exec / 1k scans
                  </span>
                  )
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {onNavigateStrategies && (
                <button
                  onClick={onNavigateStrategies}
                  className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#182030] hover:bg-[#1F293D] border border-[#232B3B] rounded-md inline-flex items-center gap-1.5 transition-colors"
                >
                  <Layers className="w-3.5 h-3.5 text-sky-400" />
                  Inspect Strategies
                </button>
              )}
              {onNavigateSettings && (
                <button
                  onClick={onNavigateSettings}
                  className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#182030] hover:bg-[#1F293D] border border-[#232B3B] rounded-md inline-flex items-center gap-1.5 transition-colors"
                >
                  <Sliders className="w-3.5 h-3.5 text-amber-400" />
                  Tune Gates
                </button>
              )}
            </div>
          </div>

          <div className="divide-y divide-[#1E2636] mt-1">
            {flaggedStrategies.map((item) => (
              <div
                key={item.strategy}
                className="py-3 flex flex-col md:flex-row md:items-center justify-between gap-2 text-xs"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <StatusIcon status={item.status} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-semibold text-slate-100">{item.label}</span>
                      <span className={`font-medium ${STATUS_META[item.status].colorClass}`}>
                        {STATUS_META[item.status].label}
                      </span>
                      <span className="text-slate-500 font-mono tabular-nums">
                        {item.scansCount.toLocaleString()} scans → {item.executedCount} fills
                      </span>
                    </div>
                    <p className="text-slate-400 mt-0.5">{item.reason}</p>
                  </div>
                </div>

                <div className="flex items-center gap-4 shrink-0 font-mono tabular-nums pl-6 md:pl-0">
                  <div className="text-right">
                    <div className="text-[11px] text-slate-500">Yield</div>
                    <div className={item.status === 'STARVED' ? 'text-rose-400 font-semibold' : 'text-amber-400 font-semibold'}>
                      {item.executionsPer1000Scans.toFixed(2)} / 1k
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-[11px] text-slate-500">Median</div>
                    <div className="text-slate-300">{item.benchmarkPer1000Scans.toFixed(2)} / 1k</div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 2-Column Analytical Visualizations */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        {/* Left Focal Anchor: Scan Frequency vs Execution Yield */}
        <div className="lg:col-span-7 bg-[#121721] border border-[#232B3B] rounded-lg p-5 flex flex-col">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Scan Exposure vs. Execution Yield
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Executions per 1,000 scans vs. portfolio median benchmark ({summary.medianActiveExecPer1000Scans.toFixed(2)})
              </p>
            </div>
            <div className="flex items-center gap-3 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-xs bg-emerald-500" /> Healthy
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-xs bg-amber-500" /> Underperforming
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-xs bg-rose-500" /> Starved
              </span>
            </div>
          </div>

          <div className="flex-1 min-h-[260px]">
            {yieldChartData.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-500">
                Awaiting scan telemetry for active strategies in this window.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height={260}>
                <ComposedChart data={yieldChartData} margin={{ top: 8, right: 12, left: -8, bottom: 20 }}>
                  <CartesianGrid stroke="#1E2636" strokeDasharray="3 3" vertical={false} />
                  <XAxis
                    dataKey="name"
                    tick={{ fill: '#94A3B8', fontSize: 11 }}
                    axisLine={{ stroke: '#232B3B' }}
                    tickLine={false}
                    interval={0}
                    angle={-15}
                    textAnchor="end"
                  />
                  <YAxis
                    yAxisId="yield"
                    tick={{ fill: '#94A3B8', fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={46}
                  />
                  <YAxis
                    yAxisId="scans"
                    orientation="right"
                    tick={{ fill: '#64748B', fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={48}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(148, 163, 184, 0.06)' }}
                    contentStyle={{
                      backgroundColor: '#0F141D',
                      border: '1px solid #232B3B',
                      borderRadius: '6px',
                      fontSize: '12px',
                      color: '#E2E8F0',
                    }}
                    formatter={(value: any, name: any, props: any) => {
                      if (name === 'yieldPer1k') {
                        return [`${Number(value).toFixed(2)} exec / 1k scans (${props.payload.executions} fills)`, 'Execution Yield'];
                      }
                      return [Number(value).toLocaleString(), 'Scans'];
                    }}
                    labelFormatter={(_, payload) => payload?.[0]?.payload?.fullName || ''}
                  />
                  <ReferenceLine
                    yAxisId="yield"
                    y={summary.medianActiveExecPer1000Scans}
                    stroke="#38BDF8"
                    strokeDasharray="4 4"
                    label={{
                      value: `Median ${summary.medianActiveExecPer1000Scans.toFixed(1)}`,
                      position: 'insideTopRight',
                      fill: '#38BDF8',
                      fontSize: 10,
                    }}
                  />
                  <Bar yAxisId="scans" dataKey="scans" fill="#1E293B" radius={[3, 3, 0, 0]} maxBarSize={28} />
                  <Bar yAxisId="yield" dataKey="yieldPer1k" radius={[3, 3, 0, 0]} maxBarSize={24}>
                    {yieldChartData.map((entry) => (
                      <Cell key={entry.strategy} fill={entry.fill} />
                    ))}
                  </Bar>
                </ComposedChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Right Companion Chart: Latency Profile / Scan-Execution Timeline */}
        <div className="lg:col-span-5 bg-[#121721] border border-[#232B3B] rounded-lg p-5 flex flex-col">
          <div className="flex items-center justify-between gap-2 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                {rightChartTab === 'latency' ? 'Strategy Latency Profile (ms)' : 'Scan & Execution Activity'}
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {rightChartTab === 'latency'
                  ? 'Live avg & P95 evaluation latency per strategy'
                  : 'Time-bucketed scans vs. executed trades'}
              </p>
            </div>
            <div className="inline-flex bg-[#0B0E14] border border-[#232B3B] rounded-md p-0.5 shrink-0">
              <button
                onClick={() => setRightChartTab('latency')}
                className={`px-2 py-1 text-[11px] font-medium rounded transition-colors ${
                  rightChartTab === 'latency' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Latency
              </button>
              <button
                onClick={() => setRightChartTab('timeline')}
                className={`px-2 py-1 text-[11px] font-medium rounded transition-colors ${
                  rightChartTab === 'timeline' ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Timeline
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-[260px]">
            {rightChartTab === 'latency' ? (
              latencyChartData.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center px-4">
                  <Clock className="w-6 h-6 text-slate-600 mb-2" />
                  <p className="text-xs text-slate-400">
                    Collecting live runtime latency samples as scan cycles execute.
                  </p>
                  <p className="text-[11px] text-slate-500 mt-1">
                    Avg &amp; P95 timings populate automatically within one scan interval ({report.scanIntervalSec}s).
                  </p>
                </div>
              ) : (
                <ResponsiveContainer width="100%" height={260}>
                  <BarChart data={latencyChartData} margin={{ top: 8, right: 8, left: -10, bottom: 20 }}>
                    <CartesianGrid stroke="#1E2636" strokeDasharray="3 3" vertical={false} />
                    <XAxis
                      dataKey="name"
                      tick={{ fill: '#94A3B8', fontSize: 11 }}
                      axisLine={{ stroke: '#232B3B' }}
                      tickLine={false}
                      interval={0}
                      angle={-15}
                      textAnchor="end"
                    />
                    <YAxis
                      tick={{ fill: '#94A3B8', fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                      width={44}
                    />
                    <Tooltip
                      cursor={{ fill: 'rgba(148, 163, 184, 0.06)' }}
                      contentStyle={{
                        backgroundColor: '#0F141D',
                        border: '1px solid #232B3B',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: '#E2E8F0',
                      }}
                      formatter={(val: any, name: any) => [
                        `${Number(val).toFixed(1)}ms`,
                        name === 'avgEval' ? 'Avg Eval' : name === 'p95Eval' ? 'P95 Eval' : name === 'p99Eval' ? 'P99 Eval' : 'Avg Dispatch',
                      ]}
                      labelFormatter={(_, payload) => payload?.[0]?.payload?.fullName || ''}
                    />
                    <Bar dataKey="avgEval" fill="#38BDF8" radius={[3, 3, 0, 0]} maxBarSize={16} />
                    <Bar dataKey="p95Eval" fill="#818CF8" radius={[3, 3, 0, 0]} maxBarSize={16} />
                    <Bar dataKey="p99Eval" fill="#F59E0B" radius={[3, 3, 0, 0]} maxBarSize={16} />
                  </BarChart>
                </ResponsiveContainer>
              )
            ) : timeline.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-500">
                No scan or execution timeline buckets recorded in this window.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height={260}>
                <ComposedChart data={timeline} margin={{ top: 8, right: 8, left: -10, bottom: 12 }}>
                  <CartesianGrid stroke="#1E2636" strokeDasharray="3 3" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fill: '#94A3B8', fontSize: 11 }}
                    axisLine={{ stroke: '#232B3B' }}
                    tickLine={false}
                  />
                  <YAxis
                    yAxisId="scans"
                    tick={{ fill: '#64748B', fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={42}
                  />
                  <YAxis
                    yAxisId="execs"
                    orientation="right"
                    tick={{ fill: '#10B981', fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={36}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0F141D',
                      border: '1px solid #232B3B',
                      borderRadius: '6px',
                      fontSize: '12px',
                      color: '#E2E8F0',
                    }}
                  />
                  <Bar yAxisId="scans" dataKey="scans" name="Scans" fill="#1E293B" radius={[3, 3, 0, 0]} maxBarSize={20} />
                  <Line
                    yAxisId="execs"
                    type="monotone"
                    dataKey="executions"
                    name="Executions"
                    stroke="#10B981"
                    strokeWidth={2}
                    dot={{ r: 2.5, fill: '#10B981' }}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      {/* Strategy Execution & Opportunity Breakdown Table */}
      <div className="bg-[#121721] border border-[#232B3B] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#232B3B] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Strategy Execution &amp; Opportunity Matrix
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Select a strategy row to inspect signal funnel conversion, percentile latencies, and top rejection blockers.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex bg-[#0B0E14] border border-[#232B3B] rounded-md p-0.5">
              {(
                [
                  { id: 'ALL', label: `All (${report.strategies.length})` },
                  { id: 'FLAGGED', label: `Flagged (${totalFlagged})` },
                  { id: 'ACTIVE', label: `Active (${report.activeStrategies.length})` },
                ] as { id: FilterMode; label: string }[]
              ).map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setFilterMode(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                    filterMode === tab.id ? 'bg-sky-500/20 text-sky-300' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter strategy..."
                className="pl-8 pr-3 py-1.5 text-xs bg-[#0B0E14] border border-[#232B3B] rounded-md text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-sky-500/60 w-44"
              />
            </div>
          </div>
        </div>

        {filteredStrategies.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-400">
            No strategies match the current filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#232B3B] bg-[#0F141D] text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  <th className="py-2.5 pl-4 pr-3">Strategy</th>
                  <th className="py-2.5 px-3">
                    <button onClick={() => handleSort('opportunityStatus')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Status <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">
                    <button onClick={() => handleSort('scansCount')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Scans <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">
                    <button onClick={() => handleSort('signalsTriggered')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Signals <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">
                    <button onClick={() => handleSort('gateBlockedCount')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Gate Blk <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">
                    <button onClick={() => handleSort('executedCount')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Executed <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">
                    <button onClick={() => handleSort('executionsPer1000Scans')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Yield / 1k <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">
                    <button onClick={() => handleSort('tradesPerDay')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Trades/Day <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">
                    <button onClick={() => handleSort('avgEvalLatencyMs')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Avg / P95 Eval <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right">E2E Fill</th>
                  <th className="py-2.5 pl-3 pr-4 text-right">
                    <button onClick={() => handleSort('netProfit')} className="inline-flex items-center gap-1 hover:text-slate-200">
                      Window P&amp;L <ArrowUpDown className="w-3 h-3" />
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1C2433] text-xs">
                {filteredStrategies.map((s) => {
                  const isExpanded = expandedStrategy === s.strategy;
                  const meta = STATUS_META[s.opportunityStatus];
                  const isFlagged = s.opportunityStatus === 'STARVED' || s.opportunityStatus === 'UNDERPERFORMING';

                  return (
                    <React.Fragment key={s.strategy}>
                      <tr
                        onClick={() => setExpandedStrategy(isExpanded ? null : s.strategy)}
                        className={`h-11 cursor-pointer transition-colors ${
                          isExpanded ? 'bg-[#172030]' : 'hover:bg-[#151D2B]'
                        }`}
                      >
                        <td className="py-2.5 pl-4 pr-3 font-medium text-slate-100 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            {isExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                            )}
                            <div>
                              <div className="flex items-center gap-2">
                                <span>{s.label}</span>
                                {s.isActive && (
                                  <span className="text-[10px] font-mono text-sky-400">ACTIVE</span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <StatusIcon status={s.opportunityStatus} />
                            <span className={`font-medium ${meta.colorClass}`}>{meta.label}</span>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                          {s.scansCount.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                          {s.signalsTriggered.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-400">
                          {s.gateBlockedCount.toLocaleString()}
                          {s.gateBlockRatePct > 0 && (
                            <span className="text-[10px] text-slate-500 ml-1">({s.gateBlockRatePct.toFixed(0)}%)</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-100">
                          {s.executedCount.toLocaleString()}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-mono tabular-nums font-semibold ${
                            s.executionsPer1000Scans === null
                              ? 'text-slate-500'
                              : isFlagged
                              ? s.opportunityStatus === 'STARVED'
                                ? 'text-rose-400'
                                : 'text-amber-400'
                              : 'text-emerald-400'
                          }`}
                          title={s.executionsPer1000Scans === null ? 'Historical fills recorded prior to scan telemetry' : undefined}
                        >
                          {s.executionsPer1000Scans !== null ? s.executionsPer1000Scans.toFixed(2) : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                          {s.tradesPerDay.toFixed(2)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {fmtMs(s.avgEvalLatencyMs)}{' '}
                          <span className="text-slate-500">/ {fmtMs(s.p95EvalLatencyMs)}</span>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {fmtMs(s.avgEndToEndLatencyMs)}
                        </td>
                        <td
                          className={`py-2.5 pl-3 pr-4 text-right font-mono tabular-nums font-medium whitespace-nowrap ${
                            s.netProfit > 0
                              ? 'text-emerald-400'
                              : s.netProfit < 0
                              ? 'text-rose-400'
                              : 'text-slate-400'
                          }`}
                        >
                          {s.netProfit > 0 ? '+' : ''}
                          {currencySymbol}
                          {s.netProfit.toFixed(2)}
                        </td>
                      </tr>

                      {/* Expanded Diagnostic Drawer Row */}
                      {isExpanded && (
                        <tr className="bg-[#0E131C]">
                          <td colSpan={11} className="px-6 py-4 border-t border-[#1E2636]">
                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                              {/* Col 1: Diagnostic & Signal Funnel */}
                              <div className="space-y-3">
                                <div>
                                  <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                                    Opportunity Diagnosis
                                  </div>
                                  <p className="text-xs text-slate-300 mt-1 leading-relaxed">{s.statusReason}</p>
                                </div>
                                <div className="grid grid-cols-2 gap-x-4 gap-y-2 pt-2 border-t border-[#1E2636] text-xs font-mono tabular-nums">
                                  <div>
                                    <span className="text-slate-500 block text-[11px] font-sans">Exec Rate</span>
                                    <span className="text-slate-200">
                                      {s.executionRatePct !== null ? `${s.executionRatePct.toFixed(2)}%` : '—'}
                                    </span>
                                  </div>
                                  <div>
                                    <span className="text-slate-500 block text-[11px] font-sans">Signal Capture</span>
                                    <span className="text-slate-200">{s.signalCapturePct.toFixed(1)}%</span>
                                  </div>
                                  <div>
                                    <span className="text-slate-500 block text-[11px] font-sans">Avg Trade Gap</span>
                                    <span className="text-slate-200">{fmtGapMinutes(s.avgTimeBetweenTradesMin)}</span>
                                  </div>
                                  <div>
                                    <span className="text-slate-500 block text-[11px] font-sans">Win Rate / PF</span>
                                    <span className="text-slate-200">
                                      {s.winRatePct.toFixed(1)}% · {s.profitFactor !== null ? s.profitFactor.toFixed(2) : '—'}
                                    </span>
                                  </div>
                                </div>
                              </div>

                              {/* Col 2: Latency Percentiles */}
                              <div className="space-y-2.5 lg:border-l lg:border-[#1E2636] lg:pl-6">
                                <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                                  Latency Distribution ({s.latencySampleCount.toLocaleString()} samples)
                                </div>
                                <div className="space-y-1.5 text-xs font-mono tabular-nums">
                                  <div className="flex justify-between">
                                    <span className="text-slate-400 font-sans">Eval Avg / P50 / P95</span>
                                    <span className="text-slate-200">
                                      {fmtMs(s.avgEvalLatencyMs)} / {fmtMs(s.p50EvalLatencyMs)} / {fmtMs(s.p95EvalLatencyMs)}
                                    </span>
                                  </div>
                                  <div className="flex justify-between">
                                    <span className="text-slate-400 font-sans">Eval Tail P99 / Max</span>
                                    <span className="text-slate-200">
                                      {fmtMs(s.p99EvalLatencyMs)} / {fmtMs(s.maxEvalLatencyMs)}
                                    </span>
                                  </div>
                                  <div className="flex justify-between">
                                    <span className="text-slate-400 font-sans">Order Dispatch Avg / P95</span>
                                    <span className="text-slate-200">
                                      {fmtMs(s.avgDispatchLatencyMs)} / {fmtMs(s.p95DispatchLatencyMs)}
                                    </span>
                                  </div>
                                  <div className="flex justify-between">
                                    <span className="text-slate-400 font-sans">End-to-End Avg / P95</span>
                                    <span className="text-slate-200">
                                      {fmtMs(s.avgEndToEndLatencyMs)} / {fmtMs(s.p95EndToEndLatencyMs)}
                                    </span>
                                  </div>
                                  <div className="flex justify-between pt-2 border-t border-[#1E2636]">
                                    <span className="text-slate-500 font-sans">Last Scanned</span>
                                    <span className="text-slate-300">{fmtShortDateTime(s.lastScannedAt)}</span>
                                  </div>
                                  <div className="flex justify-between">
                                    <span className="text-slate-500 font-sans">Last Executed</span>
                                    <span className="text-slate-300">{fmtShortDateTime(s.lastExecutedAt)}</span>
                                  </div>
                                </div>
                              </div>

                              {/* Col 3: Top Rejection / Gate Blockers */}
                              <div className="space-y-2.5 lg:border-l lg:border-[#1E2636] lg:pl-6">
                                <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                                  Top Execution Blockers
                                </div>
                                {s.topBlockers.length === 0 ? (
                                  <p className="text-xs text-slate-500">No rejection blockers recorded in this window.</p>
                                ) : (
                                  <div className="space-y-2">
                                    {s.topBlockers.map((b) => (
                                      <div key={b.reason} className="space-y-1">
                                        <div className="flex items-center justify-between text-xs gap-2">
                                          <span className="text-slate-300 truncate">{b.reason}</span>
                                          <span className="font-mono tabular-nums text-slate-400 shrink-0">
                                            {b.count} ({b.pct.toFixed(0)}%)
                                          </span>
                                        </div>
                                        <div className="h-1 bg-[#1B2333] rounded-xs overflow-hidden">
                                          <div
                                            className="h-full bg-amber-400/75"
                                            style={{ width: `${Math.min(100, Math.max(4, b.pct))}%` }}
                                          />
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Recent Live Execution & Gate Latency Ledger */}
      <div className="bg-[#121721] border border-[#232B3B] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#232B3B] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Recent Execution &amp; Gate Events</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Live order dispatch timings and downstream gate blocks captured during runtime scan cycles.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {recentEvents.length} recent events
          </span>
        </div>

        {recentEvents.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            No live execution fills or downstream gate blocks recorded in this window yet. Events stream in automatically as signals trigger.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#232B3B] bg-[#0F141D] text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  <th className="py-2.5 pl-4 pr-3">Time</th>
                  <th className="py-2.5 px-3">Event</th>
                  <th className="py-2.5 px-3">Strategy</th>
                  <th className="py-2.5 px-3">Symbol / Side</th>
                  <th className="py-2.5 px-3 text-right">Eval</th>
                  <th className="py-2.5 px-3 text-right">Dispatch</th>
                  <th className="py-2.5 px-3 text-right">End-to-End</th>
                  <th className="py-2.5 pl-3 pr-4">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1C2433] text-xs">
                {recentEvents.map((ev, idx) => (
                  <tr key={`${ev.timestamp}-${ev.symbol}-${idx}`} className="h-10 hover:bg-[#151D2B]">
                    <td className="py-2 pl-4 pr-3 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                      {fmtShortDateTime(ev.timestamp)}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap font-medium">
                      <span className={ev.type === 'EXECUTION' ? 'text-emerald-400' : 'text-amber-400'}>
                        {ev.type === 'EXECUTION' ? 'Execution' : 'Gate Block'}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-slate-200 whitespace-nowrap">
                      {ev.strategy.replace(/_/g, ' ')}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums whitespace-nowrap">
                      <span className="text-slate-100">{ev.symbol}</span>{' '}
                      <span className={ev.direction === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}>
                        {ev.direction}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-300">
                      {fmtMs(ev.evalLatencyMs)}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-300">
                      {fmtMs(ev.dispatchLatencyMs)}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-200">
                      {fmtMs(ev.endToEndLatencyMs)}
                    </td>
                    <td className="py-2 pl-3 pr-4 text-slate-400 max-w-xs truncate" title={ev.outcome}>
                      {ev.outcome}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default ExecutionAnalyticsView;
