/**
 * Shared trade log deduplication and partial-close consolidation helpers.
 * Used identically by backend API endpoints, execution analytics, and frontend views
 * so Realized P&L and trade counts never drift, double-count, or drop partial exits.
 */

const PARTIAL_ID_REGEX = /_(?:tp\d+|fib_[a-zA-Z0-9._-]+)_\d+$/i;

export function extractParentTradeId(log: Record<string, any>): string | null {
  if (!log || typeof log !== 'object') return null;
  const id = typeof log.id === 'string' ? log.id : '';
  const explicitParent = log.parent_position_id || log.parentPositionId;
  if (typeof explicitParent === 'string' && explicitParent.trim().length > 0 && explicitParent !== id) {
    return explicitParent.trim();
  }
  if (id && PARTIAL_ID_REGEX.test(id)) {
    const stripped = id.replace(PARTIAL_ID_REGEX, '');
    if (stripped && stripped !== id) return stripped;
  }
  return null;
}

function getCloseTimestampMs(log: Record<string, any>): number {
  const raw = log.time_close || log.timeClose || log.timestamp || log.time_open || log.timeOpen || 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function getLogId(log: Record<string, any>, fallbackIndex = 0): string {
  if (typeof log.id === 'string' && log.id.trim().length > 0) return log.id.trim();
  const ts = log.time_close || log.timeClose || log.timestamp || fallbackIndex;
  return `${log.symbol || 'TRADE'}-${ts}`;
}

/**
 * Deduplicate raw trade log rows by ID (e.g. when merging Firestore + local disk JSONL).
 * Preserves all distinct rows without consolidating partial closes into parent trades.
 */
export function deduplicateRawTradeLogs<T extends Record<string, any>>(rawLogs: T[]): T[] {
  const byId = new Map<string, T>();
  for (let i = 0; i < rawLogs.length; i++) {
    const log = rawLogs[i];
    if (!log || typeof log !== 'object') continue;
    const id = getLogId(log, i);
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, { ...log, id });
    } else {
      // Merge missing fields while keeping the primary (earlier/Firestore) values
      byId.set(id, { ...log, ...existing, id });
    }
  }
  return Array.from(byId.values()).sort((a, b) => getCloseTimestampMs(b) - getCloseTimestampMs(a));
}

/**
 * Deduplicate and consolidate partial-close child records (TP1/TP2/Fib scale-outs)
 * into their parent trade record. Idempotent: running twice produces identical totals.
 * Strips parent_position_id / parentPositionId from consolidated parent records so
 * downstream analytics never misclassify a consolidated trade as a partial child.
 */
