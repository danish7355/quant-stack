/**
 * Realistic Transaction-Cost & Slippage Simulation Model (Phase 3A)
 *
 * Configurable cost model supporting:
 * - Exchange trading fees (maker / taker one-way %)
 * - Applicable taxes on brokerage (e.g. 18% India GST on CoinSwitch/CoinDCX)
 * - Asymmetric / symmetric entry and exit slippage (bps, always adverse)
 * - Funding payments aligned to 8-hour UTC settlement boundaries (00:00, 08:00, 16:00 UTC)
 *
 * NOTE: Does NOT hardcode a single "universal" fee assumption. Includes verified
 * CoinSwitch DMA observed scenarios (from /v5/execution/list & /v5/position/closed-pnl)
 * alongside configured V2 (0.05% + 18% GST = 0.118% RT) and conservative stress scenarios.
 */

export type OrderFillType = 'TAKER' | 'MAKER';
export type TradeDirection = 'LONG' | 'SHORT';

export interface CostModelConfig {
  label: string;
  /** One-way taker fee in percent of notional (e.g. 0.015 = 0.015%, 0.05 = 0.05%) */
  takerFeePct: number;
  /** One-way maker fee in percent of notional (e.g. 0.01 = 0.01%) */
  makerFeePct: number;
  /** Tax percentage applied on top of trading fees (e.g. 18 = 18% GST, 0 = none) */
  gstPct: number;
  /** Entry slippage in basis points (1 bps = 0.01%), always adverse to trader */
  entrySlippageBps: number;
  /** Exit slippage in basis points (1 bps = 0.01%), always adverse to trader */
  exitSlippageBps: number;
  /** Funding rate per 8h settlement in percent of notional (e.g. 0.01 = 0.01% per 8h) */
  fundingRatePer8hPct: number;
  /**
   * Funding direction mode:
   * - 'ADVERSE_CONSERVATIVE': assumes trader pays funding regardless of direction (stress test)
   * - 'SIGNED_POSITIVE_RATE': LONG pays positive funding rate, SHORT receives (standard crypto perp)
   */
  fundingMode: 'ADVERSE_CONSERVATIVE' | 'SIGNED_POSITIVE_RATE';
  entryOrderType: OrderFillType;
  exitOrderType: OrderFillType;
}

export const SLIPPAGE_SENSITIVITY_BPS = [5, 10, 15, 25] as const;

/**
 * Named configurable cost scenarios reflecting verified exchange observations & policy ceilings.
 *
 * Verification evidence from CoinSwitch DMA live account (2026-12-12, read-only reconciliation):
 * - /v5/execution/list (n=100: 88 trades + 12 funding): 100% taker (0 maker fills); chronological fee step-down:
 *     * 2026-12-06..12-08: 0.0350%/side (n=31)
 *     * 2026-12-08..12-10: 0.0170%/side (n=20)
 *     * 2026-12-10..12-12: 0.0150%/side (n=33, plus promo pairs 0.0125% & 0.0060%)
 *     * Pure trade weighted average: 0.02202%/side (0.04404% RT)
 * - /v5/position/closed-pnl (n=45): weighted avg 0.02472%/side (0.04944% RT), median 0.0350%/side;
 *     closedPnl = grossPnl - openFee - closeFee - netFunding (total residual -$0.0213 matching -$0.0161 funding)
 * - /v5/account/transaction-log (n=16): extraFees='' on 16/16 rows and change === cashFlow - fee + funding to 8 decimals
 *     -> 0% GST deducted inside the DMA USDT trading ledger (18% GST applies only if billed externally or on V2 INR).
 * - Slippage is NOT observable in DMA API responses; all slippage values (5/10/15/25 bps) are explicit assumptions.
 * - data/settings.json configured V2 schedule: 0.05% one-way + 18% GST = 0.118% round-trip
 * - CoinDcxSimulator default conservative schedule: 0.065% one-way + 18% GST = 0.1534% round-trip
 */
