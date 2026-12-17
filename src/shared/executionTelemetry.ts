/**
 * Phase 3A Deliverable 5: Strictly Logging-Only Execution-Cost Telemetry Helpers
 *
 * Pure utility functions for computing realized slippage (bps), Binance vs exchange
 * price basis (bps), and exchange-reconciled fee/PnL telemetry fields.
 *
 * IMPORTANT: These helpers ONLY compute diagnostic metadata for logging/reporting.
 * They MUST NEVER influence order sizing, leverage, SL/TP placement, or exit decisions.
 */

export type Direction = 'LONG' | 'SHORT';

export interface EntryTelemetryInput {
  direction: Direction;
  signalEntryPrice: number;
  binanceRefPrice: number | null;
  actualFillPrice: number | null;
  actualEntryFeeUsdt?: number | null;
  actualEntryFeeRate?: number | null;
  usdtToInrRate?: number;
  isInr?: boolean;
}

export interface EntryTelemetryFields {
  signal_entry_price: number;
  binance_entry_ref_price: number | null;
  actual_entry_fill_price: number | null;
  realized_entry_slippage_bps: number | null;
  binance_coinswitch_entry_basis_bps: number | null;
  actual_exchange_fee_entry: number | null;
  actual_exchange_fee_rate_entry: number | null;
}

export interface CloseTelemetryInput {
  direction: Direction;
  signalExitPrice: number;
  binanceExitRefPrice: number | null;
  actualExitFillPrice: number | null;
  actualEntryFillPrice?: number | null;
  actualEntryFeeUsdt?: number | null;
  actualExitFeeUsdt?: number | null;
  actualFundingUsdt?: number | null;
  exchangeClosedPnlUsdt?: number | null;
  usdtToInrRate?: number;
  isInr?: boolean;
  isLive: boolean;
  isReconciliationClose: boolean;
}

export interface CloseTelemetryFields {
  signal_exit_price: number;
  binance_exit_ref_price: number | null;
  actual_exit_fill_price: number | null;
  realized_exit_slippage_bps: number | null;
  binance_coinswitch_exit_basis_bps: number | null;
  actual_exchange_fee_entry: number | null;
  actual_exchange_fee_exit: number | null;
  actual_exchange_funding: number | null;
  exchange_reconciled_pnl_usdt: number | null;
  exchange_reconciled_pnl_inr: number | null;
  fee_source: 'ACTUAL_EXCHANGE' | 'ESTIMATED';
  fill_verification: 'VERIFIED_EXCHANGE' | 'INFERRED_RECONCILIATION' | 'SIMULATED' | 'UNVERIFIED_LEGACY';
}