export function consolidateAndDeduplicateTradeLogs<T extends Record<string, any>>(rawLogs: T[]): T[] {
  const dedupedRaw = deduplicateRawTradeLogs(rawLogs);
  const parentMap = new Map<string, Record<string, any>>();
  const standalone: Record<string, any>[] = [];

  for (const log of dedupedRaw) {
    const id = getLogId(log);
    const parentId = extractParentTradeId(log);

    if (parentId) {
      const profitVal = Number(log.profit || 0);
      const grossVal = Number(log.gross_profit ?? log.grossProfit ?? log.profit ?? 0);
      const feesVal = Number(log.total_fees ?? log.totalFees ?? 0);
      const feeEntryVal = Number(log.fee_entry ?? log.feeEntry ?? 0);
      const feeExitVal = Number(log.fee_exit ?? log.feeExit ?? 0);
      const fundingVal = Number(log.funding_fee ?? log.fundingFee ?? 0);
      const allocVal = Number(log.allocated_balance ?? log.allocatedBalance ?? 0);

      if (!parentMap.has(parentId)) {
        const consolidated: Record<string, any> = {
          ...log,
          id: parentId,
          partialCount: Number(log.partialCount || 1),
          profit: Number(profitVal.toFixed(4)),
        };
        delete consolidated.parent_position_id;
        delete consolidated.parentPositionId;
        if ('gross_profit' in log || 'grossProfit' in log || 'total_fees' in log || 'totalFees' in log) {
          if ('gross_profit' in log || 'total_fees' in log) {
            consolidated.gross_profit = Number(grossVal.toFixed(4));
            consolidated.total_fees = Number(feesVal.toFixed(4));
            consolidated.fee_entry = Number(feeEntryVal.toFixed(4));
            consolidated.fee_exit = Number(feeExitVal.toFixed(4));
            consolidated.funding_fee = Number(fundingVal.toFixed(4));
          }
          if ('grossProfit' in log || 'totalFees' in log) {
            consolidated.grossProfit = Number(grossVal.toFixed(4));
            consolidated.totalFees = Number(feesVal.toFixed(4));
            consolidated.feeEntry = Number(feeEntryVal.toFixed(4));
            consolidated.feeExit = Number(feeExitVal.toFixed(4));
            consolidated.fundingFee = Number(fundingVal.toFixed(4));
          }
        }
        if (allocVal > 0) {
          if ('allocated_balance' in log) consolidated.allocated_balance = Number(allocVal.toFixed(2));
          if ('allocatedBalance' in log) consolidated.allocatedBalance = Number(allocVal.toFixed(2));
        }
        if (!consolidated.exit_reason && !consolidated.exitReason) {
          consolidated.exit_reason = 'PARTIAL_TP';
        }
        if (!consolidated.outcome) {
          consolidated.outcome = 'Partial';
        }
        parentMap.set(parentId, consolidated);
      } else {
        const parent = parentMap.get(parentId)!;
        parent.partialCount = (parent.partialCount || 1) + Number(log.partialCount || 1);
        parent.profit = Number((Number(parent.profit || 0) + profitVal).toFixed(4));
        if ('gross_profit' in parent || 'gross_profit' in log) {
          parent.gross_profit = Number((Number(parent.gross_profit ?? 0) + grossVal).toFixed(4));
        }
        if ('grossProfit' in parent || 'grossProfit' in log) {
          parent.grossProfit = Number((Number(parent.grossProfit ?? 0) + grossVal).toFixed(4));
        }
        if ('total_fees' in parent || 'total_fees' in log) {
          parent.total_fees = Number((Number(parent.total_fees ?? 0) + feesVal).toFixed(4));
          parent.fee_entry = Number((Number(parent.fee_entry ?? 0) + feeEntryVal).toFixed(4));
          parent.fee_exit = Number((Number(parent.fee_exit ?? 0) + feeExitVal).toFixed(4));
          parent.funding_fee = Number((Number(parent.funding_fee ?? 0) + fundingVal).toFixed(4));
        }
        if ('totalFees' in parent || 'totalFees' in log) {
          parent.totalFees = Number((Number(parent.totalFees ?? 0) + feesVal).toFixed(4));
          parent.feeEntry = Number((Number(parent.feeEntry ?? 0) + feeEntryVal).toFixed(4));
          parent.feeExit = Number((Number(parent.feeExit ?? 0) + feeExitVal).toFixed(4));
          parent.fundingFee = Number((Number(parent.fundingFee ?? 0) + fundingVal).toFixed(4));
        }
        if (allocVal > 0) {
          const nextAlloc = Number(((parent.allocated_balance ?? parent.allocatedBalance ?? 0) + allocVal).toFixed(2));
          if ('allocated_balance' in parent || 'allocated_balance' in log) parent.allocated_balance = nextAlloc;
          if ('allocatedBalance' in parent || 'allocatedBalance' in log) parent.allocatedBalance = nextAlloc;
        }
        if (getCloseTimestampMs(log) > getCloseTimestampMs(parent)) {
          if (log.time_close !== undefined) parent.time_close = log.time_close;
          if (log.timeClose !== undefined) parent.timeClose = log.timeClose;
          if (log.close_price !== undefined) parent.close_price = log.close_price;
          if (log.closePrice !== undefined) parent.closePrice = log.closePrice;
          if (log.exit_reason !== undefined) parent.exit_reason = log.exit_reason;
          if (log.exitReason !== undefined) parent.exitReason = log.exitReason;
          if (log.outcome !== undefined) parent.outcome = log.outcome;
        }
        const totalAlloc = Number(parent.allocated_balance ?? parent.allocatedBalance ?? 0);
        if (totalAlloc > 0) {
          const recalcPct = Number(((parent.profit / totalAlloc) * 100).toFixed(2));
          if ('pct_return' in parent || 'pct_return' in log) parent.pct_return = recalcPct;
          if ('pctReturn' in parent || 'pctReturn' in log) parent.pctReturn = recalcPct;
        } else {
          if ('pct_return' in parent || 'pct_return' in log) {
            parent.pct_return = Number((Number(parent.pct_return || 0) + Number(log.pct_return || 0)).toFixed(2));
          }
          if ('pctReturn' in parent || 'pctReturn' in log) {
            parent.pctReturn = Number((Number(parent.pctReturn || 0) + Number(log.pctReturn || 0)).toFixed(2));
          }
        }
      }
    } else {
      standalone.push({ ...log, id });
    }
  }

  const finalMap = new Map<string, Record<string, any>>();
  for (const p of parentMap.values()) {
    finalMap.set(p.id, p);
  }

  for (const s of standalone) {
    const cleanStandalone: Record<string, any> = { ...s };
    delete cleanStandalone.parent_position_id;
    delete cleanStandalone.parentPositionId;

    if (finalMap.has(cleanStandalone.id)) {
      const existing = finalMap.get(cleanStandalone.id)!;
      const sProfit = Number(cleanStandalone.profit || 0);
      const sGross = Number(cleanStandalone.gross_profit ?? cleanStandalone.grossProfit ?? cleanStandalone.profit ?? 0);
      const sFees = Number(cleanStandalone.total_fees ?? cleanStandalone.totalFees ?? 0);
      const sFeeEntry = Number(cleanStandalone.fee_entry ?? cleanStandalone.feeEntry ?? 0);
      const sFeeExit = Number(cleanStandalone.fee_exit ?? cleanStandalone.feeExit ?? 0);
      const sFunding = Number(cleanStandalone.funding_fee ?? cleanStandalone.fundingFee ?? 0);
      const sAlloc = Number(cleanStandalone.allocated_balance ?? cleanStandalone.allocatedBalance ?? 0);

      existing.profit = Number((Number(existing.profit || 0) + sProfit).toFixed(4));
      if ('gross_profit' in existing || 'gross_profit' in cleanStandalone) {
        existing.gross_profit = Number((Number(existing.gross_profit ?? 0) + sGross).toFixed(4));
      }
      if ('grossProfit' in existing || 'grossProfit' in cleanStandalone) {
        existing.grossProfit = Number((Number(existing.grossProfit ?? 0) + sGross).toFixed(4));
      }
      if ('total_fees' in existing || 'total_fees' in cleanStandalone) {
        existing.total_fees = Number((Number(existing.total_fees ?? 0) + sFees).toFixed(4));
        existing.fee_entry = Number((Number(existing.fee_entry ?? 0) + sFeeEntry).toFixed(4));
        existing.fee_exit = Number((Number(existing.fee_exit ?? 0) + sFeeExit).toFixed(4));
        existing.funding_fee = Number((Number(existing.funding_fee ?? 0) + sFunding).toFixed(4));
      }
      if ('totalFees' in existing || 'totalFees' in cleanStandalone) {
        existing.totalFees = Number((Number(existing.totalFees ?? 0) + sFees).toFixed(4));
        existing.feeEntry = Number((Number(existing.feeEntry ?? 0) + sFeeEntry).toFixed(4));
        existing.feeExit = Number((Number(existing.feeExit ?? 0) + sFeeExit).toFixed(4));
        existing.fundingFee = Number((Number(existing.fundingFee ?? 0) + sFunding).toFixed(4));
      }
      if (sAlloc > 0) {
        const totalAlloc = Number(((existing.allocated_balance ?? existing.allocatedBalance ?? 0) + sAlloc).toFixed(2));
        if ('allocated_balance' in existing || 'allocated_balance' in cleanStandalone) existing.allocated_balance = totalAlloc;
        if ('allocatedBalance' in existing || 'allocatedBalance' in cleanStandalone) existing.allocatedBalance = totalAlloc;
      }

      // Final close carries the final exit metadata
      if (cleanStandalone.exit_reason !== undefined) existing.exit_reason = cleanStandalone.exit_reason;
      if (cleanStandalone.exitReason !== undefined) existing.exitReason = cleanStandalone.exitReason;
      if (cleanStandalone.manual_close_category !== undefined) existing.manual_close_category = cleanStandalone.manual_close_category;
      if (cleanStandalone.manualCloseCategory !== undefined) existing.manualCloseCategory = cleanStandalone.manualCloseCategory;
      if (cleanStandalone.manual_close_reason !== undefined) existing.manual_close_reason = cleanStandalone.manual_close_reason;
      if (cleanStandalone.manualCloseReason !== undefined) existing.manualCloseReason = cleanStandalone.manualCloseReason;
      if (cleanStandalone.outcome !== undefined) existing.outcome = cleanStandalone.outcome;
      if (cleanStandalone.time_close !== undefined) existing.time_close = cleanStandalone.time_close;
      if (cleanStandalone.timeClose !== undefined) existing.timeClose = cleanStandalone.timeClose;
      if (cleanStandalone.close_price !== undefined) existing.close_price = cleanStandalone.close_price;
      if (cleanStandalone.closePrice !== undefined) existing.closePrice = cleanStandalone.closePrice;

      const totalAlloc = Number(existing.allocated_balance ?? existing.allocatedBalance ?? 0);
      if (totalAlloc > 0) {
        const recalcPct = Number(((existing.profit / totalAlloc) * 100).toFixed(2));
        if ('pct_return' in existing || 'pct_return' in cleanStandalone) existing.pct_return = recalcPct;
        if ('pctReturn' in existing || 'pctReturn' in cleanStandalone) existing.pctReturn = recalcPct;
      } else {
        if ('pct_return' in existing || 'pct_return' in cleanStandalone) {
          existing.pct_return = Number((Number(existing.pct_return || 0) + Number(cleanStandalone.pct_return || 0)).toFixed(2));
        }
        if ('pctReturn' in existing || 'pctReturn' in cleanStandalone) {
          existing.pctReturn = Number((Number(existing.pctReturn || 0) + Number(cleanStandalone.pctReturn || 0)).toFixed(2));
        }
      }
    } else {
      finalMap.set(cleanStandalone.id, cleanStandalone);
    }
  }

  return Array.from(finalMap.values()).sort((a, b) => getCloseTimestampMs(b) - getCloseTimestampMs(a)) as T[];
}

