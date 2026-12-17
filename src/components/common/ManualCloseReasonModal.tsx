import React, { useState, useEffect } from 'react';
import { X, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Position, ManualClosePayload } from '../../types';
import { MANUAL_CLOSE_REASON_PRESETS } from '../../shared/tradeLogUtils';
import { formatPrice } from '../../utils/format';

interface ManualCloseReasonModalProps {
  position: Position | null;
  isOpen: boolean;
  currencySymbol?: string;
  onCancel: () => void;
  onConfirm: (payload: ManualClosePayload) => void;
}

export function ManualCloseReasonModal({
  position,
  isOpen,
  currencySymbol = '₹',
  onCancel,
  onConfirm,
}: ManualCloseReasonModalProps) {
  const [selectedCategory, setSelectedCategory] = useState<string>('PROFIT_LOCK_1_5R');
  const [customNote, setCustomNote] = useState<string>('');

  useEffect(() => {
    if (isOpen && position) {
      // Pre-select the most relevant preset based on open P&L
      setSelectedCategory(position.unrealizedPnl >= 0 ? 'PROFIT_LOCK_1_5R' : 'EARLY_INVALIDATION');
      setCustomNote('');
    }
  }, [isOpen, position?.id]);

  if (!isOpen || !position) return null;

  const isProfitable = position.unrealizedPnl >= 0;
  const riskDist = position.sl ? Math.abs(position.entryPrice - position.sl) : 0;
  const moveDist = position.direction === 'LONG'
    ? (position.currentPrice - position.entryPrice)
    : (position.entryPrice - position.currentPrice);
  const openR = riskDist > 0 ? moveDist / riskDist : null;

  const presetLabel = MANUAL_CLOSE_REASON_PRESETS.find(p => p.id === selectedCategory)?.label || selectedCategory;
  const trimmedNote = customNote.trim();
  const canConfirm = selectedCategory !== 'OTHER' || trimmedNote.length > 0;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canConfirm) return;
    const reasonText = trimmedNote
      ? (selectedCategory === 'OTHER' ? trimmedNote : `${presetLabel}: ${trimmedNote}`)
      : presetLabel;
    onConfirm({
      category: selectedCategory,
      reason: reasonText,
    });
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/70 backdrop-blur-xs"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-md bg-[#121721] border border-[#2A3447] rounded-xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3.5 border-b border-[#232B3B] bg-[#0E131C] flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-gray-100 flex items-center gap-2">
              Log Manual Exit Reason
              <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-[#1A202E] text-gray-300 border border-[#2A3447]">
                {position.symbol}
              </span>
            </h3>
            <p className="text-[11px] text-gray-400 mt-0.5">
              Recorded for weekly Manual vs Automated P&amp;L review.
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1 rounded-lg text-gray-400 hover:text-gray-200 hover:bg-[#1A202E] cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* Open position snapshot */}
          <div className="grid grid-cols-3 gap-2 p-2.5 rounded-lg bg-[#0B0E14] border border-[#1E2638] text-xs font-mono">
            <div>
              <span className="text-[10px] text-gray-500 block font-sans">Side / Mark</span>
              <span className={`font-bold ${position.direction === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}`}>
                {position.direction}
              </span>{' '}
              <span className="text-gray-200">${formatPrice(position.currentPrice)}</span>
            </div>
            <div className="text-center">
              <span className="text-[10px] text-gray-500 block font-sans">Open R</span>
              <span className={`font-bold ${openR !== null && openR >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {openR !== null ? `${openR >= 0 ? '+' : ''}${openR.toFixed(2)}R` : '—'}
              </span>
            </div>
            <div className="text-right">
              <span className="text-[10px] text-gray-500 block font-sans">Unrealized</span>
              <span className={`font-bold ${isProfitable ? 'text-emerald-400' : 'text-rose-400'}`}>
                {isProfitable ? '+' : '-'}{currencySymbol}{Math.abs(position.unrealizedPnl).toFixed(2)}
              </span>
            </div>
          </div>

          {/* Preset reason chips */}
          <div>
            <label className="text-[11px] font-semibold uppercase tracking-wider text-gray-400 block mb-2">
              Why are you closing now?
            </label>
            <div className="grid grid-cols-1 gap-1.5">
              {MANUAL_CLOSE_REASON_PRESETS.map((preset) => {
                const active = selectedCategory === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setSelectedCategory(preset.id)}
                    className={`w-full text-left px-3 py-2 rounded-lg border text-xs transition-colors flex items-center justify-between cursor-pointer ${
                      active
                        ? 'bg-sky-500/15 border-sky-500/60 text-sky-200 font-semibold'
                        : 'bg-[#0B0E14] border-[#1E2638] text-gray-300 hover:border-[#303B50]'
                    }`}
                  >
                    <span>{preset.label}</span>
                    {active && <CheckCircle2 size={14} className="text-sky-400 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Optional note */}
          <div>
            <label className="text-[11px] font-semibold uppercase tracking-wider text-gray-400 block mb-1.5">
              Note {selectedCategory === 'OTHER' ? '(required)' : '(optional)'}
            </label>
            <input
              type="text"
              value={customNote}
              onChange={(e) => setCustomNote(e.target.value)}
              maxLength={200}
              placeholder="e.g. Rejection wick at 4H resistance, locking +1.8R"
              className="w-full px-3 py-2 rounded-lg bg-[#0B0E14] border border-[#232B3B] focus:border-sky-500 focus:outline-none text-xs text-gray-100 placeholder-gray-500"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#1E2638]">
            <button
              type="button"
              onClick={onCancel}
              className="px-3.5 py-2 rounded-lg bg-[#1A202E] hover:bg-[#232B3B] text-gray-300 text-xs font-medium cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canConfirm}
              className="px-4 py-2 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 disabled:opacity-40 text-rose-300 border border-rose-500/40 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <AlertTriangle size={13} />
              Confirm Close &amp; Log
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
