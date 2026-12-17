import fs from 'fs';
import path from 'path';
import { appendLocalJsonl, getRecentTradeLogsFromDisk } from './firestoreSafe.js';
import { consolidateAndDeduplicateTradeLogs, extractParentTradeId } from '../../src/shared/tradeLogUtils.js';

export type AnalyticsWindow = '24h' | '7d' | '14d' | '30d' | 'all';

export type OpportunityStatus = 'HEALTHY' | 'UNDERPERFORMING' | 'STARVED' | 'INACTIVE' | 'ARCHIVED';

export interface StrategyEvalSample {
  type: 'EVAL';
  timestamp: number;
  strategy: string;
  symbol: string;
  evalLatencyMs: number;
  triggered: boolean;
  rejectionReason?: string;
  flushedToCycle?: boolean;
}

export interface OrderExecutionSample {
  type: 'EXECUTION';
  timestamp: number;
  strategy: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  evalLatencyMs: number;
  dispatchLatencyMs: number;
  endToEndLatencyMs: number;
  success: boolean;
  error?: string;
}

export interface GateBlockSample {
  type: 'GATE_BLOCK';
  timestamp: number;
  strategy: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  gateReason: string;
  score: number;
}

export interface CycleStrategySummary {
  scans: number;
  triggered: number;
  sumEvalMs: number;
  p50EvalMs: number | null;
  p95EvalMs: number | null;
  p99EvalMs: number | null;
  maxEvalMs: number | null;
  blockers?: Record<string, number>;
}

export interface ScanCycleSample {
  type: 'CYCLE';
  timestamp: number;
  durationMs: number;
  symbolsScanned: number;
  activeStrategies: string[];
  entriesOpened: number;
  byStrategy?: Record<string, CycleStrategySummary>;
}

type TelemetryEvent = StrategyEvalSample | OrderExecutionSample | GateBlockSample | ScanCycleSample;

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

const STRATEGY_LABELS: Record<string, string> = {
  TREND_PULLBACK: 'Trend Pullback',
  ORDER_BLOCK: 'Order Block',
  MULTICOIN_SCALPER_PRO: 'Multicoin Scalper Pro',
  COIL_BREAKOUT: 'Coil Breakout (VCB)',
  VCB: 'Volatility Compression',
  RANGE_REGIME_V1: 'Range Regime V1',
  LIQUIDITY_SWEEP_REVERSAL: 'Liquidity Sweep Reversal',
  DELTA_CLIMAX: 'Delta Climax',
  BINANCE_COMPOSITE: 'Binance Composite',
};

const KNOWN_PORTFOLIO_STRATEGIES = [
  'TREND_PULLBACK',
  'ORDER_BLOCK',
  'MULTICOIN_SCALPER_PRO',
  'COIL_BREAKOUT',
  'RANGE_REGIME_V1',
  'LIQUIDITY_SWEEP_REVERSAL',
  'VCB',
  'DELTA_CLIMAX',
];

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function mean(values: number[]): number | null {
  if (!values.length) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return Number((sum / values.length).toFixed(1));
}