// ============================================================================
// Phase 3A: Performance Data Accuracy & Telemetry Classification
// ============================================================================

export type ExecutionModeTag = 'LIVE' | 'PAPER';
export type CloseSourceTag = 'MANUAL' | 'AUTOMATED';
export type FillVerificationTag =
  | 'VERIFIED_EXCHANGE'
  | 'INFERRED_RECONCILIATION'
  | 'SIMULATED'
  | 'UNVERIFIED_LEGACY';
export type FeeSourceTag = 'ACTUAL_EXCHANGE' | 'ESTIMATED';

export const MANUAL_CLOSE_REASON_PRESETS = [
  { id: 'PROFIT_LOCK_1_5R', label: 'Locking +1.5R+ profit' },
  { id: 'MOMENTUM_STALLING', label: 'Momentum stalling / fading' },
  { id: 'TARGET_OR_RESISTANCE', label: 'Near resistance / key target' },
  { id: 'BTC_MACRO_REVERSAL', label: 'BTC / macro turning against trade' },
  { id: 'EARLY_INVALIDATION', label: 'Cut early / setup invalidated' },
  { id: 'RISK_REDUCTION', label: 'Session / risk reduction' },
  { id: 'OTHER', label: 'Other (custom note)' },
] as const;

export function formatManualCloseCategoryLabel(category?: string | null): string {
  if (!category) return 'Unlogged (legacy)';
  const found = MANUAL_CLOSE_REASON_PRESETS.find(p => p.id === category);
  if (found) return found.label;
  return category.replace(/_/g, ' ');
}

