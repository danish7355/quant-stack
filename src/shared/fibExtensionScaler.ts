/**
 * Automated Fibonacci Extension Scaling & Dynamic Profit Locking Engine
 * Shared across Backend Trading Engine (AutoTrader, OMS, PositionMonitor)
 * and Frontend Dashboard (SettingsPanel, ActiveTrades, TradeDetailDrawer, TradingChart).
 */

import { formatTpPrice } from './takeProfitResolver.js';

export type FibScalingAnchorMode = 'AUTO' | 'SWING_IMPULSE' | 'RISK_IMPULSE';
export type FibSlLockAction = 'NONE' | 'MOVE_TO_BE' | 'LOCK_PREV_FIB' | 'FULL_EXIT';

export interface FibScaleTierConfig {
  id: string;
  ratio: number;      // e.g. 1.272, 1.618, 2.618, 3.618
  closePct: number;   // % of ORIGINAL position quantity to close at this extension
  slAction: FibSlLockAction;
  enabled: boolean;
}

export interface FibScaleTierState extends FibScaleTierConfig {
  label: string;
  targetPrice: number;
  hit: boolean;
  hitAt?: string;
  executedPrice?: number;
  closedQty?: number;
  realizedPnl?: number;
}

export interface FibScalingPlan {
  enabled: boolean;
  anchorMode: FibScalingAnchorMode;
  resolvedAnchor: 'SWING_IMPULSE' | 'RISK_IMPULSE';
  swingHigh?: number;
  swingLow?: number;
  impulseRange: number;
  overrideTpPartials: boolean;
  autoLockStopLoss: boolean;
  slLockBufferPct: number;
  tiers: FibScaleTierState[];
}

export interface FibScalingSettingsSource {
  fibScalingEnabled?: boolean;
  fibScalingAnchorMode?: FibScalingAnchorMode;
  fibScalingOverrideTp?: boolean;
  fibAutoLockStopLoss?: boolean;
  fibSlLockBufferPct?: number;
  fibScaleTiers?: FibScaleTierConfig[];
  fibLookback?: number;
  takerFeePct?: number;
  gstPct?: number;
  slippageBps?: number;
}

export interface FibScalingEvaluationResult {
  triggeredTiers: FibScaleTierState[];
  shouldFullClose: boolean;
  closeQty: number;
  closeRatioOfRemaining: number;
  proposedNewSl: number | null;
  exitReason: string;
  updatedTiers: FibScaleTierState[];
}