function finitePositive(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Computes adverse slippage in basis points (bps).
 * Convention: POSITIVE = worse fill than signal price (cost); NEGATIVE = price improvement.
 * - LONG ENTRY:  ((actual - signal) / signal) * 10000
 * - SHORT ENTRY: ((signal - actual) / signal) * 10000
 * - LONG EXIT:   ((signal - actual) / signal) * 10000
 * - SHORT EXIT:  ((actual - signal) / signal) * 10000
 */
export function computeAdverseSlippageBps(
  direction: Direction,
  leg: 'ENTRY' | 'EXIT',
  signalPrice: number | null | undefined,
  actualFillPrice: number | null | undefined
): number | null {
  const sig = finitePositive(signalPrice);
  const act = finitePositive(actualFillPrice);
  if (sig === null || act === null) return null;

  const isBuy = (direction === 'LONG' && leg === 'ENTRY') || (direction === 'SHORT' && leg === 'EXIT');
  const bps = isBuy ? ((act - sig) / sig) * 10_000 : ((sig - act) / sig) * 10_000;
  return Number(bps.toFixed(2));
}

/**
 * Computes basis difference in bps between CoinSwitch/execution exchange fill price and Binance reference price.
 * Positive = exchange price traded above Binance reference; negative = below Binance reference.
 */
export function computeBasisBps(
  binanceRefPrice: number | null | undefined,
  exchangeFillPrice: number | null | undefined
): number | null {
  const b = finitePositive(binanceRefPrice);
  const e = finitePositive(exchangeFillPrice);
  if (b === null || e === null) return null;
  return Number((((e - b) / b) * 10_000).toFixed(2));
}

export function buildEntryTelemetryFields(input: EntryTelemetryInput): EntryTelemetryFields {
  const sig = finitePositive(input.signalEntryPrice) ?? 0;
  const binRef = finitePositive(input.binanceRefPrice);
  const fill = finitePositive(input.actualFillPrice);
  const rate = finitePositive(input.usdtToInrRate) ?? 1;
  const feeUsdt = finiteOrNull(input.actualEntryFeeUsdt);
  const feeConverted = feeUsdt !== null ? Number((input.isInr ? feeUsdt * rate : feeUsdt).toFixed(4)) : null;

  return {
    signal_entry_price: sig,
    binance_entry_ref_price: binRef,
    actual_entry_fill_price: fill,
    realized_entry_slippage_bps: computeAdverseSlippageBps(input.direction, 'ENTRY', sig, fill),
    binance_coinswitch_entry_basis_bps: computeBasisBps(binRef, fill),
    actual_exchange_fee_entry: feeConverted,
    actual_exchange_fee_rate_entry: finiteOrNull(input.actualEntryFeeRate),
  };
}

export function buildCloseTelemetryFields(input: CloseTelemetryInput): CloseTelemetryFields {
  const sigExit = finitePositive(input.signalExitPrice) ?? 0;
  const binExit = finitePositive(input.binanceExitRefPrice);
  const fillExit = finitePositive(input.actualExitFillPrice);
  const rate = finitePositive(input.usdtToInrRate) ?? 1;

  const entryFeeUsdt = finiteOrNull(input.actualEntryFeeUsdt);
  const exitFeeUsdt = finiteOrNull(input.actualExitFeeUsdt);
  const fundingUsdt = finiteOrNull(input.actualFundingUsdt);
  const closedPnlUsdt = finiteOrNull(input.exchangeClosedPnlUsdt);

  const scale = input.isInr ? rate : 1;
  const actualEntryFee = entryFeeUsdt !== null ? Number((entryFeeUsdt * scale).toFixed(4)) : null;
  const actualExitFee = exitFeeUsdt !== null ? Number((exitFeeUsdt * scale).toFixed(4)) : null;
  const actualFunding = fundingUsdt !== null ? Number((fundingUsdt * scale).toFixed(4)) : null;
  const reconciledPnlInr = closedPnlUsdt !== null ? Number((closedPnlUsdt * rate).toFixed(2)) : null;

  const hasActualFee = actualExitFee !== null || actualEntryFee !== null;
  let fillVerification: CloseTelemetryFields['fill_verification'];
  if (!input.isLive) {
    fillVerification = 'SIMULATED';
  } else if (fillExit !== null) {
    fillVerification = 'VERIFIED_EXCHANGE';
  } else if (input.isReconciliationClose) {
    fillVerification = 'INFERRED_RECONCILIATION';
  } else {
    fillVerification = 'UNVERIFIED_LEGACY';
  }

  return {
    signal_exit_price: sigExit,
    binance_exit_ref_price: binExit,
    actual_exit_fill_price: fillExit,
    realized_exit_slippage_bps: computeAdverseSlippageBps(input.direction, 'EXIT', sigExit, fillExit),
    binance_coinswitch_exit_basis_bps: computeBasisBps(binExit, fillExit),
    actual_exchange_fee_entry: actualEntryFee,
    actual_exchange_fee_exit: actualExitFee,
    actual_exchange_funding: actualFunding,
    exchange_reconciled_pnl_usdt: closedPnlUsdt !== null ? Number(closedPnlUsdt.toFixed(6)) : null,
    exchange_reconciled_pnl_inr: reconciledPnlInr,
    fee_source: input.isLive && hasActualFee ? 'ACTUAL_EXCHANGE' : 'ESTIMATED',
    fill_verification: fillVerification,
  };
}