export interface NormalizedConsolidatedTrade {
  id: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  strategy: string;
  executionMode: ExecutionModeTag;
  closeSource: CloseSourceTag;
  fillVerification: FillVerificationTag;
  feeSource: FeeSourceTag;
  isOrphanPartial: boolean;
  partialCount: number;
  exitReason: string;
  manualCloseCategory: string | null;
  manualCloseReason: string | null;
  outcome: string;
  macroColor: string | null;
  marketRegime: string | null;
  tradeQuality: string | null;
  leverage: number;
  allocatedBalance: number;
  entryPrice: number;
  closePrice: number;
  profit: number;
  grossProfit: number;
  totalFees: number;
  feeEntry: number;
  feeExit: number;
  fundingFee: number;
  /** Documented convention: MFE in R is ALWAYS non-negative (>= 0). Null if absent. */
  mfeRNormalized: number | null;
  /** Documented convention: MAE in R is ALWAYS non-negative (>= 0). Null if absent. */
  maeRNormalized: number | null;
  /** Raw unmodified values preserved for full audit trail */
  rawMfe: number | null;
  rawMae: number | null;
  /** True when raw historical source record contained a negative MFE/MAE sign anomaly */
  hasLegacyMfeMaeSignAnomaly: boolean;
  /** Optional Phase 3A exchange execution-cost telemetry fields (when present) */
  signalEntryPrice: number | null;
  actualEntryFillPrice: number | null;
  signalExitPrice: number | null;
  actualExitFillPrice: number | null;
  realizedEntrySlippageBps: number | null;
  realizedExitSlippageBps: number | null;
  binanceCoinswitchBasisBps: number | null;
  exchangeReconciledPnlInr: number | null;
  timeOpen: string | null;
  timeClose: string | null;
  holdMinutes: number | null;
  currencySymbol: string;
}

export interface SegmentAccuracySummary {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  grossProfit: number;
  totalFees: number;
  fundingFee: number;
  netProfit: number;
  profitFactor: number;
  avgWin: number;
  avgLoss: number;
  payoffRatio: number;
  expectancy: number;
  maxDrawdown: number;
}

export interface ManualReasonSummaryItem {
  category: string;
  label: string;
  count: number;
  wins: number;
  losses: number;
  netProfit: number;
  avgPnl: number;
}

export interface WeeklyManualVsAutoRow {
  weekKey: string;
  weekLabel: string;
  manual: SegmentAccuracySummary;
  automated: SegmentAccuracySummary;
  combinedNetProfit: number;
  deltaManualMinusAuto: number;
  manualReasons: Array<{ category: string; label: string; count: number; netProfit: number }>;
}

export interface AutomatedSampleProgress {
  liveAutomatedTrades: number;
  targetAutomatedTrades: number;
  remainingTrades: number;
  progressPct: number;
  liveAllTrades: number;
  liveAllWinRatePct: number;
  liveAutomatedWinRatePct: number;
  longestObservedLosingStreak: number;
  longestObservedAutoLosingStreak: number;
  expectedMaxLosingStreakAtCurrentWR: number;
  readyForVerdict: boolean;
}

export interface TradeAccuracyReport {
  rawRowCount: number;
  dedupedRowCount: number;
  closedPositions: NormalizedConsolidatedTrade[];
  orphanPartials: NormalizedConsolidatedTrade[];
  legacyMfeMaeAnomalyCount: number;
  inferredReconciliationCount: number;
  actualFeeRecordCount: number;
  estimatedFeeRecordCount: number;
  segments: {
    liveAll: SegmentAccuracySummary;
    liveAutomated: SegmentAccuracySummary;
    liveAutomatedVerified: SegmentAccuracySummary;
    liveAutomatedNonInferred: SegmentAccuracySummary;
    liveManual: SegmentAccuracySummary;
    paperAll: SegmentAccuracySummary;
    paperAutomated: SegmentAccuracySummary;
    paperManual: SegmentAccuracySummary;
  };
  weeklyManualVsAutoMode: 'LIVE' | 'ALL';
  weeklyManualVsAuto: WeeklyManualVsAutoRow[];
  manualReasonSummary: ManualReasonSummaryItem[];
  automatedSampleProgress: AutomatedSampleProgress;
  conventions: {
    mfe: string;
    mae: string;
    orphanPartials: string;
    fillVerification: string;
    feeSource: string;
  };
}

const INFERRED_EXIT_REASONS = new Set([
  'EXCHANGE_SL',
  'EXCHANGE_CLOSED',
  'EXCHANGE_TRAIL_SL',
  'EXCHANGE_TP',
]);

function classifyExecutionMode(rec: Record<string, any>): ExecutionModeTag {
  if (rec.is_simulation === true || rec.isSimulation === true || rec.is_coindcx_simulation === true) return 'PAPER';
  if (rec.is_simulation === false || rec.isSimulation === false) return 'LIVE';
  // Heuristic fallback for legacy partial rows lacking explicit is_simulation flag:
  // INR-margin records on CoinSwitch/CoinDCX live have currency_symbol === '₹' or margin_currency === 'INR'
  if (rec.margin_currency === 'INR' || rec.currency_symbol === '₹' || rec.currencySymbol === '₹') return 'LIVE';
  return 'PAPER';
}

function classifyCloseSource(rec: Record<string, any>): CloseSourceTag {
  const reason = String(rec.exit_reason ?? rec.exitReason ?? '').toUpperCase();
  if (reason.includes('MANUAL')) return 'MANUAL';
  return 'AUTOMATED';
}

