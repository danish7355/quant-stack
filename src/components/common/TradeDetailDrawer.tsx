import React from 'react';
import { X, TrendingUp, TrendingDown, Target, Shield, Clock, DollarSign, Layers, Activity, AlertCircle, ArrowUpRight, ArrowDownRight } from 'lucide-react';
import { Position, TradeLog, AppSettings } from '../../types';
import { formatPrice, formatISTDateTime, getCurrencySymbol } from '../../utils/format';

interface TradeDetailDrawerProps {
  trade: (Position | TradeLog) | null;
  isOpen: boolean;
  onClose: () => void;
  onClosePosition?: (id: string, details?: { category?: string; reason?: string }) => void;
  settings?: AppSettings;
}

export function TradeDetailDrawer({ trade, isOpen, onClose, onClosePosition, settings }: TradeDetailDrawerProps) {
  if (!isOpen || !trade) return null;

  const currSymbol = getCurrencySymbol(settings);
  const isPosition = 'unrealizedPnl' in trade;
  const isLong = trade.direction === 'LONG';
  const pnl = isPosition ? (trade as Position).unrealizedPnl : (trade as TradeLog).profit;
  const pnlPct = isPosition 
    ? ((trade as Position).allocatedBalance > 0 ? ((trade as Position).unrealizedPnl / (trade as Position).allocatedBalance) * 100 : 0)
    : ((trade as TradeLog).pctReturn ?? 0);
  const isProfitable = pnl >= 0;

  const entryPrice = trade.entryPrice;
  const currentOrExitPrice = isPosition ? (trade as Position).currentPrice : (trade as TradeLog).closePrice;
  const sl = isPosition ? (trade as Position).sl : (trade as any).stopLoss || (trade as any).sl;
  const tp1 = isPosition ? (trade as Position).tp1 : (trade as any).takeProfit || (trade as any).tp1;
  const tp2 = isPosition ? (trade as Position).tp2 : undefined;
  const tp3 = isPosition ? (trade as Position).tp3 : undefined;
  const strategy = (trade as any).strategy || 'Standard';
  const marketRegime = (trade as any).marketRegime || 'Normal';

  // Risk & Reward calculation
  const riskAmount = sl ? Math.abs(entryPrice - sl) : 0;
  const targetDistance = tp1 ? Math.abs(tp1 - entryPrice) : 0;
  const calculatedRR = riskAmount > 0 && targetDistance > 0 ? (targetDistance / riskAmount).toFixed(1) : (trade as any).structuralRR?.toFixed(1) || '—';

  return (
    <div className="fixed inset-0 z-50 overflow-hidden flex justify-end">
      {/* Backdrop */}
      <div 
        className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity" 
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Drawer Container */}
      <div className="relative w-full max-w-md bg-[#121721] border-l border-[#232B3B] h-full shadow-2xl flex flex-col z-10 overflow-hidden">
        
        {/* Header */}
        <div className="p-4 border-b border-[#232B3B] bg-[#0E131C] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-xs ${
              isLong ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30' : 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
            }`}>
              {isLong ? <ArrowUpRight size={16} /> : <ArrowDownRight size={16} />}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-gray-100">{trade.symbol}</h3>
                <span className={`text-[11px] font-bold px-1.5 py-0.2 rounded ${
                  isLong ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                }`}>
                  {trade.direction}
                </span>
                <span className="text-[10px] text-gray-400">
                  {trade.leverage ? `${trade.leverage}x` : '1x'}
                </span>
              </div>
              <p className="text-[11px] text-gray-400 mt-0.5">
                {isPosition ? 'Active Open Position' : `Closed Trade · ${(trade as TradeLog).exitReason || (trade as TradeLog).outcome || 'CLOSED'}`}
              </p>
            </div>
          </div>

          <button 
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-200 hover:bg-[#1A202E] transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          
          {/* P&L Highlight Box */}
          <div className={`p-4 rounded-xl border ${
            isProfitable 
              ? 'bg-emerald-500/10 border-emerald-500/20' 
              : 'bg-rose-500/10 border-rose-500/20'
          }`}>
            <div className="text-[10px] uppercase font-semibold tracking-wider text-gray-400">
              {isPosition ? 'Unrealized P&L' : 'Net Realized P&L'}
            </div>
            <div className="flex items-baseline justify-between mt-1">
              <span className={`text-2xl font-bold font-mono tabular-nums ${isProfitable ? 'text-emerald-400' : 'text-rose-400'}`}>
                {isProfitable ? '+' : '-'}{currSymbol}{Math.abs(pnl).toFixed(2)}
              </span>
              <span className={`text-sm font-semibold font-mono tabular-nums ${isProfitable ? 'text-emerald-400' : 'text-rose-400'}`}>
                {isProfitable ? '+' : ''}{pnlPct.toFixed(2)}%
              </span>
            </div>
            {!isPosition && (typeof (trade as TradeLog).totalFees === 'number' || typeof (trade as TradeLog).grossProfit === 'number') && (() => {
              const tLog = trade as TradeLog;
              const grossVal = Number(tLog.grossProfit ?? pnl);
              const totalFeesVal = Number(tLog.totalFees ?? 0);
              const hasBreakdown = typeof tLog.feeEntry === 'number' || typeof tLog.feeExit === 'number';
              return (
                <div className="mt-2 pt-2 border-t border-white/10 space-y-1 text-[11px] font-mono text-gray-300">
                  <div className="flex items-center justify-between">
                    <span>
                      Gross: {grossVal >= 0 ? '+' : '-'}{currSymbol}{Math.abs(grossVal).toFixed(2)}
                    </span>
                    <span className={totalFeesVal >= 0 ? 'text-amber-300' : 'text-emerald-300'}>
                      {totalFeesVal >= 0
                        ? `Fees: -${currSymbol}${totalFeesVal.toFixed(2)}`
                        : `Net Rebate: +${currSymbol}${Math.abs(totalFeesVal).toFixed(2)}`}
                    </span>
                  </div>
                  {hasBreakdown && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-gray-400">
                      <span>Entry (incl. GST): -{currSymbol}{Math.abs(Number(tLog.feeEntry ?? 0)).toFixed(2)}</span>
                      <span>Exit (incl. GST): -{currSymbol}{Math.abs(Number(tLog.feeExit ?? 0)).toFixed(2)}</span>
                      {typeof tLog.fundingFee === 'number' && Math.abs(tLog.fundingFee) >= 0.01 && (
                        <span className={tLog.fundingFee > 0 ? 'text-amber-300/90' : 'text-emerald-300/90'}>
                          Funding: {tLog.fundingFee > 0 ? `-${currSymbol}${tLog.fundingFee.toFixed(2)}` : `+${currSymbol}${Math.abs(tLog.fundingFee).toFixed(2)}`}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>

          {/* Pricing Grid */}
          <div className="bg-[#0B0E14] border border-[#232B3B] rounded-xl p-3.5 space-y-2.5 text-xs">
            <div className="text-[10px] uppercase font-bold text-gray-400 tracking-wider">
              Execution Coordinates
            </div>

            <div className="flex justify-between py-1 border-b border-[#1E2638]">
              <span className="text-gray-400">Entry Price</span>
              <span className="font-mono text-gray-200 font-semibold">${formatPrice(entryPrice)}</span>
            </div>

            <div className="flex justify-between py-1 border-b border-[#1E2638]">
              <span className="text-gray-400">{isPosition ? 'Current Mark' : 'Exit Price'}</span>
              <span className="font-mono text-gray-200 font-semibold">${formatPrice(currentOrExitPrice)}</span>
            </div>

            {sl && (
              <div className="flex justify-between py-1 border-b border-[#1E2638]">
                <span className="text-rose-400/90 flex items-center gap-1">
                  <Shield size={12} /> Stop Loss
                </span>
                <span className="font-mono text-rose-300 font-semibold">${formatPrice(sl)}</span>
              </div>
            )}

            {tp1 && (
              <div className="flex justify-between py-1 border-b border-[#1E2638]">
                <span className="text-emerald-400/90 flex items-center gap-1">
                  <Target size={12} /> TP1 (De-Risk) {(trade as any).tp1ClosePct ? `[${(trade as any).tp1ClosePct}%]` : ''}
                </span>
                <span className="font-mono text-emerald-300 font-semibold">${formatPrice(tp1)}</span>
              </div>
            )}

            {tp2 && (
              <div className="flex justify-between py-1 border-b border-[#1E2638]">
                <span className="text-cyan-400/90 flex items-center gap-1">
                  <Target size={12} /> TP2 (Structural) {(trade as any).tp2ClosePct ? `[${(trade as any).tp2ClosePct}%]` : ''}
                </span>
                <span className="font-mono text-cyan-300 font-semibold">${formatPrice(tp2)}</span>
              </div>
            )}

            {tp3 && (
              <div className="flex justify-between py-1 border-b border-[#1E2638]">
                <span className="text-purple-400/90 flex items-center gap-1">
                  <Target size={12} /> TP3 (Runner) {(trade as any).tp3ClosePct ? `[${(trade as any).tp3ClosePct}%]` : ''}
                </span>
                <span className="font-mono text-purple-300 font-semibold">${formatPrice(tp3)}</span>
              </div>
            )}

            {((trade as any).tpSource || (trade as any).tpMode) && (
              <div className="flex justify-between py-1 border-b border-[#1E2638] text-[11px]">
                <span className="text-gray-400">TP Architecture</span>
                <span className="font-mono text-gray-300">
                  {(trade as any).tpSource || 'CENTRALISED'} · {(trade as any).tpMode || 'R_MULTIPLE'}
                </span>
              </div>
            )}

            {(trade as any).moveToBeAfterTp1 !== undefined && (
              <div className="flex justify-between py-1 border-b border-[#1E2638] text-[11px]">
                <span className="text-gray-400">Breakeven at TP1</span>
                <span className={`font-mono font-semibold ${(trade as any).moveToBeAfterTp1 !== false ? 'text-emerald-400' : 'text-gray-500'}`}>
                  {(trade as any).moveToBeAfterTp1 !== false ? 'ENABLED (Move SL to Entry)' : 'DISABLED'}
                </span>
              </div>
            )}

            <div className="flex justify-between pt-1">
              <span className="text-gray-400">Target Risk/Reward</span>
              <span className="font-mono text-sky-400 font-bold">{calculatedRR !== '—' ? `1:${calculatedRR}` : '1:3.0+'}</span>
            </div>
          </div>

          {/* Fibonacci Extension Scaling Schedule */}
          {(trade as any).fibScalingEnabled && Array.isArray((trade as any).fibScaleTiers) && (trade as any).fibScaleTiers.length > 0 && (
            <div className="bg-[#0B0E14] border border-amber-500/30 rounded-xl p-3.5 space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase font-bold text-amber-300 tracking-wider">
                  Fibonacci Extension Auto-Scaling
                </span>
                <span className="text-[10px] font-mono text-gray-400">
                  {(trade as any).fibResolvedAnchor || 'AUTO'} · {(trade as any).sizeRemainingPct ?? 100}% Open
                </span>
              </div>
              {Number((trade as any).realizedPnl || 0) !== 0 && (
                <div className="flex justify-between py-1 px-2 rounded bg-emerald-500/10 border border-emerald-500/20 text-[11px] font-mono">
                  <span className="text-emerald-300">Locked Partial Profit</span>
                  <span className="font-bold text-emerald-400">
                    {Number((trade as any).realizedPnl) >= 0 ? '+' : ''}{currSymbol}{Number((trade as any).realizedPnl).toFixed(2)}
                  </span>
                </div>
              )}
              <div className="space-y-1.5">
                {(trade as any).fibScaleTiers.filter((t: any) => t.enabled).map((tier: any) => (
                  <div
                    key={tier.id}
                    className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg border font-mono text-[11px] ${
                      tier.hit
                        ? 'bg-emerald-950/30 border-emerald-500/35 text-emerald-300'
                        : 'bg-[#121721] border-[#1E2638] text-gray-300'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className={`font-bold ${tier.hit ? 'text-emerald-400' : 'text-amber-300'}`}>
                        {tier.hit ? '✓' : '○'} Fib {tier.ratio}
                      </span>
                      <span className="text-[10px] text-gray-400">-{tier.closePct}%</span>
                    </div>
                    <div className="text-right">
                      <div className="font-bold">${formatPrice(tier.targetPrice)}</div>
                      <div className="text-[9px] text-gray-400">
                        {tier.hit
                          ? (tier.realizedPnl !== undefined ? `Locked ${tier.realizedPnl >= 0 ? '+' : ''}${currSymbol}${Number(tier.realizedPnl).toFixed(2)}` : 'Executed')
                          : tier.slAction === 'MOVE_TO_BE'
                            ? 'SL → BE'
                            : tier.slAction === 'LOCK_PREV_FIB'
                              ? 'SL → Prev Fib'
                              : tier.slAction === 'FULL_EXIT'
                                ? 'Full Exit'
                                : 'Hold SL'}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Sizing & Capital */}
          <div className="bg-[#0B0E14] border border-[#232B3B] rounded-xl p-3.5 space-y-2.5 text-xs">
            <div className="text-[10px] uppercase font-bold text-gray-400 tracking-wider">
              Position Sizing & Risk
            </div>

            <div className="flex justify-between py-1 border-b border-[#1E2638]">
              <span className="text-gray-400">Position Margin</span>
              <span className="font-mono text-gray-200">{currSymbol}{(trade as any).allocatedBalance ? (trade as any).allocatedBalance.toFixed(2) : '—'}</span>
            </div>

            <div className="flex justify-between py-1 border-b border-[#1E2638]">
              <span className="text-gray-400">Quantity</span>
              <span className="font-mono text-gray-200">{(trade as any).quantity ? (trade as any).quantity.toFixed(4) : '—'} {trade.symbol.replace('USDT', '')}</span>
            </div>

            {isPosition && (trade as any).liquidationPrice && (
              <div className="flex justify-between py-1 border-b border-[#1E2638]">
                <span className="text-amber-400 flex items-center gap-1">
                  <AlertCircle size={12} /> Est. Liquidation
                </span>
                <span className="font-mono text-amber-300 font-semibold">${formatPrice((trade as any).liquidationPrice!)}</span>
              </div>
            )}

            <div className="flex justify-between pt-1">
              <span className="text-gray-400">Effective Leverage</span>
              <span className="font-mono text-gray-200">{trade.leverage ? `${trade.leverage}x isolated` : '1x cross'}</span>
            </div>
          </div>

          {/* Strategy & Market Context */}
          <div className="bg-[#0B0E14] border border-[#232B3B] rounded-xl p-3.5 space-y-2.5 text-xs">
            <div className="text-[10px] uppercase font-bold text-gray-400 tracking-wider">
              Strategy & Market Context
            </div>

            <div className="flex justify-between py-1 border-b border-[#1E2638]">
              <span className="text-gray-400">Detection Strategy</span>
              <span className="font-medium text-gray-200">{strategy.replace(/_/g, ' ')}</span>
            </div>

            <div className="flex justify-between py-1 border-b border-[#1E2638]">
              <span className="text-gray-400">Market Regime</span>
              <span className="font-medium text-gray-200">{marketRegime}</span>
            </div>

            <div className="flex justify-between pt-1">
              <span className="text-gray-400">Entry Timestamp</span>
              <span className="font-mono text-gray-300 text-[11px]">{trade.timeOpen ? formatISTDateTime(trade.timeOpen) : (trade as any).timestampMs ? formatISTDateTime((trade as any).timestampMs) : '—'}</span>
            </div>

            {!isPosition && (trade as TradeLog).timeClose && (
              <div className="flex justify-between pt-1 border-t border-[#1E2638]">
                <span className="text-gray-400">Exit Timestamp</span>
                <span className="font-mono text-gray-300 text-[11px]">{formatISTDateTime((trade as TradeLog).timeClose)}</span>
              </div>
            )}

            {!isPosition && ((trade as TradeLog).manualCloseReason || (trade as TradeLog).manualCloseCategory) && (
              <div className="pt-2 border-t border-[#1E2638] space-y-1">
                <span className="text-amber-300 text-[10px] uppercase font-bold tracking-wider block">
                  Logged Manual Exit Reason
                </span>
                <p className="text-gray-200 text-xs leading-relaxed">
                  {(trade as TradeLog).manualCloseReason || (trade as TradeLog).manualCloseCategory}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions */}
        {isPosition && onClosePosition && (
          <div className="p-4 border-t border-[#232B3B] bg-[#0E131C]">
            <button
              onClick={() => {
                onClosePosition(trade.id);
                onClose();
              }}
              className="w-full py-2.5 px-4 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 text-xs font-bold transition-colors flex items-center justify-center gap-2 cursor-pointer"
            >
              Emergency Close Position
            </button>
          </div>
        )}

      </div>
    </div>
  );
}
