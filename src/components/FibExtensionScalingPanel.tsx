import React, { useMemo, useState } from 'react';
import { AppSettings, FibScaleTierConfig, FibScalingAnchorMode, FibSlLockAction } from '../types';
import {
  DEFAULT_FIB_SCALE_TIERS,
  FIB_SCALING_PRESETS,
  buildFibScalingPlan,
  sanitizeFibScaleTiers
} from '../shared/fibExtensionScaler';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Layers,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
  TrendingUp
} from 'lucide-react';

interface FibExtensionScalingPanelProps {
  settings: AppSettings;
  onChange: (key: keyof AppSettings, value: any) => void;
}

const SL_ACTION_LABELS: Record<FibSlLockAction, { label: string; short: string; color: string }> = {
  NONE: { label: 'Keep Current SL', short: 'No SL Move', color: 'text-gray-400' },
  MOVE_TO_BE: { label: 'Move SL to Fee-Buffered Breakeven', short: 'SL → Breakeven', color: 'text-emerald-300' },
  LOCK_PREV_FIB: { label: 'Ratchet SL to Previous Fib Level', short: 'SL → Prev Fib', color: 'text-cyan-300' },
  FULL_EXIT: { label: 'Full Position Exit (100% Flat)', short: 'Full Runner Exit', color: 'text-amber-300' }
};