function classifyFillVerification(rec: Record<string, any>, mode: ExecutionModeTag): FillVerificationTag {
  if (mode === 'PAPER') return 'SIMULATED';
  const explicit = String(rec.fill_verification ?? rec.fillVerification ?? '').toUpperCase();
  if (explicit === 'VERIFIED_EXCHANGE') return 'VERIFIED_EXCHANGE';
  if (explicit === 'INFERRED_RECONCILIATION') return 'INFERRED_RECONCILIATION';
  const reason = String(rec.exit_reason ?? rec.exitReason ?? '').toUpperCase();
  const execState = String(rec.execution_state ?? '').toUpperCase();
  if (INFERRED_EXIT_REASONS.has(reason) || execState === 'CLOSED_BY_RECONCILIATION') {
    return 'INFERRED_RECONCILIATION';
  }
  if (
    typeof rec.actual_exit_fill_price === 'number' &&
    Number.isFinite(rec.actual_exit_fill_price) &&
    rec.actual_exit_fill_price > 0
  ) {
    return 'VERIFIED_EXCHANGE';
  }
  return 'UNVERIFIED_LEGACY';
}

function classifyFeeSource(rec: Record<string, any>): FeeSourceTag {
  const explicit = String(rec.fee_source ?? rec.feeSource ?? '').toUpperCase();
  if (explicit === 'ACTUAL_EXCHANGE') return 'ACTUAL_EXCHANGE';
  if (
    typeof rec.actual_exchange_fee_exit === 'number' &&
    Number.isFinite(rec.actual_exchange_fee_exit)
  ) {
    return 'ACTUAL_EXCHANGE';
  }
  return 'ESTIMATED';
}

function summarizeSegment(records: NormalizedConsolidatedTrade[]): SegmentAccuracySummary {
  const n = records.length;
  if (n === 0) {
    return {
      trades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      grossProfit: 0,
      totalFees: 0,
      fundingFee: 0,
      netProfit: 0,
      profitFactor: 0,
      avgWin: 0,
      avgLoss: 0,
      payoffRatio: 0,
      expectancy: 0,
      maxDrawdown: 0,
    };
  }
  const ordered = [...records].sort((a, b) => {
    const ta = a.timeClose ? new Date(a.timeClose).getTime() : 0;
    const tb = b.timeClose ? new Date(b.timeClose).getTime() : 0;
    return ta - tb;
  });

  let wins = 0;
  let losses = 0;
  let grossProfit = 0;
  let totalFees = 0;
  let fundingFee = 0;
  let netProfit = 0;
  let sumWins = 0;
  let sumLossesAbs = 0;
  let peak = 0;
  let eq = 0;
  let maxDd = 0;

  for (const r of ordered) {
    grossProfit += r.grossProfit;
    totalFees += r.totalFees;
    fundingFee += r.fundingFee;
    netProfit += r.profit;
    if (r.profit > 0) {
      wins++;
      sumWins += r.profit;
    } else {
      losses++;
      sumLossesAbs += Math.abs(r.profit);
    }
    eq += r.profit;
    if (eq > peak) peak = eq;
    const dd = peak - eq;
    if (dd > maxDd) maxDd = dd;
  }

  const avgWin = wins > 0 ? sumWins / wins : 0;
  const avgLoss = losses > 0 ? -(sumLossesAbs / losses) : 0;
  const payoffRatio = avgLoss < 0 && wins > 0 ? avgWin / Math.abs(avgLoss) : 0;
  const profitFactor = sumLossesAbs > 0 ? sumWins / sumLossesAbs : sumWins > 0 ? 999 : 0;

  return {
    trades: n,
    wins,
    losses,
    winRatePct: Number(((wins / n) * 100).toFixed(2)),
    grossProfit: Number(grossProfit.toFixed(2)),
    totalFees: Number(totalFees.toFixed(2)),
    fundingFee: Number(fundingFee.toFixed(2)),
    netProfit: Number(netProfit.toFixed(2)),
    profitFactor: Number(profitFactor.toFixed(2)),
    avgWin: Number(avgWin.toFixed(2)),
    avgLoss: Number(avgLoss.toFixed(2)),
    payoffRatio: Number(payoffRatio.toFixed(2)),
    expectancy: Number((netProfit / n).toFixed(2)),
    maxDrawdown: Number(maxDd.toFixed(2)),
  };
}

/**
 * Non-destructive, full-accuracy trade consolidation & audit report.
 * Never mutates raw historical logs; explicitly separates closed positions from orphan partials,
 * live vs paper, manual vs automated, verified vs inferred closes, actual vs estimated fees,
 * and flags legacy negative MFE/MAE anomalies while providing normalized non-negative MFE/MAE.
 */