function maxVal(values: number[]): number | null {
  if (!values.length) return null;
  let m = values[0];
  for (let i = 1; i < values.length; i++) {
    if (values[i] > m) m = values[i];
  }
  return Number(m.toFixed(1));
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function normalizeStrategyId(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim().toUpperCase();
  if (!s || s === 'UNKNOWN' || s === 'NONE' || s === 'PRE_SCAN' || s === 'ACTIVE_PORTFOLIO' || s.startsWith('PRE_SCAN_')) {
    return null;
  }
  if (s === 'SMC_LIQUIDITY' || s === 'SMC_LIQUIDITY_SWEEP') return 'LIQUIDITY_SWEEP_REVERSAL';
  if (s === 'EARLY_COIL_BREAKOUT') return 'COIL_BREAKOUT';
  if (s === 'RANGE_REGIME') return 'RANGE_REGIME_V1';
  if (s === 'VOLATILITY_COMPRESSION') return 'VCB';
  return s;
}

function isDownstreamGateReason(raw?: string | null): boolean {
  const s = String(raw || '');
  if (!s) return false;
  return (
    s.includes('Gate 4') ||
    s.includes('Gate 5') ||
    s.includes('Gate Failed:') ||
    s.includes('Quality Gate') ||
    s.includes('Correlation veto') ||
    s.includes('R:R ratio') ||
    s.includes('STRATEGY_DIVERSITY_CAP') ||
    s.includes('MAX_CONCURRENT') ||
    s.includes('Risk Manager') ||
    s.includes('Trade Management') ||
    s.includes('Stop too wide') ||
    s.includes('Scalper concurrency cap') ||
    s.includes('Regime Filter:')
  );
}

function normalizeReasonLabel(raw: string): string {
  const clean = String(raw || '').trim();
  if (!clean) return 'Unspecified filter';
  if (clean.includes('Gate 4B Failed')) return 'Gate 4B: BTC Macro Bias';
  if (clean.includes('Gate 4 Failed')) return 'Gate 4: Regime Direction';
  if (clean.includes('Gate 5 Failed')) return 'Gate 5: 4H HTF Alignment';
  if (clean.includes('Quality Gate')) return 'Trade Quality Gate';
  if (clean.includes('Correlation veto')) return 'Correlation Cap';
  if (clean.includes('R:R ratio')) return 'Minimum R:R Gate';
  if (clean.includes('STRATEGY_DIVERSITY_CAP') || clean.includes('Scalper concurrency')) return 'Strategy Slot Diversity Cap';
  if (clean.includes('MAX_CONCURRENT')) return 'Max Concurrent Trades';
  if (clean.includes('Risk Manager')) return 'Risk Manager Sizing';
  if (clean.includes('Trade Management')) return 'Trade Management / Cooldown';
  if (clean.includes('Funding rate')) return 'High Funding Rate';
  if (clean.includes('ENTRY_TOO_FAR')) return 'Entry Too Far From Zone';
  if (clean.includes('UNFAVORABLE_MARKET_REGIME') || clean.includes("Market regime is '")) return 'Unfavorable Local Regime';
  if (clean.includes('WAITING_FOR_FAVORABLE_REGIME')) return 'Waiting For Volatility / Volume';
  if (clean.includes('REGIME_CHOPPY') || clean.includes('compressed rotational chop')) return 'Choppy Local Regime';
  if (clean.includes('PRICE_ACTION_NOT_CONFIRMED') || clean.includes('price-action confirmation')) return 'Awaiting Price-Action Confirmation';
  if (clean.includes('NO_DISPLACEMENT')) return 'No Institutional Displacement';
  if (clean.includes('OB_INVALIDATED') || clean.includes('Order block invalidated')) return 'Order Block Invalidated';
  if (clean.includes('COST_TOO_HIGH') || clean.includes('Fees/slippage eat')) return 'Fee Drag Exceeds Max R';
  if (clean.includes('SL_TOO_WIDE') || clean.includes('Stop loss too wide')) return 'Stop Loss Too Wide';
  if (clean.includes('Regime Score')) return 'Range Regime Score Below Min';
  return clean.replace(/\s+/g, ' ').slice(0, 56);
}

function windowToMs(window: AnalyticsWindow): number {
  switch (window) {
    case '24h': return 24 * 60 * 60 * 1000;
    case '7d': return 7 * 24 * 60 * 60 * 1000;
    case '14d': return 14 * 24 * 60 * 60 * 1000;
    case '30d': return 30 * 24 * 60 * 60 * 1000;
    case 'all': return Number.POSITIVE_INFINITY;
  }
}

interface PendingCycleBucket {
  scans: number;
  triggered: number;
  latencies: number[];
  blockers: Record<string, number>;
}

export class ExecutionAnalyticsService {
  private readonly MAX_EVAL_BUFFER = 3000;
  private readonly MAX_CYCLE_BUFFER = 5000;
  private readonly MAX_EXEC_BUFFER = 1000;
  private readonly MAX_GATE_BUFFER = 2000;
  private readonly MAX_DISK_LINES = 8000;
  private readonly TELEMETRY_FILE = 'execution_telemetry.jsonl';

  private evalSamples: StrategyEvalSample[] = [];
  private cycleSamples: ScanCycleSample[] = [];
  private execSamples: OrderExecutionSample[] = [];
  private gateSamples: GateBlockSample[] = [];
  private pendingCycleByStrategy = new Map<string, PendingCycleBucket>();
  private persistCount = 0;

  constructor() {
    this.hydrateFromDisk();
  }

  private hydrateFromDisk() {
    if (process.env.VITEST) return;
    try {
      const filePath = path.join(process.cwd(), 'data', this.TELEMETRY_FILE);
      if (!fs.existsSync(filePath)) return;
      const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
      const recent = lines.slice(-this.MAX_DISK_LINES);
      for (const line of recent) {
        try {
          const ev = JSON.parse(line) as TelemetryEvent;
          if (!ev || !ev.type || !ev.timestamp) continue;
          if (ev.type === 'EVAL') this.evalSamples.push(ev);
          else if (ev.type === 'CYCLE') this.cycleSamples.push(ev);
          else if (ev.type === 'EXECUTION') this.execSamples.push(ev);
          else if (ev.type === 'GATE_BLOCK') this.gateSamples.push(ev);
        } catch {
          // ignore malformed line
        }
      }
      if (this.evalSamples.length > this.MAX_EVAL_BUFFER) this.evalSamples = this.evalSamples.slice(-this.MAX_EVAL_BUFFER);
      if (this.cycleSamples.length > this.MAX_CYCLE_BUFFER) this.cycleSamples = this.cycleSamples.slice(-this.MAX_CYCLE_BUFFER);
      if (this.execSamples.length > this.MAX_EXEC_BUFFER) this.execSamples = this.execSamples.slice(-this.MAX_EXEC_BUFFER);
      if (this.gateSamples.length > this.MAX_GATE_BUFFER) this.gateSamples = this.gateSamples.slice(-this.MAX_GATE_BUFFER);
    } catch {
      // non-fatal startup hydration
    }
  }

  private persistEvent(ev: TelemetryEvent) {
    if (process.env.VITEST) return;
    try {
      appendLocalJsonl(this.TELEMETRY_FILE, ev);
      this.persistCount++;
      if (this.persistCount % 500 === 0) {
        this.compactTelemetryFile();
      }
    } catch {
      // non-fatal disk append
    }
  }

  private compactTelemetryFile() {
    if (process.env.VITEST) return;
    try {
      const filePath = path.join(process.cwd(), 'data', this.TELEMETRY_FILE);
      if (!fs.existsSync(filePath)) return;
      const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
      if (lines.length <= this.MAX_DISK_LINES) return;
      // Drop legacy raw EVAL spam first, retain CYCLE summaries, EXECUTION, and GATE_BLOCK events
      const compactLines = lines
        .filter((l) => !l.includes('"type":"EVAL"'))
        .slice(-this.MAX_DISK_LINES);
      fs.writeFileSync(filePath, compactLines.join('\n') + (compactLines.length ? '\n' : ''), 'utf8');
    } catch {
      // non-fatal compaction
    }
  }

  public beginScanCycle() {
    this.pendingCycleByStrategy.clear();
  }

  public recordScanCycle(durationMs: number, symbolsScanned: number, activeStrategies: string[], entriesOpened: number) {
    let byStrategy: Record<string, CycleStrategySummary> | undefined;
    if (this.pendingCycleByStrategy.size > 0) {
      byStrategy = {};
      for (const [strat, bucket] of this.pendingCycleByStrategy.entries()) {
        const sumEvalMs = Number(bucket.latencies.reduce((a, b) => a + b, 0).toFixed(2));
        byStrategy[strat] = {
          scans: bucket.scans,
          triggered: bucket.triggered,
          sumEvalMs,
          p50EvalMs: percentile(bucket.latencies, 50),
          p95EvalMs: percentile(bucket.latencies, 95),
          p99EvalMs: percentile(bucket.latencies, 99),
          maxEvalMs: maxVal(bucket.latencies),
          ...(Object.keys(bucket.blockers).length > 0 ? { blockers: bucket.blockers } : {}),
        };
      }
      this.pendingCycleByStrategy.clear();
      // Mark all in-memory eval samples accumulated up to now as flushed into this CYCLE summary
      for (let i = this.evalSamples.length - 1; i >= 0; i--) {
        if (this.evalSamples[i].flushedToCycle) break;
        this.evalSamples[i].flushedToCycle = true;
      }
    }

    const sample: ScanCycleSample = {
      type: 'CYCLE',
      timestamp: Date.now(),
      durationMs: Number(Math.max(0, durationMs).toFixed(1)),
      symbolsScanned,
      activeStrategies: [...activeStrategies],
      entriesOpened,
      ...(byStrategy ? { byStrategy } : {}),
    };
    this.cycleSamples.push(sample);
    if (this.cycleSamples.length > this.MAX_CYCLE_BUFFER) {
      this.cycleSamples.shift();
    }
    this.persistEvent(sample);
  }

  public recordStrategyEvaluation(
    strategy: string,
    symbol: string,
    evalLatencyMs: number,
    triggered: boolean,
    rejectionReason?: string
  ) {
    const norm = normalizeStrategyId(strategy);
    if (!norm) return;
    const cleanLatency = Number(Math.max(0, evalLatencyMs).toFixed(2));
    const cleanReason = rejectionReason ? normalizeReasonLabel(rejectionReason) : undefined;

    const sample: StrategyEvalSample = {
      type: 'EVAL',
      timestamp: Date.now(),
      strategy: norm,
      symbol,
      evalLatencyMs: cleanLatency,
      triggered,
      ...(cleanReason ? { rejectionReason: cleanReason } : {}),
    };
    this.evalSamples.push(sample);
    if (this.evalSamples.length > this.MAX_EVAL_BUFFER) {
      this.evalSamples.shift();
    }

    // Aggregate into current cycle summary (persisted once per cycle instead of per-symbol disk writes)
    let bucket = this.pendingCycleByStrategy.get(norm);
    if (!bucket) {
      bucket = { scans: 0, triggered: 0, latencies: [], blockers: {} };
      this.pendingCycleByStrategy.set(norm, bucket);
    }
    bucket.scans += 1;
    if (triggered) bucket.triggered += 1;
    bucket.latencies.push(cleanLatency);
    if (!triggered && cleanReason) {
      bucket.blockers[cleanReason] = (bucket.blockers[cleanReason] || 0) + 1;
    }
  }

  public recordGateBlock(
    strategy: string,
    symbol: string,
    direction: 'LONG' | 'SHORT',
    gateReason: string,
    score: number
  ) {
    const norm = normalizeStrategyId(strategy);
    if (!norm) return;
    const sample: GateBlockSample = {
      type: 'GATE_BLOCK',
      timestamp: Date.now(),
      strategy: norm,
      symbol,
      direction,
      gateReason: normalizeReasonLabel(gateReason),
      score: Number(score || 0),
    };
    this.gateSamples.push(sample);
    if (this.gateSamples.length > this.MAX_GATE_BUFFER) {
      this.gateSamples.shift();
    }
    this.persistEvent(sample);
  }

  public recordOrderExecution(
    strategy: string,
    symbol: string,
    direction: 'LONG' | 'SHORT',
    evalLatencyMs: number,
    dispatchLatencyMs: number,
    endToEndLatencyMs: number,
    success: boolean,
    error?: string
  ) {
    const norm = normalizeStrategyId(strategy) || 'TREND_PULLBACK';
    const sample: OrderExecutionSample = {
      type: 'EXECUTION',
      timestamp: Date.now(),
      strategy: norm,
      symbol,
      direction,
      evalLatencyMs: Number(Math.max(0, evalLatencyMs).toFixed(1)),
      dispatchLatencyMs: Number(Math.max(0, dispatchLatencyMs).toFixed(1)),
      endToEndLatencyMs: Number(Math.max(0, endToEndLatencyMs).toFixed(1)),
      success,
      ...(error ? { error: String(error).slice(0, 120) } : {}),
    };
    this.execSamples.push(sample);
    if (this.execSamples.length > this.MAX_EXEC_BUFFER) {
      this.execSamples.shift();
    }
    this.persistEvent(sample);
  }

  private readJsonlTail(filename: string, maxLines = 3000): any[] {
    try {
      const filePath = path.join(process.cwd(), 'data', filename);
      if (!fs.existsSync(filePath)) return [];
      const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-maxLines).map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  public buildReport(params: {
    window?: AnalyticsWindow;
    activeStrategies: string[];
    deletedStrategies?: string[];
    activeRegime?: string;
    scanIntervalSec?: number;
    coinUniverseSize?: number;
    currencySymbol?: string;
    tradeLogsOverride?: any[];
    scanLogsOverride?: any[];
    auditLogsOverride?: any[];
  }): ExecutionAnalyticsReport {
    const window: AnalyticsWindow = params.window || '7d';
    const now = Date.now();
    const windowMs = windowToMs(window);
    const cutoff = Number.isFinite(windowMs) ? now - windowMs : 0;
    const scanIntervalSec = Math.max(1, Number(params.scanIntervalSec || 5));

    const activeSet = new Set((params.activeStrategies || []).map((s) => normalizeStrategyId(s)).filter(Boolean) as string[]);
    const deletedSet = new Set((params.deletedStrategies || []).map((s) => normalizeStrategyId(s)).filter(Boolean) as string[]);

    const rawTrades = consolidateAndDeduplicateTradeLogs(
      params.tradeLogsOverride ?? getRecentTradeLogsFromDisk()
    );
    const scanLogRows = params.scanLogsOverride ?? (process.env.VITEST ? [] : this.readJsonlTail('scan_logs.jsonl', 3000));
    const auditRows = params.auditLogsOverride ?? (process.env.VITEST ? [] : this.readJsonlTail('signal_audit.jsonl', 2000));

    const windowCycles = this.cycleSamples.filter((c) => c.timestamp >= cutoff);
    const windowEvals = this.evalSamples.filter((e) => e.timestamp >= cutoff);
    const windowExecs = this.execSamples.filter((e) => e.timestamp >= cutoff);
    const windowGates = this.gateSamples.filter((g) => g.timestamp >= cutoff);

    // Consolidated parent trades from trade_logs (all partial TP/Fib scale-outs already rolled into their parent trade)
    interface TradeBucket {
      count: number;
      wins: number;
      grossWins: number;
      grossLosses: number;
      netProfit: number;
      timestamps: number[];
    }
    const tradesByStrat = new Map<string, TradeBucket>();
    const seenParentTradeIds = new Set<string>();
    let earliestTradeTs = now;

    for (const row of rawTrades) {
      const tsStr = row.time_open || row.time_close || row.timestamp;
      const ts = tsStr ? new Date(tsStr).getTime() : 0;
      if (!ts || ts < cutoff) continue;
      const strat = normalizeStrategyId(row.strategy);
      if (!strat) continue;
      if (ts < earliestTradeTs) earliestTradeTs = ts;

      let bucket = tradesByStrat.get(strat);
      if (!bucket) {
        bucket = { count: 0, wins: 0, grossWins: 0, grossLosses: 0, netProfit: 0, timestamps: [] };
        tradesByStrat.set(strat, bucket);
      }

      const profit = Number(row.profit || 0);
      bucket.netProfit += profit;

      const isPartialChild = Boolean(extractParentTradeId(row));
      const parentKey = extractParentTradeId(row) || row.id || `${row.symbol}-${ts}`;
      if (!isPartialChild && !seenParentTradeIds.has(parentKey)) {
        seenParentTradeIds.add(parentKey);
        bucket.count += 1;
        bucket.timestamps.push(ts);
        if (profit > 0) {
          bucket.wins += 1;
          bucket.grossWins += profit;
        } else if (profit < 0) {
          bucket.grossLosses += Math.abs(profit);
        }
      } else if (isPartialChild) {
        if (profit > 0) bucket.grossWins += profit;
        else if (profit < 0) bucket.grossLosses += Math.abs(profit);
      }
    }

    interface StratAccumulator {
      scans: number;
      signalsTriggered: number;
      gateBlocked: number;
      executedLive: number;
      evalSumMs: number;
      evalCount: number;
      rawEvalLatencies: number[];
      cycleP50s: number[];
      cycleP95s: number[];
      cycleP99s: number[];
      cycleMaxs: number[];
      dispatchLatencies: number[];
      endToEndLatencies: number[];
      blockers: Map<string, number>;
      lastScannedTs: number;
      lastExecTs: number;
    }

    const accumMap = new Map<string, StratAccumulator>();
    const ensureStrat = (strat: string): StratAccumulator => {
      let acc = accumMap.get(strat);
      if (!acc) {
        acc = {
          scans: 0,
          signalsTriggered: 0,
          gateBlocked: 0,
          executedLive: 0,
          evalSumMs: 0,
          evalCount: 0,
          rawEvalLatencies: [],
          cycleP50s: [],
          cycleP95s: [],
          cycleP99s: [],
          cycleMaxs: [],
          dispatchLatencies: [],
          endToEndLatencies: [],
          blockers: new Map(),
          lastScannedTs: 0,
          lastExecTs: 0,
        };
        accumMap.set(strat, acc);
      }
      return acc;
    };

    for (const s of [...KNOWN_PORTFOLIO_STRATEGIES, ...activeSet, ...tradesByStrat.keys()]) {
      if (deletedSet.has(s) && !tradesByStrat.has(s)) continue;
      ensureStrat(s);
    }

    // 1) Ingest per-cycle aggregated summaries first (durable, compact, no 4-minute rollover)
    const cyclesWithSummary = windowCycles.filter((c) => c.byStrategy && Object.keys(c.byStrategy).length > 0);
    let earliestSummaryTs = Number.POSITIVE_INFINITY;
    let latestSummaryTs = 0;

    for (const c of cyclesWithSummary) {
      if (c.timestamp < earliestSummaryTs) earliestSummaryTs = c.timestamp;
      if (c.timestamp > latestSummaryTs) latestSummaryTs = c.timestamp;
      for (const [stratRaw, cs] of Object.entries(c.byStrategy!)) {
        const strat = normalizeStrategyId(stratRaw);
        if (!strat) continue;
        const acc = ensureStrat(strat);
        acc.scans += cs.scans;
        acc.signalsTriggered += cs.triggered;
        acc.evalSumMs += cs.sumEvalMs;
        acc.evalCount += cs.scans;
        if (cs.p50EvalMs !== null) acc.cycleP50s.push(cs.p50EvalMs);
        if (cs.p95EvalMs !== null) acc.cycleP95s.push(cs.p95EvalMs);
        if (cs.p99EvalMs !== null) acc.cycleP99s.push(cs.p99EvalMs);
        if (cs.maxEvalMs !== null) acc.cycleMaxs.push(cs.maxEvalMs);
        if (c.timestamp > acc.lastScannedTs) acc.lastScannedTs = c.timestamp;
        if (cs.blockers) {
          for (const [reason, count] of Object.entries(cs.blockers)) {
            acc.blockers.set(reason, (acc.blockers.get(reason) || 0) + count);
          }
        }
      }
    }

    // 2) Ingest raw EVAL samples that have NOT already been flushed into a finalized CYCLE summary
    let earliestLiveTelemetryTs = earliestSummaryTs;
    for (const ev of windowEvals) {
      if (ev.flushedToCycle) {
        // Still attach raw latency samples for ultra-accurate recent percentiles without double-counting scans
        const acc = ensureStrat(ev.strategy);
        acc.rawEvalLatencies.push(ev.evalLatencyMs);
        continue;
      }
      if (ev.timestamp < earliestLiveTelemetryTs) earliestLiveTelemetryTs = ev.timestamp;
      const acc = ensureStrat(ev.strategy);
      acc.scans += 1;
      acc.evalSumMs += ev.evalLatencyMs;
      acc.evalCount += 1;
      acc.rawEvalLatencies.push(ev.evalLatencyMs);
      if (ev.timestamp > acc.lastScannedTs) acc.lastScannedTs = ev.timestamp;
      if (ev.triggered) {
        acc.signalsTriggered += 1;
      } else if (ev.rejectionReason) {
        acc.blockers.set(ev.rejectionReason, (acc.blockers.get(ev.rejectionReason) || 0) + 1);
      }
    }

    // 3) Ingest live downstream gate blocks
    for (const gb of windowGates) {
      const acc = ensureStrat(gb.strategy);
      acc.gateBlocked += 1;
      acc.blockers.set(gb.gateReason, (acc.blockers.get(gb.gateReason) || 0) + 1);
    }

    // 4) Ingest live order executions
    for (const ex of windowExecs) {
      const acc = ensureStrat(ex.strategy);
      acc.dispatchLatencies.push(ex.dispatchLatencyMs);
      acc.endToEndLatencies.push(ex.endToEndLatencyMs);
      if (ex.success) {
        acc.executedLive += 1;
        if (ex.timestamp > acc.lastExecTs) acc.lastExecTs = ex.timestamp;
      }
    }

    // 5) Backfill scan / downstream gate-block counts from historical scan_logs.jsonl & signal_audit.jsonl
    //    strictly prior to earliestLiveTelemetryTs, and ONLY count true downstream execution gates as gateBlocked
    for (const row of scanLogRows) {
      const ts = row.timestamp ? new Date(row.timestamp).getTime() : 0;
      if (!ts || ts < cutoff || ts >= earliestLiveTelemetryTs) continue;
      const activeSetStr = typeof row.activeSet === 'string' ? row.activeSet : '';
      const activeInRow = activeSetStr
        .split(',')
        .map((x: string) => normalizeStrategyId(x))
        .filter(Boolean) as string[];
      const rowStrat = normalizeStrategyId(row.strategy);
      const rawReason = String(row.reject_reason || '');
      const reason = normalizeReasonLabel(rawReason);
      const isTrueGateBlock = !row.passed_gates && isDownstreamGateReason(rawReason);

      if (rowStrat) {
        const acc = ensureStrat(rowStrat);
        acc.scans += 1;
        if (ts > acc.lastScannedTs) acc.lastScannedTs = ts;
        if (row.passed_gates) {
          acc.signalsTriggered += 1;
        } else {
          if (isTrueGateBlock) {
            acc.signalsTriggered += 1;
            acc.gateBlocked += 1;
          }
          if (rawReason && row.stage !== 'PRE_SCAN') {
            acc.blockers.set(reason, (acc.blockers.get(reason) || 0) + 1);
          }
        }
      } else if (activeInRow.length > 0 && row.stage !== 'PRE_SCAN') {
        for (const s of activeInRow) {
          const acc = ensureStrat(s);
          acc.scans += 1;
          if (ts > acc.lastScannedTs) acc.lastScannedTs = ts;
          if (isTrueGateBlock) {
            acc.gateBlocked += 1;
            acc.signalsTriggered += 1;
          }
          if (rawReason) {
            acc.blockers.set(reason, (acc.blockers.get(reason) || 0) + 1);
          }
        }
      }
    }

    for (const row of auditRows) {
      const ts = row.createdAt ? new Date(row.createdAt).getTime() : 0;
      if (!ts || ts < cutoff || ts >= earliestLiveTelemetryTs) continue;
      const strat = normalizeStrategyId(row.strategy);
      if (!strat) continue;
      const acc = ensureStrat(strat);
      if (ts > acc.lastScannedTs) acc.lastScannedTs = ts;
      const firstReason = String(row.rejectionReasons?.[0] || '');
      if (row.decision === 'ENTER') {
        acc.signalsTriggered += 1;
      } else if (isDownstreamGateReason(firstReason)) {
        acc.gateBlocked += 1;
        acc.signalsTriggered += 1;
        acc.blockers.set(normalizeReasonLabel(firstReason), (acc.blockers.get(normalizeReasonLabel(firstReason)) || 0) + 1);
      } else if (firstReason && row.stage !== 'PRE_SCAN') {
        acc.blockers.set(normalizeReasonLabel(firstReason), (acc.blockers.get(normalizeReasonLabel(firstReason)) || 0) + 1);
      }
    }

    const effectiveWindowMs = Number.isFinite(windowMs)
      ? windowMs
      : Math.max(24 * 60 * 60 * 1000, now - earliestTradeTs);
    const windowHours = Math.max(1, effectiveWindowMs / (60 * 60 * 1000));
    const windowDays = Math.max(1 / 24, windowHours / 24);

    // First pass: compute raw per-strategy metrics
    const rawList: StrategyExecutionMetrics[] = [];
    for (const [strat, acc] of accumMap.entries()) {
      const tb = tradesByStrat.get(strat);
      const executedCount = Math.max(acc.executedLive, tb?.count || 0);
      const scansCount = acc.scans;
      const gateBlockedCount = acc.gateBlocked;
      const signalsTriggered = Math.max(acc.signalsTriggered, executedCount + gateBlockedCount);

      // Avoid misleading 1000.00/1k yield when historical trades predate scan telemetry
      const hasReliableScanSample = scansCount > 0 && scansCount >= executedCount;
      const executionRatePct = hasReliableScanSample
        ? Number(((executedCount / scansCount) * 100).toFixed(2))
        : null;
      const executionsPer1000Scans = hasReliableScanSample
        ? Number(((executedCount / scansCount) * 1000).toFixed(2))
        : null;

      const signalCapturePct = signalsTriggered > 0 ? Number(((executedCount / signalsTriggered) * 100).toFixed(1)) : 0;
      const gateBlockRatePct = signalsTriggered > 0 ? Number(((gateBlockedCount / signalsTriggered) * 100).toFixed(1)) : 0;
      const tradesPerDay = Number((executedCount / windowDays).toFixed(2));

      let avgTimeBetweenTradesMin: number | null = null;
      if (tb && tb.timestamps.length >= 2) {
        const sortedTs = [...tb.timestamps].sort((a, b) => a - b);
        let totalGap = 0;
        for (let i = 1; i < sortedTs.length; i++) {
          totalGap += sortedTs[i] - sortedTs[i - 1];
        }
        avgTimeBetweenTradesMin = Number((totalGap / (sortedTs.length - 1) / 60000).toFixed(1));
      }

      const totalBlockerHits = Array.from(acc.blockers.values()).reduce((a, b) => a + b, 0);
      const topBlockers = Array.from(acc.blockers.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([reason, count]) => ({
          reason,
          count,
          pct: totalBlockerHits > 0 ? Number(((count / totalBlockerHits) * 100).toFixed(1)) : 0,
        }));

      const winRatePct = tb && tb.count > 0 ? Number(((tb.wins / tb.count) * 100).toFixed(1)) : 0;
      const profitFactor = tb
        ? tb.grossLosses > 0
          ? Number((tb.grossWins / tb.grossLosses).toFixed(2))
          : tb.grossWins > 0
          ? 9.99
          : null
        : null;

      const lastExecMs = Math.max(
        acc.lastExecTs,
        tb && tb.timestamps.length > 0 ? Math.max(...tb.timestamps) : 0
      );

      const avgEvalLatencyMs = acc.evalCount > 0 ? Number((acc.evalSumMs / acc.evalCount).toFixed(1)) : null;
      const p50EvalLatencyMs = acc.rawEvalLatencies.length > 0
        ? percentile(acc.rawEvalLatencies, 50)
        : percentile(acc.cycleP50s, 50);
      const p95EvalLatencyMs = acc.rawEvalLatencies.length > 0
        ? percentile(acc.rawEvalLatencies, 95)
        : percentile(acc.cycleP95s, 95);
      const p99EvalLatencyMs = acc.rawEvalLatencies.length > 0
        ? percentile(acc.rawEvalLatencies, 99)
        : percentile(acc.cycleP99s, 95);
      const maxEvalLatencyMs = maxVal([
        ...acc.rawEvalLatencies,
        ...acc.cycleMaxs,
      ]);

      rawList.push({
        strategy: strat,
        label: STRATEGY_LABELS[strat] || strat.replace(/_/g, ' '),
        isActive: activeSet.has(strat),
        isArchived: deletedSet.has(strat),
        opportunityStatus: 'HEALTHY',
        statusReason: '',
        scansCount,
        signalsTriggered,
        gateBlockedCount,
        executedCount,
        executionsPer1000Scans,
        executionRatePct,
        signalCapturePct,
        gateBlockRatePct,
        tradesPerDay,
        avgTimeBetweenTradesMin,
        avgEvalLatencyMs,
        p50EvalLatencyMs,
        p95EvalLatencyMs,
        p99EvalLatencyMs,
        maxEvalLatencyMs,
        avgDispatchLatencyMs: mean(acc.dispatchLatencies),
        p95DispatchLatencyMs: percentile(acc.dispatchLatencies, 95),
        avgEndToEndLatencyMs: mean(acc.endToEndLatencies),
        p95EndToEndLatencyMs: percentile(acc.endToEndLatencies, 95),
        latencySampleCount: acc.evalCount + acc.dispatchLatencies.length,
        netProfit: Number((tb?.netProfit || 0).toFixed(2)),
        winRatePct,
        profitFactor,
        topBlockers,
        lastExecutedAt: lastExecMs > 0 ? new Date(lastExecMs).toISOString() : null,
        lastScannedAt: acc.lastScannedTs > 0 ? new Date(acc.lastScannedTs).toISOString() : null,
      });
    }

    // Portfolio median yield benchmark among strategies with reliable scan exposure & executions
    const yieldSamples = rawList
      .filter((s) => !s.isArchived && s.scansCount >= 10 && s.executedCount > 0 && s.executionsPer1000Scans !== null)
      .map((s) => s.executionsPer1000Scans as number);
    const benchmarkYield = yieldSamples.length > 0 ? Number(median(yieldSamples).toFixed(2)) : 5.0;

    // Second pass: classify opportunity health
    const flaggedStrategies: ExecutionAnalyticsReport['flaggedStrategies'] = [];
    for (const item of rawList) {
      const topBlocker = item.topBlockers[0]?.reason || null;
      if (item.isArchived) {
        item.opportunityStatus = 'ARCHIVED';
        item.statusReason = 'Archived by user — excluded from active scan routing.';
        continue;
      }
      if (!item.isActive && item.scansCount < 15) {
        item.opportunityStatus = 'INACTIVE';
        item.statusReason =
          item.executedCount > 0
            ? `Paused outside current ${params.activeRegime || 'market'} regime (${item.executedCount} historical fills prior to scan telemetry).`
            : `Paused outside current ${params.activeRegime || 'market'} regime.`;
        continue;
      }

      const isStarved =
        item.isActive &&
        item.scansCount >= 20 &&
        item.executedCount === 0;

      const isLowYield =
        item.scansCount >= 30 &&
        item.executionsPer1000Scans !== null &&
        benchmarkYield > 0 &&
        item.executionsPer1000Scans < benchmarkYield * 0.45;

      const isHighGateRejection =
        item.gateBlockedCount >= 5 &&
        item.signalsTriggered >= 5 &&
        item.gateBlockRatePct >= 70;

      const isHighLatency =
        (item.p95EvalLatencyMs !== null && item.p95EvalLatencyMs > 350) ||
        (item.p95DispatchLatencyMs !== null && item.p95DispatchLatencyMs > 1500);

      if (isStarved) {
        item.opportunityStatus = 'STARVED';
        item.statusReason = topBlocker
          ? `0 executions across ${item.scansCount.toLocaleString()} scans — primary bottleneck: ${topBlocker} (${item.topBlockers[0].pct}%).`
          : `0 executions across ${item.scansCount.toLocaleString()} scans in the selected window.`;
        flaggedStrategies.push({
          strategy: item.strategy,
          label: item.label,
          status: 'STARVED',
          scansCount: item.scansCount,
          executedCount: item.executedCount,
          executionsPer1000Scans: item.executionsPer1000Scans ?? 0,
          benchmarkPer1000Scans: benchmarkYield,
          reason: item.statusReason,
          topBlocker,
        });
      } else if (isLowYield || isHighGateRejection || isHighLatency) {
        item.opportunityStatus = 'UNDERPERFORMING';
        const reasons: string[] = [];
        if (isLowYield && item.executionsPer1000Scans !== null) {
          reasons.push(`Yield ${item.executionsPer1000Scans}/1k scans is below portfolio median (${benchmarkYield}/1k)`);
        }
        if (isHighGateRejection) {
          reasons.push(`${item.gateBlockRatePct}% of triggered signals blocked downstream${topBlocker ? ` (${topBlocker})` : ''}`);
        }
        if (isHighLatency) {
          reasons.push(`Elevated p95 latency (${item.p95EndToEndLatencyMs ?? item.p95EvalLatencyMs}ms)`);
        }
        item.statusReason = reasons.join(' · ');
        flaggedStrategies.push({
          strategy: item.strategy,
          label: item.label,
          status: 'UNDERPERFORMING',
          scansCount: item.scansCount,
          executedCount: item.executedCount,
          executionsPer1000Scans: item.executionsPer1000Scans ?? 0,
          benchmarkPer1000Scans: benchmarkYield,
          reason: item.statusReason,
          topBlocker,
        });
      } else if (!item.isActive) {
        item.opportunityStatus = 'INACTIVE';
        item.statusReason = `Standing by for matching regime (${item.executedCount} historical executions in window).`;
      } else {
        item.opportunityStatus = 'HEALTHY';
        item.statusReason =
          item.executedCount > 0 && item.executionsPer1000Scans !== null
            ? `Converting ${item.executionsPer1000Scans}/1k scans with nominal latency.`
            : 'Active — warming up scan sample size.';
      }
    }

    const statusRank: Record<OpportunityStatus, number> = {
      STARVED: 0,
      UNDERPERFORMING: 1,
      HEALTHY: 2,
      INACTIVE: 3,
      ARCHIVED: 4,
    };
    rawList.sort((a, b) => {
      if (statusRank[a.opportunityStatus] !== statusRank[b.opportunityStatus]) {
        return statusRank[a.opportunityStatus] - statusRank[b.opportunityStatus];
      }
      return b.scansCount - a.scansCount;
    });

    // Build timeline buckets (hourly for 24h, daily for 7d/14d/30d/all)
    const useHourly = window === '24h';
    const bucketMap = new Map<string, { label: string; scans: number; signals: number; executions: number; latencySum: number; latencyCount: number }>();
    const toBucketKey = (ts: number) => {
      const d = new Date(ts);
      if (useHourly) {
        const key = `${d.toISOString().slice(0, 13)}:00`;
        return { key, label: `${String(d.getUTCHours()).padStart(2, '0')}:00` };
      }
      const key = d.toISOString().slice(0, 10);
      return { key, label: key.slice(5) };
    };
    const ensureBucket = (ts: number) => {
      const { key, label } = toBucketKey(ts);
      let b = bucketMap.get(key);
      if (!b) {
        b = { label, scans: 0, signals: 0, executions: 0, latencySum: 0, latencyCount: 0 };
        bucketMap.set(key, b);
      }
      return b;
    };

    for (const c of cyclesWithSummary) {
      const b = ensureBucket(c.timestamp);
      for (const cs of Object.values(c.byStrategy!)) {
        b.scans += cs.scans;
        b.signals += cs.triggered;
        b.latencySum += cs.sumEvalMs;
        b.latencyCount += cs.scans;
      }
    }
    for (const ev of windowEvals) {
      if (ev.flushedToCycle) continue;
      const b = ensureBucket(ev.timestamp);
      b.scans += 1;
      b.latencySum += ev.evalLatencyMs;
      b.latencyCount += 1;
      if (ev.triggered) b.signals += 1;
    }
    for (const row of scanLogRows) {
      const ts = row.timestamp ? new Date(row.timestamp).getTime() : 0;
      if (!ts || ts < cutoff || ts >= earliestLiveTelemetryTs) continue;
      const b = ensureBucket(ts);
      b.scans += 1;
      if (row.passed_gates) b.signals += 1;
    }
    for (const row of rawTrades) {
      const isPartialChild = Boolean(row.parent_position_id) || (typeof row.exit_reason === 'string' && row.exit_reason.includes('_PARTIAL'));
      if (isPartialChild) continue;
      const tsStr = row.time_open || row.time_close || row.timestamp;
      const ts = tsStr ? new Date(tsStr).getTime() : 0;
      if (!ts || ts < cutoff) continue;
      const b = ensureBucket(ts);
      b.executions += 1;
    }

    const timeline = Array.from(bucketMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-24)
      .map(([bucket, v]) => ({
        bucket,
        label: v.label,
        scans: v.scans,
        signals: v.signals,
        executions: v.executions,
        avgLatencyMs: v.latencyCount > 0 ? Number((v.latencySum / v.latencyCount).toFixed(1)) : null,
      }));

    // Summary rollups
    const allCycleDurations = windowCycles.map((c) => c.durationMs);
    const allRawEvalLatencies = windowEvals.map((e) => e.evalLatencyMs);
    const allDispatchLatencies = windowExecs.map((e) => e.dispatchLatencyMs);
    const allEndToEndLatencies = windowExecs.map((e) => e.endToEndLatencyMs);

    let totalEvalSum = 0;
    let totalEvalCnt = 0;
    const allCycleMaxs: number[] = [];
    for (const acc of accumMap.values()) {
      totalEvalSum += acc.evalSumMs;
      totalEvalCnt += acc.evalCount;
      allCycleMaxs.push(...acc.cycleMaxs);
    }

    const avgCycleDurationMs = mean(allCycleDurations);
    const p95CycleDurationMs = percentile(allCycleDurations, 95);
    const intervalMs = scanIntervalSec * 1000;
    const cycleUtilizationPct =
      avgCycleDurationMs !== null ? Number(Math.min(999, (avgCycleDurationMs / intervalMs) * 100).toFixed(1)) : null;
    const peakCycleUtilizationPct =
      p95CycleDurationMs !== null ? Number(Math.min(999, (p95CycleDurationMs / intervalMs) * 100).toFixed(1)) : null;

    const totalStrategyScans = rawList.reduce((acc, s) => acc + s.scansCount, 0);
    const totalSignalsTriggered = rawList.reduce((acc, s) => acc + s.signalsTriggered, 0);
    const totalGateBlocked = rawList.reduce((acc, s) => acc + s.gateBlockedCount, 0);
    const totalExecuted = rawList.reduce((acc, s) => acc + s.executedCount, 0);
    // Only count executions with observed scan telemetry in portfolio yield so pre-telemetry trades don't skew rate
    const scannedExecuted = rawList
      .filter((s) => s.scansCount > 0 && s.scansCount >= s.executedCount)
      .reduce((acc, s) => acc + s.executedCount, 0);

    const cycleSpanHours =
      windowCycles.length >= 2
        ? Math.max(1 / 60, (windowCycles[windowCycles.length - 1].timestamp - windowCycles[0].timestamp) / 3600000)
        : Math.max(1 / 60, scanIntervalSec / 3600);
    const scansPerHour =
      windowCycles.length >= 2
        ? Number((windowCycles.length / cycleSpanHours).toFixed(1))
        : Number((3600 / scanIntervalSec).toFixed(1));

    const recentEvents: ExecutionAnalyticsReport['recentEvents'] = [
      ...windowExecs.slice(-25).map((e) => ({
        timestamp: new Date(e.timestamp).toISOString(),
        type: 'EXECUTION' as const,
        strategy: e.strategy,
        symbol: e.symbol,
        direction: e.direction,
        evalLatencyMs: e.evalLatencyMs,
        dispatchLatencyMs: e.dispatchLatencyMs,
        endToEndLatencyMs: e.endToEndLatencyMs,
        outcome: e.success ? 'Order Filled' : `Failed: ${e.error || 'Exchange error'}`,
      })),
      ...windowGates.slice(-25).map((g) => ({
        timestamp: new Date(g.timestamp).toISOString(),
        type: 'GATE_BLOCK' as const,
        strategy: g.strategy,
        symbol: g.symbol,
        direction: g.direction,
        evalLatencyMs: null,
        dispatchLatencyMs: null,
        endToEndLatencyMs: null,
        outcome: g.gateReason,
      })),
    ]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 30);

    return {
      generatedAt: new Date(now).toISOString(),
      window,
      windowHours: Number(windowHours.toFixed(1)),
      activeRegime: params.activeRegime || 'UNKNOWN',
      activeStrategies: Array.from(activeSet),
      scanIntervalSec,
      coinUniverseSize: params.coinUniverseSize || 50,
      currencySymbol: params.currencySymbol || '₹',
      summary: {
        totalScanCycles: windowCycles.length,
        scansPerHour,
        avgCycleDurationMs,
        p95CycleDurationMs,
        cycleUtilizationPct,
        peakCycleUtilizationPct,
        totalStrategyScans,
        totalSignalsTriggered,
        totalGateBlocked,
        totalExecuted,
        portfolioExecPer1000Scans:
          totalStrategyScans > 0 ? Number(((scannedExecuted / totalStrategyScans) * 1000).toFixed(2)) : 0,
        medianActiveExecPer1000Scans: benchmarkYield,
        avgEvalLatencyMs: totalEvalCnt > 0 ? Number((totalEvalSum / totalEvalCnt).toFixed(1)) : mean(allRawEvalLatencies),
        p95EvalLatencyMs: percentile(allRawEvalLatencies, 95),
        p99EvalLatencyMs: percentile(allRawEvalLatencies, 99),
        maxEvalLatencyMs: maxVal([...allRawEvalLatencies, ...allCycleMaxs]),
        avgDispatchLatencyMs: mean(allDispatchLatencies),
        p95DispatchLatencyMs: percentile(allDispatchLatencies, 95),
        avgEndToEndLatencyMs: mean(allEndToEndLatencies),
        underperformingCount: rawList.filter((s) => s.opportunityStatus === 'UNDERPERFORMING').length,
        starvedCount: rawList.filter((s) => s.opportunityStatus === 'STARVED').length,
        healthyActiveCount: rawList.filter((s) => s.isActive && s.opportunityStatus === 'HEALTHY').length,
      },
      strategies: rawList,
      flaggedStrategies,
      timeline,
      recentEvents,
    };
  }
}

export const executionAnalyticsService = new ExecutionAnalyticsService();
