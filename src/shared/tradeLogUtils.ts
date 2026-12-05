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