export const DEFAULT_FIB_SCALE_TIERS: FibScaleTierConfig[] = [
  { id: 'fib_1272', ratio: 1.272, closePct: 25, slAction: 'MOVE_TO_BE', enabled: true },
  { id: 'fib_1618', ratio: 1.618, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
  { id: 'fib_2618', ratio: 2.618, closePct: 25, slAction: 'LOCK_PREV_FIB', enabled: true },
  { id: 'fib_3618', ratio: 3.618, closePct: 20, slAction: 'FULL_EXIT', enabled: true }
];

export const FIB_SCALING_PRESETS: Record<string, { label: string; desc: string; tiers: FibScaleTierConfig[] }> = {
  BALANCED: {
    label: 'Balanced (25 / 30 / 25 / 20)',
    desc: 'De-risks at 1.272, locks core gains at 1.618 & 2.618, exits runner at 3.618.',
    tiers: DEFAULT_FIB_SCALE_TIERS.map(t => ({ ...t }))
  },
  CONSERVATIVE: {
    label: 'Conservative (40 / 30 / 20 / 10)',
    desc: 'Front-loads 70% profit locking by the 1.618 golden extension.',
    tiers: [
      { id: 'fib_1272', ratio: 1.272, closePct: 40, slAction: 'MOVE_TO_BE', enabled: true },
      { id: 'fib_1618', ratio: 1.618, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
      { id: 'fib_2618', ratio: 2.618, closePct: 20, slAction: 'LOCK_PREV_FIB', enabled: true },
      { id: 'fib_3618', ratio: 3.618, closePct: 10, slAction: 'FULL_EXIT', enabled: true }
    ]
  },
  RUNNER_FOCUS: {
    label: 'Runner Focus (15 / 25 / 30 / 30)',
    desc: 'Keeps 60% size riding toward extended 2.618 and 4.236 trend extensions.',
    tiers: [
      { id: 'fib_1272', ratio: 1.272, closePct: 15, slAction: 'MOVE_TO_BE', enabled: true },
      { id: 'fib_1618', ratio: 1.618, closePct: 25, slAction: 'LOCK_PREV_FIB', enabled: true },
      { id: 'fib_2618', ratio: 2.618, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
      { id: 'fib_4236', ratio: 4.236, closePct: 30, slAction: 'FULL_EXIT', enabled: true }
    ]
  },
  SWING_RUNNER: {
    label: 'Swing Runner (1.618 / 2.272 / 3.0 / 4.0)',
    desc: 'Lets trades breathe past initial pullbacks; first partial + BE lock triggers at 1.618.',
    tiers: [
      { id: 'fib_1618', ratio: 1.618, closePct: 25, slAction: 'MOVE_TO_BE', enabled: true },
      { id: 'fib_2272', ratio: 2.272, closePct: 30, slAction: 'LOCK_PREV_FIB', enabled: true },
      { id: 'fib_3000', ratio: 3.0, closePct: 25, slAction: 'LOCK_PREV_FIB', enabled: true },
      { id: 'fib_4000', ratio: 4.0, closePct: 20, slAction: 'FULL_EXIT', enabled: true }
    ]
  }
};

export function sanitizeFibScaleTiers(raw?: any): FibScaleTierConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return DEFAULT_FIB_SCALE_TIERS.map(t => ({ ...t }));
  }

  const validActions = new Set<FibSlLockAction>(['NONE', 'MOVE_TO_BE', 'LOCK_PREV_FIB', 'FULL_EXIT']);
  const cleaned: FibScaleTierConfig[] = raw
    .map((item: any, idx: number) => {
      const ratio = Number(item?.ratio);
      const closePct = Number(item?.closePct);
      const slAction: FibSlLockAction = validActions.has(item?.slAction)
        ? item.slAction
        : idx === 0
          ? 'MOVE_TO_BE'
          : idx === raw.length - 1
            ? 'FULL_EXIT'
            : 'LOCK_PREV_FIB';
      return {
        id: typeof item?.id === 'string' && item.id.trim()
          ? item.id.trim()
          : `fib_${String(isFinite(ratio) ? ratio : 1.272).replace('.', '')}_${idx}`,
        ratio: isFinite(ratio) ? Math.max(0.5, Math.min(10, Number(ratio.toFixed(3)))) : DEFAULT_FIB_SCALE_TIERS[Math.min(idx, DEFAULT_FIB_SCALE_TIERS.length - 1)].ratio,
        closePct: isFinite(closePct) ? Math.max(0, Math.min(100, Math.round(closePct))) : 25,
        slAction,
        enabled: item?.enabled !== false
      };
    })
    .sort((a, b) => a.ratio - b.ratio);

  return cleaned.length > 0 ? cleaned : DEFAULT_FIB_SCALE_TIERS.map(t => ({ ...t }));
}

/**
 * Extracts swing high & low from an array of candles over a lookback window.
 */
export function extractFibSwingAnchors(
  klines: Array<{ high?: number; low?: number; h?: number; l?: number }>,
  lookback: number = 50
): { swingHigh: number; swingLow: number } | null {
  if (!Array.isArray(klines) || klines.length < 5) return null;
  const slice = klines.slice(-Math.max(10, lookback));
  let swingHigh = -Infinity;
  let swingLow = Infinity;
  for (const k of slice) {
    const h = Number(k.high ?? k.h ?? 0);
    const l = Number(k.low ?? k.l ?? 0);
    if (isFinite(h) && h > 0 && h > swingHigh) swingHigh = h;
    if (isFinite(l) && l > 0 && l < swingLow) swingLow = l;
  }
  if (!isFinite(swingHigh) || !isFinite(swingLow) || swingHigh <= swingLow) {
    return null;
  }
  return { swingHigh, swingLow };
}

/**
 * Builds an ordered, strictly in-profit Fibonacci Extension Scaling Plan for a position.
 */
export function buildFibScalingPlan(params: {
  entryPrice: number;
  direction: 'LONG' | 'SHORT';
  stopLossPrice: number;
  atr?: number;
  swingHigh?: number;
  swingLow?: number;
  settings?: FibScalingSettingsSource | null;
}): FibScalingPlan {
  const { entryPrice, direction, stopLossPrice, atr = 0, swingHigh, swingLow, settings } = params;
  const isLong = direction === 'LONG';
  const validEntry = Number(entryPrice) > 0 ? Number(entryPrice) : 1;

  const enabled = settings?.fibScalingEnabled !== false;
  const anchorMode: FibScalingAnchorMode =
    settings?.fibScalingAnchorMode === 'SWING_IMPULSE' || settings?.fibScalingAnchorMode === 'RISK_IMPULSE'
      ? settings.fibScalingAnchorMode
      : 'AUTO';
  const overrideTpPartials = settings?.fibScalingOverrideTp !== false;
  const autoLockStopLoss = settings?.fibAutoLockStopLoss !== false;
  const slLockBufferPct = Math.max(0, Math.min(1.0, Number(settings?.fibSlLockBufferPct ?? 0.05)));

  const tierConfigs = sanitizeFibScaleTiers(settings?.fibScaleTiers);

  const stopDist = stopLossPrice > 0 ? Math.abs(validEntry - stopLossPrice) : 0;
  const riskImpulse = stopDist > 0 && isFinite(stopDist)
    ? stopDist
    : atr > 0 && isFinite(atr)
      ? atr * 1.5
      : validEntry * 0.015;

  const hasValidSwing =
    typeof swingHigh === 'number' &&
    typeof swingLow === 'number' &&
    isFinite(swingHigh) &&
    isFinite(swingLow) &&
    swingHigh > swingLow;
  const swingRange = hasValidSwing ? (swingHigh! - swingLow!) : 0;

  // Evaluate whether swing impulse produces realistic in-profit levels
  const computeSwingTarget = (ratio: number): number => {
    if (!hasValidSwing) return 0;
    const raw = isLong
      ? swingLow! + swingRange * ratio
      : swingHigh! - swingRange * ratio;
    const minInProfit = isLong
      ? validEntry + riskImpulse * 0.4
      : validEntry - riskImpulse * 0.4;
    if (isLong) {
      return raw >= minInProfit ? raw : validEntry + swingRange * Math.max(0.272, ratio - 1);
    } else {
      const candidate = raw <= minInProfit ? raw : validEntry - swingRange * Math.max(0.272, ratio - 1);
      return candidate > 0 ? candidate : 0;
    }
  };

  let resolvedAnchor: 'SWING_IMPULSE' | 'RISK_IMPULSE' = 'RISK_IMPULSE';
  if (anchorMode === 'SWING_IMPULSE' && hasValidSwing) {
    resolvedAnchor = 'SWING_IMPULSE';
  } else if (anchorMode === 'AUTO' && hasValidSwing) {
    const firstEnabled = tierConfigs.find(t => t.enabled) || tierConfigs[0];
    const firstTarget = computeSwingTarget(firstEnabled.ratio);
    const firstDist = isLong ? firstTarget - validEntry : validEntry - firstTarget;
    // Use SWING_IMPULSE if first target falls within a healthy 0.5R to 6.0R distance
    if (firstTarget > 0 && firstDist >= riskImpulse * 0.5 && firstDist <= riskImpulse * 6.0) {
      resolvedAnchor = 'SWING_IMPULSE';
    }
  }

  const impulseRange = resolvedAnchor === 'SWING_IMPULSE' ? swingRange : riskImpulse;

  let prevPrice = validEntry;
  const minStep = Math.max(validEntry * 0.0005, riskImpulse * 0.15);

  const tiers: FibScaleTierState[] = tierConfigs.map((cfg) => {
    let rawTarget: number;
    if (resolvedAnchor === 'SWING_IMPULSE') {
      rawTarget = computeSwingTarget(cfg.ratio);
      if (rawTarget <= 0 || (isLong ? rawTarget <= prevPrice : rawTarget >= prevPrice)) {
        rawTarget = isLong
          ? Math.max(prevPrice + minStep, validEntry + riskImpulse * cfg.ratio)
          : Math.min(prevPrice - minStep, validEntry - riskImpulse * cfg.ratio);
      }
    } else {
      rawTarget = isLong
        ? validEntry + riskImpulse * cfg.ratio
        : validEntry - riskImpulse * cfg.ratio;
    }

    // Ensure strict monotonic progression in profit direction & positive price
    if (isLong) {
      rawTarget = Math.max(prevPrice + minStep, rawTarget);
    } else {
      rawTarget = Math.max(validEntry * 0.01, Math.min(prevPrice - minStep, rawTarget));
    }

    const targetPrice = formatTpPrice(rawTarget, validEntry);
    prevPrice = targetPrice;

    return {
      ...cfg,
      label: `Fib ${cfg.ratio}`,
      targetPrice,
      hit: false
    };
  });

  return {
    enabled,
    anchorMode,
    resolvedAnchor,
    swingHigh: hasValidSwing ? formatTpPrice(swingHigh!, validEntry) : undefined,
    swingLow: hasValidSwing ? formatTpPrice(swingLow!, validEntry) : undefined,
    impulseRange: formatTpPrice(impulseRange, validEntry),
    overrideTpPartials,
    autoLockStopLoss,
    slLockBufferPct,
    tiers
  };
}

/**
 * Evaluates live price against an open position's Fibonacci extension tiers.
 * Handles single-tier and multi-tier gap fills atomically, computes exact partial close quantity
 * relative to original position size, and computes dynamic profit-locking stop loss ratchets.
 */
export function evaluateFibScalingTrigger(
  pos: {
    direction: 'LONG' | 'SHORT';
    entry_price: number;
    sl: number;
    quantity: number;
    original_quantity?: number;
    fibScalingEnabled?: boolean;
    fibAutoLockStopLoss?: boolean;
    fibSlLockBufferPct?: number;
    fibScaleTiers?: FibScaleTierState[];
  },
  exitPrice: number,
  roundTripFeePct: number = 0.16
): FibScalingEvaluationResult | null {
  if (!pos.fibScalingEnabled || !Array.isArray(pos.fibScaleTiers) || pos.fibScaleTiers.length === 0) {
    return null;
  }
  if (!isFinite(exitPrice) || exitPrice <= 0 || !isFinite(pos.quantity) || pos.quantity <= 0) {
    return null;
  }

  const isLong = pos.direction === 'LONG';
  const enabledTiers = pos.fibScaleTiers
    .filter(t => t.enabled && t.targetPrice > 0)
    .sort((a, b) => a.ratio - b.ratio);

  if (enabledTiers.length === 0) return null;

  const triggeredTiers = enabledTiers.filter(t =>
    !t.hit && (isLong ? exitPrice >= t.targetPrice : exitPrice <= t.targetPrice)
  );

  if (triggeredTiers.length === 0) return null;

  const originalQty = pos.original_quantity && pos.original_quantity > 0
    ? pos.original_quantity
    : pos.quantity;

  const highestTriggered = triggeredTiers[triggeredTiers.length - 1];
  const triggeredIds = new Set(triggeredTiers.map(t => t.id));

  // Sum target close percentages across all newly crossed tiers (handles candle spikes cleanly)
  const combinedOriginalPct = triggeredTiers.reduce((sum, t) => sum + Math.max(0, t.closePct), 0);
  const targetCloseQty = originalQty * (combinedOriginalPct / 100);
  const closeQty = Math.min(pos.quantity, Math.max(0, targetCloseQty));
  const remainingAfterClose = Math.max(0, pos.quantity - closeQty);

  // Check if all enabled tiers are now hit or if remaining position is dust (<= 2% of original)
  const remainingUnhitTiers = enabledTiers.filter(t => !t.hit && !triggeredIds.has(t.id));
  const shouldFullClose =
    highestTriggered.slAction === 'FULL_EXIT' ||
    remainingAfterClose <= originalQty * 0.02 ||
    (remainingUnhitTiers.length === 0 && remainingAfterClose <= originalQty * 0.05);

  const closeRatioOfRemaining = shouldFullClose
    ? 1.0
    : Math.max(0.01, Math.min(1.0, closeQty / pos.quantity));

  // Dynamic Profit-Locking Stop Loss Ratchet
  let proposedNewSl: number | null = null;
  const autoLockSl = pos.fibAutoLockStopLoss !== false;

  if (!shouldFullClose && autoLockSl) {
    const effectiveFeePct = Math.max(roundTripFeePct, 0.16);
    const lockBufferPct = Math.max(0, Number(pos.fibSlLockBufferPct ?? 0.05));
    const beOffset = pos.entry_price * ((effectiveFeePct + lockBufferPct) / 100);
    const feeBufferedBe = isLong ? pos.entry_price + beOffset : pos.entry_price - beOffset;

    let candidateSl: number | null = null;

    if (highestTriggered.slAction === 'MOVE_TO_BE') {
      candidateSl = feeBufferedBe;
    } else if (highestTriggered.slAction === 'LOCK_PREV_FIB') {
      const highestIdx = enabledTiers.findIndex(t => t.id === highestTriggered.id);
      if (highestIdx > 0) {
        const prevTierPrice = enabledTiers[highestIdx - 1].targetPrice;
        const lockOffset = prevTierPrice * (lockBufferPct / 100);
        // Slightly inside previous Fib level to avoid tick noise while locking real profit
        candidateSl = isLong ? prevTierPrice - lockOffset : prevTierPrice + lockOffset;
      } else {
        candidateSl = feeBufferedBe;
      }
    }

    if (candidateSl !== null && isFinite(candidateSl) && candidateSl > 0) {
      // Never place SL past current exitPrice (leave at least 0.1% breathing room)
      const safetyFloor = isLong ? exitPrice * 0.999 : exitPrice * 1.001;
      const boundedCandidate = isLong
        ? Math.min(candidateSl, safetyFloor)
        : Math.max(candidateSl, safetyFloor);

      // Monotonic guarantee: SL can ONLY tighten in the profitable direction
      const currentSl = pos.sl || 0;
      const improvesSl = isLong
        ? boundedCandidate > currentSl
        : (currentSl <= 0 || boundedCandidate < currentSl);

      if (improvesSl) {
        proposedNewSl = formatTpPrice(boundedCandidate, pos.entry_price);
      }
    }
  }

  const nowIso = new Date().toISOString();
  const updatedTiers: FibScaleTierState[] = pos.fibScaleTiers.map(tier => {
    if (!triggeredIds.has(tier.id)) return tier;
    return {
      ...tier,
      hit: true,
      hitAt: nowIso,
      executedPrice: exitPrice
    };
  });

  const ratioTag = highestTriggered.ratio.toString();
  const exitReason = shouldFullClose
    ? `FIB_${ratioTag}_FULL`
    : triggeredTiers.length > 1
      ? `FIB_${ratioTag}_MULTI_PARTIAL`
      : `FIB_${ratioTag}_PARTIAL`;

  return {
    triggeredTiers,
    shouldFullClose,
    closeQty: shouldFullClose ? pos.quantity : closeQty,
    closeRatioOfRemaining,
    proposedNewSl,
    exitReason,
    updatedTiers
  };
}