export const FibExtensionScalingPanel: React.FC<FibExtensionScalingPanelProps> = ({
  settings,
  onChange
}) => {
  const [previewDir, setPreviewDir] = useState<'LONG' | 'SHORT'>('LONG');

  const enabled = settings.fibScalingEnabled !== false;
  const anchorMode: FibScalingAnchorMode = (settings.fibScalingAnchorMode as FibScalingAnchorMode) || 'AUTO';
  const overrideTp = settings.fibScalingOverrideTp !== false;
  const autoLockSl = settings.fibAutoLockStopLoss !== false;
  const slLockBufferPct = Number(settings.fibSlLockBufferPct ?? 0.05);
  const fibLookback = Number(settings.fibLookback ?? 50);

  const tiers: FibScaleTierConfig[] = useMemo(
    () => sanitizeFibScaleTiers(settings.fibScaleTiers),
    [settings.fibScaleTiers]
  );

  const totalClosePct = useMemo(
    () => tiers.filter(t => t.enabled).reduce((sum, t) => sum + Number(t.closePct || 0), 0),
    [tiers]
  );

  const isBalanced = totalClosePct === 100;

  const updateTier = (index: number, patch: Partial<FibScaleTierConfig>) => {
    const next = tiers.map((tier, idx) => (idx === index ? { ...tier, ...patch } : tier));
    onChange('fibScaleTiers', next);
  };

  const addTier = () => {
    if (tiers.length >= 6) return;
    const maxRatio = tiers.reduce((m, t) => Math.max(m, t.ratio), 1.618);
    const nextRatio = Number((maxRatio + 0.618).toFixed(3));
    const next: FibScaleTierConfig[] = [
      ...tiers.map(t => (t.slAction === 'FULL_EXIT' ? { ...t, slAction: 'LOCK_PREV_FIB' as FibSlLockAction } : t)),
      {
        id: `fib_${String(nextRatio).replace('.', '')}_${Date.now().toString().slice(-3)}`,
        ratio: nextRatio,
        closePct: 10,
        slAction: 'FULL_EXIT',
        enabled: true
      }
    ];
    onChange('fibScaleTiers', next);
  };

  const removeTier = (index: number) => {
    if (tiers.length <= 1) return;
    const next = tiers.filter((_, idx) => idx !== index);
    onChange('fibScaleTiers', next);
  };

  const applyPreset = (presetKey: string) => {
    const preset = FIB_SCALING_PRESETS[presetKey];
    if (!preset) return;
    onChange('fibScaleTiers', preset.tiers.map(t => ({ ...t })));
  };

  const previewPlan = useMemo(() => {
    const entry = 100;
    const sl = previewDir === 'LONG' ? 98.5 : 101.5;
    const swingLow = previewDir === 'LONG' ? 97.5 : 99.5;
    const swingHigh = previewDir === 'LONG' ? 100.5 : 102.5;
    return buildFibScalingPlan({
      entryPrice: entry,
      direction: previewDir,
      stopLossPrice: sl,
      atr: 1.0,
      swingHigh,
      swingLow,
      settings: {
        fibScalingEnabled: true,
        fibScalingAnchorMode: anchorMode,
        fibScalingOverrideTp: overrideTp,
        fibAutoLockStopLoss: autoLockSl,
        fibSlLockBufferPct: slLockBufferPct,
        fibScaleTiers: tiers
      }
    });
  }, [previewDir, anchorMode, overrideTp, autoLockSl, slLockBufferPct, tiers]);

  return (
    <div className="p-5 bg-gradient-to-br from-[#121822] via-[#10151E] to-[#0D1117] border border-amber-500/35 rounded-xl space-y-5 shadow-lg shadow-amber-950/10">
      {/* Header & Master Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-[#30363D] pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-amber-400" />
            <h3 className="text-sm font-bold text-white uppercase tracking-wider">
              Automated Fibonacci Extension Scaling
            </h3>
            <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${
              enabled
                ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                : 'bg-gray-800 text-gray-400 border-gray-700'
            }`}>
              {enabled ? 'ACTIVE' : 'PAUSED'}
            </span>
          </div>
          <p className="text-xs text-gray-400 max-w-2xl leading-relaxed">
            Automatically reduces position size (closes partials) as price hits key Fibonacci extension targets (1.272, 1.618, 2.618, 3.618) and ratchets Stop Loss upward/downward to lock in guaranteed profits.
          </p>
        </div>

        <button
          type="button"
          onClick={() => onChange('fibScalingEnabled', !enabled)}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-bold border transition cursor-pointer shrink-0 ${
            enabled
              ? 'bg-amber-500/20 text-amber-200 border-amber-500/50 hover:bg-amber-500/30'
              : 'bg-[#161B22] text-gray-400 border-[#30363D] hover:text-gray-200'
          }`}
        >
          <div className={`w-2 h-2 rounded-full ${enabled ? 'bg-amber-400 animate-pulse' : 'bg-gray-600'}`} />
          <span>{enabled ? 'Fib Auto-Scaling ON' : 'Enable Fib Scaling'}</span>
        </button>
      </div>

      {/* Core Behavior Controls */}
      <div className={`space-y-5 transition-opacity ${enabled ? 'opacity-100' : 'opacity-50 pointer-events-none'}`}>
        {/* Anchor Mode Selector */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold text-gray-200 uppercase tracking-wider flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-amber-400" />
              <span>Fibonacci Impulse Anchor Mode</span>
            </label>
            <div className="flex items-center gap-2 text-[11px] font-mono text-gray-400">
              <span>Swing Lookback:</span>
              <input
                type="number"
                min={15}
                max={250}
                step={5}
                value={fibLookback}
                onChange={(e) => onChange('fibLookback', Math.max(15, Math.min(250, parseInt(e.target.value, 10) || 50)))}
                className="w-16 bg-[#0E1117] border border-[#30363D] rounded px-2 py-0.5 text-xs text-amber-300 font-mono text-center focus:border-amber-500 focus:outline-none"
              />
              <span>bars</span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {[
              {
                id: 'AUTO' as FibScalingAnchorMode,
                title: 'Auto Smart Anchor',
                badge: 'RECOMMENDED',
                desc: 'Projects extensions from live Swing High/Low structure when within 0.5R–6R, falling back cleanly to Entry-to-SL risk impulse.'
              },
              {
                id: 'SWING_IMPULSE' as FibScalingAnchorMode,
                title: 'Market Swing Structure',
                badge: null,
                desc: 'Anchors strictly to the recent swing high/low impulse leg from closed candles to target organic structural liquidity extensions.'
              },
              {
                id: 'RISK_IMPULSE' as FibScalingAnchorMode,
                title: 'Risk-Impulse (Entry → SL)',
                badge: null,
                desc: 'Projects 1.272, 1.618, 2.618, and 3.618 multiples directly from your initial stop-loss distance for exact asymmetric R locking.'
              }
            ].map((opt) => {
              const selected = anchorMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onChange('fibScalingAnchorMode', opt.id)}
                  className={`p-3 rounded-xl border text-left transition cursor-pointer flex flex-col justify-between ${
                    selected
                      ? 'bg-[#161D2A] border-amber-500/80 shadow-sm shadow-amber-950/30'
                      : 'bg-[#0E1117] border-[#30363D] hover:border-gray-500'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <span className="text-xs font-bold text-white">{opt.title}</span>
                      {opt.badge && (
                        <span className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/35">
                          {opt.badge}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-gray-400 leading-snug">{opt.desc}</p>
                  </div>
                  <div className="mt-2 pt-2 border-t border-[#30363D]/50 flex items-center justify-between text-[10px] font-mono">
                    <span className="text-gray-500">{opt.id}</span>
                    <span className={selected ? 'text-amber-300 font-bold' : 'text-gray-500'}>
                      {selected ? '✓ ACTIVE' : 'Select'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Dynamic Profit-Locking Switches */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="p-3 rounded-xl bg-[#0E1117] border border-[#30363D] flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-bold text-gray-100 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>Auto-Ratchet Stop Loss</span>
              </div>
              <p className="text-[10px] text-gray-400 mt-0.5">
                Moves SL to Breakeven at 1st Fib hit, then locks each prior Fib level as price expands.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onChange('fibAutoLockStopLoss', !autoLockSl)}
              className={`w-10 h-5 rounded-full transition-colors flex items-center px-0.5 shrink-0 cursor-pointer ${
                autoLockSl ? 'bg-emerald-500' : 'bg-gray-700'
              }`}
            >
              <div className={`w-4 h-4 rounded-full bg-white transition-transform ${autoLockSl ? 'translate-x-5' : ''}`} />
            </button>
          </div>

          <div className="p-3 rounded-xl bg-[#0E1117] border border-[#30363D] flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-bold text-gray-100">Replace Static TP1/TP2 Partials</div>
              <p className="text-[10px] text-gray-400 mt-0.5">
                Prevents duplicate partial fills by delegating scale-outs exclusively to the Fib ladder.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onChange('fibScalingOverrideTp', !overrideTp)}
              className={`w-10 h-5 rounded-full transition-colors flex items-center px-0.5 shrink-0 cursor-pointer ${
                overrideTp ? 'bg-amber-500' : 'bg-gray-700'
              }`}
            >
              <div className={`w-4 h-4 rounded-full bg-white transition-transform ${overrideTp ? 'translate-x-5' : ''}`} />
            </button>
          </div>

          <div className="p-3 rounded-xl bg-[#0E1117] border border-[#30363D] flex flex-col justify-between">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-gray-100">SL Lock Buffer</span>
              <span className="text-xs font-mono font-bold text-cyan-300">{slLockBufferPct.toFixed(2)}%</span>
            </div>
            <p className="text-[10px] text-gray-400 mt-0.5">
              Fee & spread cushion applied when locking breakeven or prior Fib levels.
            </p>
            <input
              type="range"
              min={0}
              max={0.5}
              step={0.01}
              value={slLockBufferPct}
              onChange={(e) => onChange('fibSlLockBufferPct', parseFloat(e.target.value) || 0)}
              className="w-full accent-cyan-400 mt-2 cursor-pointer"
            />
          </div>
        </div>

        {/* Preset Strip & Ladder Header */}
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="text-xs font-bold text-gray-200 uppercase tracking-wider">
              Fibonacci Extension Scale-Out Ladder
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {Object.entries(FIB_SCALING_PRESETS).map(([key, preset]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => applyPreset(key)}
                  title={preset.desc}
                  className="px-2.5 py-1 rounded-lg bg-[#161B22] hover:bg-[#1F2735] border border-[#30363D] text-[10px] font-mono text-gray-300 hover:text-amber-300 transition cursor-pointer"
                >
                  {preset.label}
                </button>
              ))}
              {tiers.length < 6 && (
                <button
                  type="button"
                  onClick={addTier}
                  className="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-[10px] font-bold text-amber-300 flex items-center gap-1 cursor-pointer transition"
                >
                  <Plus className="w-3 h-3" /> Add Level
                </button>
              )}
            </div>
          </div>

          {/* Tier Rows */}
          <div className="space-y-2">
            {tiers.map((tier, idx) => (
              <div
                key={tier.id}
                className={`p-3 rounded-xl border grid grid-cols-1 md:grid-cols-12 gap-3 items-center transition ${
                  tier.enabled
                    ? 'bg-[#0E1117] border-[#30363D] hover:border-amber-500/40'
                    : 'bg-[#0B0E14] border-[#21262D] opacity-55'
                }`}
              >
                {/* Enable & Tier Badge */}
                <div className="md:col-span-2 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => updateTier(idx, { enabled: !tier.enabled })}
                    className={`w-8 h-4 rounded-full transition-colors flex items-center px-0.5 shrink-0 cursor-pointer ${
                      tier.enabled ? 'bg-amber-500' : 'bg-gray-700'
                    }`}
                  >
                    <div className={`w-3 h-3 rounded-full bg-white transition-transform ${tier.enabled ? 'translate-x-4' : ''}`} />
                  </button>
                  <span className="text-xs font-mono font-bold text-amber-300">
                    Tier {idx + 1}
                  </span>
                </div>

                {/* Fib Ratio */}
                <div className="md:col-span-2">
                  <label className="text-[10px] text-gray-400 block mb-0.5">Fib Extension</label>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      step="0.001"
                      min="0.618"
                      max="10"
                      value={tier.ratio}
                      onChange={(e) => updateTier(idx, { ratio: Math.max(0.5, parseFloat(e.target.value) || 1.272) })}
                      className="w-full bg-[#161B22] border border-[#30363D] rounded-lg px-2 py-1 text-xs font-mono text-white focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                </div>

                {/* Scale-Out % */}
                <div className="md:col-span-4">
                  <div className="flex justify-between text-[10px] mb-0.5">
                    <span className="text-gray-400">Close % of Original Size</span>
                    <span className="font-mono font-bold text-emerald-400">{tier.closePct}%</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={tier.closePct}
                      onChange={(e) => updateTier(idx, { closePct: parseInt(e.target.value, 10) || 0 })}
                      className="w-full accent-amber-400 cursor-pointer"
                    />
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={tier.closePct}
                      onChange={(e) => updateTier(idx, { closePct: Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)) })}
                      className="w-14 bg-[#161B22] border border-[#30363D] rounded px-1.5 py-0.5 text-xs font-mono text-white text-center focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                </div>

                {/* SL Lock Action */}
                <div className="md:col-span-3">
                  <label className="text-[10px] text-gray-400 block mb-0.5">Dynamic Profit-Lock Rule</label>
                  <select
                    value={tier.slAction}
                    onChange={(e) => updateTier(idx, { slAction: e.target.value as FibSlLockAction })}
                    className="w-full bg-[#161B22] border border-[#30363D] rounded-lg px-2 py-1 text-xs text-gray-200 focus:border-amber-500 focus:outline-none cursor-pointer"
                  >
                    <option value="MOVE_TO_BE">SL → Breakeven (+fees)</option>
                    <option value="LOCK_PREV_FIB">SL → Lock Previous Fib</option>
                    <option value="FULL_EXIT">Full Exit (Close Remaining)</option>
                    <option value="NONE">Keep Current SL</option>
                  </select>
                </div>

                {/* Remove Tier */}
                <div className="md:col-span-1 flex justify-end">
                  <button
                    type="button"
                    disabled={tiers.length <= 1}
                    onClick={() => removeTier(idx)}
                    className="p-1.5 rounded-lg text-gray-500 hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-30 transition cursor-pointer"
                    title="Remove Fibonacci tier"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          {/* Total Allocation Validation Bar */}
          <div className={`p-3 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-xs font-mono ${
            isBalanced
              ? 'bg-emerald-950/20 border-emerald-500/35 text-emerald-300'
              : 'bg-amber-950/20 border-amber-500/40 text-amber-300'
          }`}>
            <div className="flex items-center gap-2">
              {isBalanced ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
              <span>
                Enabled Scale-Out Total: <strong>{totalClosePct}%</strong>{' '}
                {totalClosePct < 100
                  ? `(${100 - totalClosePct}% stays as trailing runner until SL / Full Exit)`
                  : totalClosePct > 100
                    ? '(Capped automatically once 100% of position is closed)'
                    : '(Full 100% scale-out across Fibonacci ladder)'}
              </span>
            </div>
            {!isBalanced && (
              <button
                type="button"
                onClick={() => onChange('fibScaleTiers', DEFAULT_FIB_SCALE_TIERS.map(t => ({ ...t })))}
                className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-[10px] font-bold text-amber-200 flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" /> Reset 25/30/25/20
              </button>
            )}
          </div>
        </div>

        {/* Live Fibonacci Extension Preview Simulator */}
        <div className="p-4 rounded-xl bg-[#0B0E14] border border-[#232B3B] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#232B3B] pb-2.5">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-amber-400" />
              <span className="text-xs font-bold text-gray-200 uppercase tracking-wider">
                Live Fibonacci Scaling Preview ($100 Entry, 1.5% SL)
              </span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#161B22] text-amber-300 border border-amber-500/30">
                Anchor: {previewPlan.resolvedAnchor}
              </span>
            </div>
            <div className="flex items-center gap-1 bg-[#161B22] p-0.5 rounded-lg border border-[#30363D]">
              <button
                type="button"
                onClick={() => setPreviewDir('LONG')}
                className={`px-2.5 py-0.5 rounded text-[10px] font-bold cursor-pointer transition ${
                  previewDir === 'LONG' ? 'bg-emerald-500/25 text-emerald-300' : 'text-gray-400 hover:text-gray-200'
                }`}
              >
                LONG
              </button>
              <button
                type="button"
                onClick={() => setPreviewDir('SHORT')}
                className={`px-2.5 py-0.5 rounded text-[10px] font-bold cursor-pointer transition ${
                  previewDir === 'SHORT' ? 'bg-rose-500/25 text-rose-300' : 'text-gray-400 hover:text-gray-200'
                }`}
              >
                SHORT
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {previewPlan.tiers.filter(t => t.enabled).map((tier, idx) => {
              const distPct = Math.abs((tier.targetPrice - 100) / 100) * 100;
              const actionMeta = SL_ACTION_LABELS[tier.slAction];
              return (
                <div
                  key={tier.id}
                  className="p-2.5 rounded-lg bg-[#121721] border border-[#252E3F] space-y-1 font-mono"
                >
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="font-bold text-amber-300">Fib {tier.ratio}</span>
                    <span className="px-1.5 py-0.2 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-bold">
                      -{tier.closePct}%
                    </span>
                  </div>
                  <div className="text-sm font-bold text-white">${tier.targetPrice.toFixed(2)}</div>
                  <div className="text-[10px] text-gray-400">
                    {previewDir === 'LONG' ? '+' : '-'}{distPct.toFixed(2)}% move
                  </div>
                  <div className={`text-[10px] pt-1 border-t border-[#1E2636] ${actionMeta.color}`}>
                    {autoLockSl || tier.slAction === 'FULL_EXIT'
                      ? (tier.slAction === 'LOCK_PREV_FIB' && idx > 0
                          ? `SL → Fib ${previewPlan.tiers.filter(t => t.enabled)[idx - 1]?.ratio}`
                          : actionMeta.short)
                      : 'SL Unchanged'}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