export const COST_SCENARIOS: Record<string, CostModelConfig> = {
  /** Verified CoinSwitch DMA current-tier USDT ledger fee (0.015% taker / 0.010% maker, 0% GST) + assumed 10 bps slip */
  COINSWITCH_DMA_CURRENT_RAW: {
    label: 'CoinSwitch DMA Current Raw (0.015% no GST, 10bps assumed slip)',
    takerFeePct: 0.015,
    makerFeePct: 0.01,
    gstPct: 0,
    entrySlippageBps: 10,
    exitSlippageBps: 10,
    fundingRatePer8hPct: 0.01,
    fundingMode: 'ADVERSE_CONSERVATIVE',
    entryOrderType: 'TAKER',
    exitOrderType: 'TAKER',
  },
  /** Verified CoinSwitch DMA 45-trade historical weighted avg (0.0247% taker, 0% GST) + assumed 10 bps slip */
  COINSWITCH_DMA_HISTORICAL_AVG: {
    label: 'CoinSwitch DMA Historical Avg (0.0247% no GST, 10bps assumed slip)',
    takerFeePct: 0.02472,
    makerFeePct: 0.01,
    gstPct: 0,
    entrySlippageBps: 10,
    exitSlippageBps: 10,
    fundingRatePer8hPct: 0.01,
    fundingMode: 'ADVERSE_CONSERVATIVE',
    entryOrderType: 'TAKER',
    exitOrderType: 'TAKER',
  },
  /** Verified CoinSwitch DMA observed modal rate (0.015%/side) + conservative 18% GST + 10 bps assumed slippage */
  COINSWITCH_DMA_OBSERVED: {
    label: 'CoinSwitch DMA Observed (0.015% + 18% GST, 10bps slip)',
    takerFeePct: 0.015,
    makerFeePct: 0.01,
    gstPct: 18,
    entrySlippageBps: 10,
    exitSlippageBps: 10,
    fundingRatePer8hPct: 0.01,
    fundingMode: 'ADVERSE_CONSERVATIVE',
    entryOrderType: 'TAKER',
    exitOrderType: 'TAKER',
  },
  /** Verified CoinSwitch DMA raw USDT ledger rate (0.015%/side, 0% GST, signed funding) + 10 bps assumed slippage */
  COINSWITCH_DMA_RAW: {
    label: 'CoinSwitch DMA Raw Ledger (0.015% no GST, 10bps slip)',
    takerFeePct: 0.015,
    makerFeePct: 0.01,
    gstPct: 0,
    entrySlippageBps: 10,
    exitSlippageBps: 10,
    fundingRatePer8hPct: 0.01,
    fundingMode: 'SIGNED_POSITIVE_RATE',
    entryOrderType: 'TAKER',
    exitOrderType: 'TAKER',
  },
  /** App configured V2 schedule (0.05%/side + 18% GST = 0.118% RT) + 10 bps slippage */
  COINSWITCH_CONFIGURED_V2: {
    label: 'CoinSwitch Configured V2 (0.05% + 18% GST = 0.118% RT, 10bps slip)',
    takerFeePct: 0.05,
    makerFeePct: 0.02,
    gstPct: 18,
    entrySlippageBps: 10,
    exitSlippageBps: 10,
    fundingRatePer8hPct: 0.01,
    fundingMode: 'ADVERSE_CONSERVATIVE',
    entryOrderType: 'TAKER',
    exitOrderType: 'TAKER',
  },
  /** Conservative worst-case fee schedule (0.065%/side + 18% GST = 0.1534% RT) + 15 bps slippage */
  COINSWITCH_CONSERVATIVE_STRESS: {
    label: 'CoinSwitch Conservative Stress (0.065% + 18% GST, 15bps slip)',
    takerFeePct: 0.065,
    makerFeePct: 0.024,
    gstPct: 18,
    entrySlippageBps: 15,
    exitSlippageBps: 15,
    fundingRatePer8hPct: 0.015,
    fundingMode: 'ADVERSE_CONSERVATIVE',
    entryOrderType: 'TAKER',
    exitOrderType: 'TAKER',
  },
};

export function resolveCostModel(override?: Partial<CostModelConfig>): CostModelConfig {
  return {
    ...COST_SCENARIOS.COINSWITCH_CONFIGURED_V2,
    ...(override || {}),
  };
}

export function withSlippageBps(base: CostModelConfig, slippageBps: number): CostModelConfig {
  return {
    ...base,
    label: `${base.label.replace(/\d+bps slip/i, `${slippageBps}bps slip`)}`,
    entrySlippageBps: slippageBps,
    exitSlippageBps: slippageBps,
  };
}

/**
 * Returns effective one-way fee as a decimal fraction of notional (e.g. 0.00059 for 0.05% + 18% GST).
 */
export function calcOneWayFeeFraction(cfg: CostModelConfig, fillType: OrderFillType = 'TAKER'): number {
  const basePct = fillType === 'MAKER' ? cfg.makerFeePct : cfg.takerFeePct;
  const gstMult = 1 + Math.max(0, cfg.gstPct) / 100;
  return Math.max(0, basePct / 100) * gstMult;
}

/**
 * Returns total round-trip fee in percent of notional (excluding slippage and funding).
 */