export function analyzeTradeLogAccuracy(rawLogs: Array<Record<string, any>>): TradeAccuracyReport {
  const deduped = deduplicateRawTradeLogs(rawLogs);
  const partialsByParent = new Map<string, Array<Record<string, any>>>();
  const finalsById = new Map<string, Record<string, any>>();

  for (const row of deduped) {
    const id = getLogId(row);
    const parentId = extractParentTradeId(row);
    if (parentId) {
      const list = partialsByParent.get(parentId) || [];
      list.push(row);
      partialsByParent.set(parentId, list);
    } else {
      finalsById.set(id, row);
    }
  }

  const buildNormalized = (
    id: string,
    finalRow: Record<string, any> | null,
    partials: Array<Record<string, any>>,
    isOrphan: boolean
  ): NormalizedConsolidatedTrade => {
    const primary = finalRow || partials[0];
    const allRows = finalRow ? [...partials, finalRow] : [...partials];

    const profit = Number(allRows.reduce((s, r) => s + Number(r.profit || 0), 0).toFixed(4));
    const grossProfit = Number(
      allRows.reduce((s, r) => s + Number(r.gross_profit ?? r.grossProfit ?? r.profit ?? 0), 0).toFixed(4)
    );
    const totalFees = Number(
      allRows.reduce((s, r) => s + Number(r.total_fees ?? r.totalFees ?? 0), 0).toFixed(4)
    );
    const feeEntry = Number(
      allRows.reduce((s, r) => s + Number(r.fee_entry ?? r.feeEntry ?? 0), 0).toFixed(4)
    );
    const feeExit = Number(
      allRows.reduce((s, r) => s + Number(r.fee_exit ?? r.feeExit ?? 0), 0).toFixed(4)
    );
    const fundingFee = Number(
      allRows.reduce((s, r) => s + Number(r.funding_fee ?? r.fundingFee ?? 0), 0).toFixed(4)
    );
    const allocatedBalance = Number(
      allRows.reduce((s, r) => s + Number(r.allocated_balance ?? r.allocatedBalance ?? 0), 0).toFixed(2)
    );

    // Execution mode: prefer explicit flag on finalRow, else any row
    const modeRow = finalRow && (finalRow.is_simulation !== undefined) ? finalRow : allRows.find(r => r.is_simulation !== undefined) || primary;
    const executionMode = classifyExecutionMode(modeRow);
    const closeSource = classifyCloseSource(primary);
    const fillVerification = classifyFillVerification(primary, executionMode);
    const feeSource = allRows.some(r => classifyFeeSource(r) === 'ACTUAL_EXCHANGE') ? 'ACTUAL_EXCHANGE' : 'ESTIMATED';

    const rawMfeNum = primary.mfe !== undefined && primary.mfe !== null && Number.isFinite(Number(primary.mfe)) ? Number(primary.mfe) : null;
    const rawMaeNum = primary.mae !== undefined && primary.mae !== null && Number.isFinite(Number(primary.mae)) ? Number(primary.mae) : null;
    const hasAnomaly = (rawMfeNum !== null && rawMfeNum < 0) || (rawMaeNum !== null && rawMaeNum < 0);
    // Consistent documented convention: MFE >= 0, MAE >= 0 (anomalous legacy negatives clamped to 0 for safe aggregation while raw values stay visible)
    const mfeRNormalized = rawMfeNum !== null ? Number(Math.max(0, rawMfeNum).toFixed(4)) : null;
    const maeRNormalized = rawMaeNum !== null ? Number(Math.max(0, rawMaeNum).toFixed(4)) : null;

    const timeOpen = primary.time_open ?? primary.timeOpen ?? null;
    const timeClose = primary.time_close ?? primary.timeClose ?? primary.timestamp ?? null;
    let holdMinutes: number | null = null;
    if (timeOpen && timeClose) {
      const diff = (new Date(timeClose).getTime() - new Date(timeOpen).getTime()) / 60_000;
      if (Number.isFinite(diff) && diff >= 0) holdMinutes = Number(diff.toFixed(1));
    }

    const optNum = (v: any): number | null =>
      v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : null;

    return {
      id,
      symbol: String(primary.symbol || 'UNKNOWN'),
      direction: String(primary.direction || 'LONG').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG',
      strategy: String(primary.strategy || 'UNKNOWN'),
      executionMode,
      closeSource,
      fillVerification,
      feeSource,
      isOrphanPartial: isOrphan,
      partialCount: partials.length,
      exitReason: String(primary.exit_reason ?? primary.exitReason ?? (isOrphan ? 'ORPHAN_PARTIAL' : 'UNKNOWN')),
      manualCloseCategory: primary.manual_close_category ?? primary.manualCloseCategory ?? null,
      manualCloseReason: primary.manual_close_reason ?? primary.manualCloseReason ?? null,
      outcome: String(primary.outcome ?? (profit > 0 ? 'Win' : 'Loss')),
      macroColor: primary.macroColor ?? null,
      marketRegime: primary.market_regime ?? primary.regimeAtEntry ?? null,
      tradeQuality: primary.tradeQuality ?? null,
      leverage: Number(primary.leverage || 1),
      allocatedBalance,
      entryPrice: Number(primary.entry_price ?? primary.entryPrice ?? 0),
      closePrice: Number(primary.close_price ?? primary.closePrice ?? 0),
      profit,
      grossProfit,
      totalFees,
      feeEntry,
      feeExit,
      fundingFee,
      mfeRNormalized,
      maeRNormalized,
      rawMfe: rawMfeNum,
      rawMae: rawMaeNum,
      hasLegacyMfeMaeSignAnomaly: hasAnomaly,
      signalEntryPrice: optNum(primary.signal_entry_price),
      actualEntryFillPrice: optNum(primary.actual_entry_fill_price),
      signalExitPrice: optNum(primary.signal_exit_price),
      actualExitFillPrice: optNum(primary.actual_exit_fill_price),
      realizedEntrySlippageBps: optNum(primary.realized_entry_slippage_bps),
      realizedExitSlippageBps: optNum(primary.realized_exit_slippage_bps),
      binanceCoinswitchBasisBps: optNum(primary.binance_coinswitch_exit_basis_bps ?? primary.binance_coinswitch_entry_basis_bps),
      exchangeReconciledPnlInr: optNum(primary.exchange_reconciled_pnl_inr),
      timeOpen,
      timeClose,
      holdMinutes,
      currencySymbol: String(primary.currency_symbol || primary.currencySymbol || (executionMode === 'LIVE' ? '₹' : '$')),
    };
  };

  const closedPositions: NormalizedConsolidatedTrade[] = [];
  const orphanPartials: NormalizedConsolidatedTrade[] = [];

  for (const [id, finalRow] of finalsById.entries()) {
    const partials = partialsByParent.get(id) || [];
    closedPositions.push(buildNormalized(id, finalRow, partials, false));
  }

  for (const [parentId, partials] of partialsByParent.entries()) {
    if (!finalsById.has(parentId)) {
      orphanPartials.push(buildNormalized(parentId, null, partials, true));
    }
  }

  closedPositions.sort((a, b) => (b.timeClose ? new Date(b.timeClose).getTime() : 0) - (a.timeClose ? new Date(a.timeClose).getTime() : 0));
  orphanPartials.sort((a, b) => (b.timeClose ? new Date(b.timeClose).getTime() : 0) - (a.timeClose ? new Date(a.timeClose).getTime() : 0));

  const liveAll = closedPositions.filter(t => t.executionMode === 'LIVE');
  const liveAuto = liveAll.filter(t => t.closeSource === 'AUTOMATED');
  const liveAutoVerified = liveAuto.filter(t => t.fillVerification === 'VERIFIED_EXCHANGE');
  const liveAutoNonInferred = liveAuto.filter(t => t.fillVerification !== 'INFERRED_RECONCILIATION');
  const liveManual = liveAll.filter(t => t.closeSource === 'MANUAL');
  const paperAll = closedPositions.filter(t => t.executionMode === 'PAPER');
  const paperAuto = paperAll.filter(t => t.closeSource === 'AUTOMATED');
  const paperManual = paperAll.filter(t => t.closeSource === 'MANUAL');

  // Weekly Manual vs Automated P&L Comparison (LIVE preferred; falls back to ALL if no live trades)
  const weeklySource = liveAll.length > 0 ? liveAll : closedPositions;
  const weeklyManualVsAutoMode: 'LIVE' | 'ALL' = liveAll.length > 0 ? 'LIVE' : 'ALL';

  const getWeekStartUtc = (iso: string | null): { weekKey: string; weekLabel: string } => {
    const d = iso ? new Date(iso) : new Date(0);
    if (isNaN(d.getTime())) return { weekKey: '0000-00-00', weekLabel: 'Unknown Week' };
    const day = d.getUTCDay(); // 0=Sun..6=Sat
    const diffToMon = (day + 6) % 7;
    const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon));
    const sun = new Date(Date.UTC(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate() + 6));
    const yyyy = mon.getUTCFullYear();
    const mm = String(mon.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(mon.getUTCDate()).padStart(2, '0');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const label = `${months[mon.getUTCMonth()]} ${String(mon.getUTCDate()).padStart(2, '0')} – ${months[sun.getUTCMonth()]} ${String(sun.getUTCDate()).padStart(2, '0')}`;
    return { weekKey: `${yyyy}-${mm}-${dd}`, weekLabel: label };
  };

  const weekMap = new Map<string, { weekLabel: string; trades: NormalizedConsolidatedTrade[] }>();
  for (const t of weeklySource) {
    const { weekKey, weekLabel } = getWeekStartUtc(t.timeClose);
    const bucket = weekMap.get(weekKey) || { weekLabel, trades: [] };
    bucket.trades.push(t);
    weekMap.set(weekKey, bucket);
  }

  const weeklyManualVsAuto: WeeklyManualVsAutoRow[] = Array.from(weekMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0])) // Most recent week first
    .map(([weekKey, { weekLabel, trades }]) => {
      const manualTrades = trades.filter(t => t.closeSource === 'MANUAL');
      const autoTrades = trades.filter(t => t.closeSource === 'AUTOMATED');
      const manualSummary = summarizeSegment(manualTrades);
      const autoSummary = summarizeSegment(autoTrades);
      const reasonMap = new Map<string, { count: number; netProfit: number }>();
      for (const m of manualTrades) {
        const cat = m.manualCloseCategory || 'UNLOGGED';
        const cur = reasonMap.get(cat) || { count: 0, netProfit: 0 };
        cur.count += 1;
        cur.netProfit += m.profit;
        reasonMap.set(cat, cur);
      }
      const manualReasons = Array.from(reasonMap.entries())
        .map(([category, stats]) => ({
          category,
          label: category === 'UNLOGGED' ? 'Unlogged (legacy)' : formatManualCloseCategoryLabel(category),
          count: stats.count,
          netProfit: Number(stats.netProfit.toFixed(2)),
        }))
        .sort((a, b) => b.count - a.count);

      return {
        weekKey,
        weekLabel,
        manual: manualSummary,
        automated: autoSummary,
        combinedNetProfit: Number((manualSummary.netProfit + autoSummary.netProfit).toFixed(2)),
        deltaManualMinusAuto: Number((manualSummary.netProfit - autoSummary.netProfit).toFixed(2)),
        manualReasons,
      };
    });

  // Aggregated manual reason breakdown across weeklySource
  const reasonAggMap = new Map<string, { count: number; wins: number; losses: number; netProfit: number }>();
  for (const m of weeklySource.filter(t => t.closeSource === 'MANUAL')) {
    const cat = m.manualCloseCategory || 'UNLOGGED';
    const cur = reasonAggMap.get(cat) || { count: 0, wins: 0, losses: 0, netProfit: 0 };
    cur.count += 1;
    if (m.profit > 0) cur.wins += 1;
    else cur.losses += 1;
    cur.netProfit += m.profit;
    reasonAggMap.set(cat, cur);
  }
  const manualReasonSummary: ManualReasonSummaryItem[] = Array.from(reasonAggMap.entries())
    .map(([category, stats]) => ({
      category,
      label: category === 'UNLOGGED' ? 'Unlogged (legacy)' : formatManualCloseCategoryLabel(category),
      count: stats.count,
      wins: stats.wins,
      losses: stats.losses,
      netProfit: Number(stats.netProfit.toFixed(2)),
      avgPnl: Number((stats.count > 0 ? stats.netProfit / stats.count : 0).toFixed(2)),
    }))
    .sort((a, b) => b.netProfit - a.netProfit);

  // Longest observed losing streak & 100-automated-trade sample readiness tracker
  const computeMaxLosingStreak = (records: NormalizedConsolidatedTrade[]): number => {
    const asc = [...records].sort((a, b) => (a.timeClose ? new Date(a.timeClose).getTime() : 0) - (b.timeClose ? new Date(b.timeClose).getTime() : 0));
    let maxStreak = 0;
    let cur = 0;
    for (const r of asc) {
      if (r.profit <= 0) {
        cur += 1;
        if (cur > maxStreak) maxStreak = cur;
      } else {
        cur = 0;
      }
    }
    return maxStreak;
  };

  const targetAutomatedTrades = 100;
  const liveAllSummary = summarizeSegment(liveAll);
  const liveAutoSummary = summarizeSegment(liveAuto);
  const sampleBase = liveAll.length > 0 ? liveAll : closedPositions;
  const autoSampleBase = liveAll.length > 0 ? liveAuto : closedPositions.filter(t => t.closeSource === 'AUTOMATED');
  const refWR = Math.min(0.95, Math.max(0.05, (liveAll.length > 0 ? liveAllSummary.winRatePct : summarizeSegment(sampleBase).winRatePct) / 100));
  const lossProb = 1 - refWR;
  const expectedMaxLosingStreakAtCurrentWR = lossProb > 0 && lossProb < 1
    ? Math.max(1, Math.round(Math.log(Math.max(100, sampleBase.length)) / Math.log(1 / lossProb)))
    : 1;

  const automatedSampleProgress: AutomatedSampleProgress = {
    liveAutomatedTrades: autoSampleBase.length,
    targetAutomatedTrades,
    remainingTrades: Math.max(0, targetAutomatedTrades - autoSampleBase.length),
    progressPct: Number(Math.min(100, (autoSampleBase.length / targetAutomatedTrades) * 100).toFixed(1)),
    liveAllTrades: sampleBase.length,
    liveAllWinRatePct: liveAll.length > 0 ? liveAllSummary.winRatePct : summarizeSegment(sampleBase).winRatePct,
    liveAutomatedWinRatePct: liveAll.length > 0 ? liveAutoSummary.winRatePct : summarizeSegment(autoSampleBase).winRatePct,
    longestObservedLosingStreak: computeMaxLosingStreak(sampleBase),
    longestObservedAutoLosingStreak: computeMaxLosingStreak(autoSampleBase),
    expectedMaxLosingStreakAtCurrentWR,
    readyForVerdict: autoSampleBase.length >= targetAutomatedTrades,
  };

  return {
    rawRowCount: rawLogs.length,
    dedupedRowCount: deduped.length,
    closedPositions,
    orphanPartials,
    legacyMfeMaeAnomalyCount: closedPositions.filter(t => t.hasLegacyMfeMaeSignAnomaly).length,
    inferredReconciliationCount: closedPositions.filter(t => t.fillVerification === 'INFERRED_RECONCILIATION').length,
    actualFeeRecordCount: closedPositions.filter(t => t.feeSource === 'ACTUAL_EXCHANGE').length,
    estimatedFeeRecordCount: closedPositions.filter(t => t.feeSource === 'ESTIMATED').length,
    segments: {
      liveAll: liveAllSummary,
      liveAutomated: liveAutoSummary,
      liveAutomatedVerified: summarizeSegment(liveAutoVerified),
      liveAutomatedNonInferred: summarizeSegment(liveAutoNonInferred),
      liveManual: summarizeSegment(liveManual),
      paperAll: summarizeSegment(paperAll),
      paperAutomated: summarizeSegment(paperAuto),
      paperManual: summarizeSegment(paperManual),
    },
    weeklyManualVsAutoMode,
    weeklyManualVsAuto,
    manualReasonSummary,
    automatedSampleProgress,
    conventions: {
      mfe: 'Non-negative R multiple (>= 0) measuring maximum favorable price excursion from entry relative to initial 1R risk. Historical negative values are preserved in rawMfe, flagged via hasLegacyMfeMaeSignAnomaly, and clamped to 0 in mfeRNormalized.',
      mae: 'Non-negative R multiple (>= 0) measuring maximum adverse price excursion from entry relative to initial 1R risk. Historical negative values are preserved in rawMae, flagged via hasLegacyMfeMaeSignAnomaly, and clamped to 0 in maeRNormalized.',
      orphanPartials: 'Partial-exit child rows whose parent position has no final close record are segregated into orphanPartials and excluded from closedPositions performance aggregates.',
      fillVerification: 'Distinguishes VERIFIED_EXCHANGE (actual exchange fill captured), INFERRED_RECONCILIATION (EXCHANGE_SL/EXCHANGE_CLOSED estimated closes), SIMULATED (paper), and UNVERIFIED_LEGACY (pre-telemetry live closes).',
      feeSource: 'Distinguishes ACTUAL_EXCHANGE (matched to CoinSwitch execution/closed-pnl ledger) from ESTIMATED (formula-calculated fees).',
    },
  };
}