export function calcRoundTripFeePctFromModel(cfg: CostModelConfig): number {
  const entryF = calcOneWayFeeFraction(cfg, cfg.entryOrderType);
  const exitF = calcOneWayFeeFraction(cfg, cfg.exitOrderType);
  return (entryF + exitF) * 100;
}

/**
 * Returns total round-trip fee + round-trip slippage in percent of notional.
 */
export function calcRoundTripAllInCostPct(cfg: CostModelConfig): number {
  const feePct = calcRoundTripFeePctFromModel(cfg);
  const slipPct = (Math.max(0, cfg.entrySlippageBps) + Math.max(0, cfg.exitSlippageBps)) / 100;
  return feePct + slipPct;
}

/**
 * Applies adverse execution slippage to a raw market/trigger price.
 * - LONG ENTRY: pays MORE (price * (1 + bps/10000))
 * - LONG EXIT: receives LESS (price * (1 - bps/10000))
 * - SHORT ENTRY: sells LOWER (price * (1 - bps/10000))
 * - SHORT EXIT: buys back HIGHER (price * (1 + bps/10000))
 */
export function applyAdverseSlippage(
  price: number,
  direction: TradeDirection,
  leg: 'ENTRY' | 'EXIT',
  slippageBps: number
): number {
  if (!Number.isFinite(price) || price <= 0) return price;
  const bps = Math.max(0, Number(slippageBps || 0));
  if (bps === 0) return price;
  const frac = bps / 10_000;
  const isBuy = (direction === 'LONG' && leg === 'ENTRY') || (direction === 'SHORT' && leg === 'EXIT');
  return isBuy ? price * (1 + frac) : price * (1 - frac);
}

/**
 * Counts exact 8-hour UTC funding settlement boundaries (00:00, 08:00, 16:00 UTC)
 * strictly crossed while a position leg is open: entryTimeMs < boundary <= exitTimeMs.
 */
export function countFundingSettlements(entryTimeMs: number, exitTimeMs: number): number {
  if (!Number.isFinite(entryTimeMs) || !Number.isFinite(exitTimeMs) || exitTimeMs <= entryTimeMs) {
    return 0;
  }
  const EIGHT_HOURS_MS = 8 * 3_600_000;
  // Normalize timestamps if given in seconds
  const startMs = entryTimeMs < 1e11 ? entryTimeMs * 1000 : entryTimeMs;
  const endMs = exitTimeMs < 1e11 ? exitTimeMs * 1000 : exitTimeMs;
  const firstBoundary = Math.floor(startMs / EIGHT_HOURS_MS) * EIGHT_HOURS_MS + EIGHT_HOURS_MS;
  if (firstBoundary > endMs) return 0;
  return Math.floor((endMs - firstBoundary) / EIGHT_HOURS_MS) + 1;
}

export interface TradeExitLeg {
  /** Fraction of original position closed on this leg (sum of all legs === 1.0) */
  fraction: number;
  /** Raw trigger/market exit price BEFORE exit slippage */
  rawExitPrice: number;
  /** Fill price AFTER adverse exit slippage */
  fillExitPrice: number;
  exitTimeMs: number;
  exitBar: number;
  exitReason: string;
}

export interface TradeCostBreakdownR {
  /** Price-only gross R based on raw entry/exit prices (before slippage, fees, funding) */
  rawGrossPnlR: number;
  /** Gross R using slipped entry/exit fills (before fees & funding) */
  slippedGrossPnlR: number;
  /** Slippage cost expressed in R (always >= 0) */
  slippageCostR: number;
  /** Entry brokerage + tax expressed in R (always >= 0) */
  entryFeeR: number;
  /** Exit brokerage + tax across all legs expressed in R (always >= 0) */
  exitFeeR: number;
  /** Total brokerage + tax in R (entryFeeR + exitFeeR) */
  totalFeeR: number;
  /** Net funding cost in R (>0 = paid by trader, <0 = received by trader) */
  fundingCostR: number;
  /** Total execution drag in R (slippageCostR + totalFeeR + fundingCostR) */
  totalCostR: number;
  /** Final net P&L in R after ALL costs (rawGrossPnlR - totalCostR) */
  netPnlR: number;
  /** Round-trip fees (without slippage) as a fraction of 1R */
  feeShareOf1R: number;
  /** Number of 8h funding settlements crossed by final leg */
  fundingSettlements: number;
}

/**
 * Computes exact R-denominated gross P&L, slippage, brokerage+GST, funding, and net P&L
 * for any single-leg or multi-leg partial-exit trade.
 *
 * All R multiples are normalized against initialRisk = |rawEntryPrice - initialStopPrice|
 * so costs and slippage are accurately visible relative to the setup's planned 1R risk.
 */
export function computeTradeCostBreakdownR(params: {
  direction: TradeDirection;
  rawEntryPrice: number;
  fillEntryPrice: number;
  initialStopPrice: number;
  entryTimeMs: number;
  legs: TradeExitLeg[];
  costModel: CostModelConfig;
}): TradeCostBreakdownR {
  const { direction, rawEntryPrice, fillEntryPrice, initialStopPrice, entryTimeMs, legs, costModel } = params;
  const isLong = direction === 'LONG';
  const initialRisk = Math.abs(rawEntryPrice - initialStopPrice);

  if (!Number.isFinite(initialRisk) || initialRisk <= 0 || rawEntryPrice <= 0 || legs.length === 0) {
    return {
      rawGrossPnlR: 0,
      slippedGrossPnlR: 0,
      slippageCostR: 0,
      entryFeeR: 0,
      exitFeeR: 0,
      totalFeeR: 0,
      fundingCostR: 0,
      totalCostR: 0,
      netPnlR: 0,
      feeShareOf1R: 0,
      fundingSettlements: 0,
    };
  }

  const entryFeeFrac = calcOneWayFeeFraction(costModel, costModel.entryOrderType);
  const exitFeeFrac = calcOneWayFeeFraction(costModel, costModel.exitOrderType);
  const fundingRateFrac = Math.max(0, costModel.fundingRatePer8hPct) / 100;

  let rawGrossPnlR = 0;
  let slippedGrossPnlR = 0;
  let exitFeeR = 0;
  let fundingCostR = 0;
  let maxSettlements = 0;

  for (const leg of legs) {
    const frac = Math.max(0, Math.min(1, leg.fraction));
    if (frac <= 0) continue;

    const rawDelta = isLong ? (leg.rawExitPrice - rawEntryPrice) : (rawEntryPrice - leg.rawExitPrice);
    const slippedDelta = isLong ? (leg.fillExitPrice - fillEntryPrice) : (fillEntryPrice - leg.fillExitPrice);

    rawGrossPnlR += frac * (rawDelta / initialRisk);
    slippedGrossPnlR += frac * (slippedDelta / initialRisk);

    // Exit fee is proportional to exit notional = frac * fillExitPrice
    exitFeeR += frac * ((leg.fillExitPrice * exitFeeFrac) / initialRisk);

    // Funding accrues on remaining leg notional at each 8h UTC boundary crossed
    const settlements = countFundingSettlements(entryTimeMs, leg.exitTimeMs);
    if (settlements > maxSettlements) maxSettlements = settlements;
    if (settlements > 0 && fundingRateFrac > 0) {
      const signedFactor =
        costModel.fundingMode === 'ADVERSE_CONSERVATIVE'
          ? 1
          : (isLong ? 1 : -1);
      // Use midpoint notional approximation between entry and exit for funding base
      const avgPrice = (fillEntryPrice + leg.fillExitPrice) / 2;
      fundingCostR += signedFactor * frac * settlements * ((avgPrice * fundingRateFrac) / initialRisk);
    }
  }

  const entryFeeR = (fillEntryPrice * entryFeeFrac) / initialRisk;
  const totalFeeR = entryFeeR + exitFeeR;
  const slippageCostR = Math.max(0, rawGrossPnlR - slippedGrossPnlR);
  const totalCostR = slippageCostR + totalFeeR + fundingCostR;
  const netPnlR = slippedGrossPnlR - totalFeeR - fundingCostR;

  const stopDistPct = (initialRisk / rawEntryPrice) * 100;
  const feeShareOf1R = stopDistPct > 0 ? calcRoundTripFeePctFromModel(costModel) / stopDistPct : 0;

  return {
    rawGrossPnlR: Number(rawGrossPnlR.toFixed(6)),
    slippedGrossPnlR: Number(slippedGrossPnlR.toFixed(6)),
    slippageCostR: Number(slippageCostR.toFixed(6)),
    entryFeeR: Number(entryFeeR.toFixed(6)),
    exitFeeR: Number(exitFeeR.toFixed(6)),
    totalFeeR: Number(totalFeeR.toFixed(6)),
    fundingCostR: Number(fundingCostR.toFixed(6)),
    totalCostR: Number(totalCostR.toFixed(6)),
    netPnlR: Number(netPnlR.toFixed(6)),
    feeShareOf1R: Number(feeShareOf1R.toFixed(6)),
    fundingSettlements: maxSettlements,
  };
}
