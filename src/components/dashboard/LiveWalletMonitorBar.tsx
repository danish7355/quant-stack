import React, { useState, useEffect } from 'react';
import {
  Wallet,
  RefreshCw,
  TrendingUp,
  TrendingDown,
  Lock,
  ArrowRightLeft,
  ShieldCheck,
  Coins,
  Layers,
} from 'lucide-react';
import { AppSettings, LiveWalletData, Position } from '../../types';

interface LiveWalletMonitorBarProps {
  settings: AppSettings;
  liveWallet: LiveWalletData | null;
  positions: Position[];
  usdtRate?: number;
  onRefresh?: () => Promise<void> | void;
  onOpenSettings?: () => void;
}

export function LiveWalletMonitorBar({
  settings,
  liveWallet,
  positions,
  usdtRate = 94,
  onRefresh,
  onOpenSettings,
}: LiveWalletMonitorBarProps) {
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  if (settings.tradingMode !== 'LIVE') return null;

  const provider = settings.exchangeProvider || 'BINANCE';
  const isCoinSwitch = provider === 'COINSWITCH';
  const isCoinDcx = provider === 'COINDCX';
  const isInr = isCoinSwitch || (isCoinDcx && settings.coindcxMarginCurrency !== 'USDT');
  const sym = isInr ? '₹' : '$';
  const locale = isInr ? 'en-IN' : 'en-US';

  const fmt = (val: number) =>
    val.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const handleManualRefresh = async () => {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  // Authoritative exchange metrics (fallback cleanly to positions sum if exchange field omitted)
  const positionsUnrealizedSum = positions.reduce((acc, p) => acc + (p.unrealizedPnl || 0), 0);
  const positionsMarginSum = positions.reduce((acc, p) => acc + (p.allocatedBalance || 0), 0);

  const equity = liveWallet
    ? (isInr ? (liveWallet.futuresInr ?? liveWallet.walletBalance ?? 0) : (liveWallet.walletBalance ?? 0))
    : null;
  const available = liveWallet ? (liveWallet.availableBalance ?? 0) : null;
  const usedMargin = liveWallet
    ? (typeof liveWallet.usedMarginInr === 'number'
        ? liveWallet.usedMarginInr
        : Math.max(0, (equity ?? 0) - (available ?? 0), positionsMarginSum))
    : null;
  const walletBase = liveWallet
    ? (typeof liveWallet.walletBalanceInr === 'number' && liveWallet.walletBalanceInr > 0
        ? liveWallet.walletBalanceInr
        : (equity ?? 0))
    : null;
  const unrealizedPnl = liveWallet
    ? (typeof liveWallet.unrealizedPnlInr === 'number'
        ? liveWallet.unrealizedPnlInr
        : positionsUnrealizedSum)
    : positionsUnrealizedSum;
  const realizedPnl = liveWallet && typeof liveWallet.realizedPnlInr === 'number'
    ? liveWallet.realizedPnlInr
    : null;
  const utilPct = liveWallet
    ? (typeof liveWallet.marginUtilizationPct === 'number'
        ? liveWallet.marginUtilizationPct
        : equity && equity > 0 && usedMargin !== null
        ? (usedMargin / equity) * 100
        : 0)
    : 0;

  const effectiveRate = liveWallet?.dmaUsdtInrRate || usdtRate || 94;
  const futuresUsdt = liveWallet?.futuresUsdt ?? (equity !== null && effectiveRate > 0 ? equity / effectiveRate : 0);
  const spotTotal = liveWallet?.spotInr ?? 0;
  const spotFree = liveWallet?.spotInrAvailable ?? spotTotal;
  const spotLocked = liveWallet?.spotInrBlocked ?? 0;

  const secondsAgo = liveWallet?.updatedAt
    ? Math.max(0, Math.round((nowMs - liveWallet.updatedAt) / 1000))
    : null;

  const accentBorder = isCoinSwitch
    ? 'border-teal-500/40'
    : isCoinDcx
    ? 'border-emerald-500/40'
    : 'border-rose-500/40';
  const accentHeaderBg = isCoinSwitch
    ? 'from-teal-950/50 via-[#101A24] to-[#121721]'
    : isCoinDcx
    ? 'from-emerald-950/50 via-[#101E1D] to-[#121721]'
    : 'from-rose-950/40 via-[#191522] to-[#121721]';
  const accentText = isCoinSwitch
    ? 'text-teal-300'
    : isCoinDcx
    ? 'text-emerald-300'
    : 'text-rose-300';
  const accentDot = isCoinSwitch
    ? 'bg-teal-400 shadow-[0_0_8px_rgba(45,212,191,0.85)]'
    : isCoinDcx
    ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]'
    : 'bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.85)]';

  const providerTitle = isCoinSwitch
    ? 'COINSWITCH PRO LIVE MONEY MONITOR'
    : isCoinDcx
    ? 'COINDCX LIVE MONEY MONITOR'
    : 'BINANCE FUTURES LIVE MONEY MONITOR';

  const surfaceBadge = isCoinSwitch
    ? liveWallet?.activeSurface === 'DMA'
      ? 'DMA CROSS INR'
      : 'FUTURES V2'
    : isCoinDcx
    ? (isInr ? 'INR FUTURES' : 'USDT FUTURES')
    : 'USDT-M LIVE';

  const isLowMargin = available !== null && equity !== null && equity > 0 && available < Math.max(15, equity * 0.15);

  return (
    <div className={`bg-[#121721] border ${accentBorder} rounded-xl overflow-hidden shadow-md`}>
      {/* Header Strip */}
      <div className={`bg-gradient-to-r ${accentHeaderBg} border-b border-[#232B3B] px-3.5 sm:px-4 py-2.5 flex flex-wrap items-center justify-between gap-2`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`w-2 h-2 rounded-full ${accentDot} animate-pulse shrink-0`} />
          <span className={`text-xs font-extrabold tracking-wider ${accentText} flex items-center gap-1.5`}>
            <Wallet size={14} />
            {providerTitle}
          </span>
          <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-[#0B0E14] text-gray-200 border border-[#2A3447]">
            {surfaceBadge}
          </span>
          {isInr && (
            <span className="text-[10px] font-mono text-gray-400 hidden sm:inline">
              1 USDT = ₹{effectiveRate.toFixed(2)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[10px] font-mono text-gray-400">
            {secondsAgo !== null ? `Live sync ${secondsAgo}s ago` : 'Syncing wallet...'}
          </span>
          {onRefresh && (
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={refreshing}
              className="px-2 py-1 rounded bg-[#0B0E14] hover:bg-[#1A202E] border border-[#2A3447] text-[10px] font-semibold text-gray-200 flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-60"
              title="Fetch fresh live balance directly from exchange"
            >
              <RefreshCw size={11} className={refreshing ? 'animate-spin text-teal-400' : 'text-gray-400'} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          )}
          {isCoinSwitch && onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-2 py-1 rounded bg-teal-500/15 hover:bg-teal-500/25 border border-teal-500/40 text-[10px] font-bold text-teal-300 flex items-center gap-1 transition-colors cursor-pointer"
              title="Transfer INR between Main CoinSwitch Wallet and Cross Futures DMA"
            >
              <ArrowRightLeft size={11} />
              <span>Transfer / Withdraw</span>
            </button>
          )}
        </div>
      </div>

      {/* Live Money Tiles */}
      <div className="p-3 sm:p-3.5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 sm:gap-3">
        {/* 1. Cross Futures Equity (Active Trading Money) */}
        <div className="bg-[#0B0E14] border border-[#1E2636] rounded-lg p-3 flex flex-col justify-between">
          <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">
            <span>{isCoinSwitch ? 'Cross Futures Equity' : 'Live Futures Equity'}</span>
            <Coins size={13} className={accentText} />
          </div>
          {equity !== null ? (
            <>
              <div className="text-base sm:text-lg font-extrabold font-mono tabular-nums text-white">
                {sym}{fmt(equity)}
              </div>
              <div className="text-[10px] font-mono text-gray-400 mt-1 truncate">
                {isInr
                  ? `$${futuresUsdt.toFixed(2)} USDT · Base ${sym}${fmt(walletBase ?? equity)}`
                  : `Base ${sym}${fmt(walletBase ?? equity)}`}
              </div>
            </>
          ) : (
            <div className="h-9 flex items-center text-xs font-mono text-gray-500">Fetching live equity...</div>
          )}
        </div>

        {/* 2. Available Free Margin */}
        <div className={`bg-[#0B0E14] border rounded-lg p-3 flex flex-col justify-between ${isLowMargin ? 'border-amber-500/40' : 'border-[#1E2636]'}`}>
          <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">
            <span>Available Free Margin</span>
            <ShieldCheck size={13} className={isLowMargin ? 'text-amber-400' : 'text-emerald-400'} />
          </div>
          {available !== null ? (
            <>
              <div className={`text-base sm:text-lg font-extrabold font-mono tabular-nums ${isLowMargin ? 'text-amber-300' : 'text-emerald-400'}`}>
                {sym}{fmt(available)}
              </div>
              <div className="text-[10px] text-gray-400 mt-1 truncate">
                {available <= 0
                  ? 'No free margin — transfer INR or close a position'
                  : isLowMargin
                  ? 'Low free margin for new trades'
                  : `Ready · Max/trade ${sym}${settings.maxTradeMarginInr ?? 100}`}
              </div>
            </>
          ) : (
            <div className="h-9 flex items-center text-xs font-mono text-gray-500">Syncing...</div>
          )}
        </div>

        {/* 3. Margin In Use */}
        <div className="bg-[#0B0E14] border border-[#1E2636] rounded-lg p-3 flex flex-col justify-between">
          <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">
            <span>Margin In Use</span>
            <Layers size={13} className="text-sky-400" />
          </div>
          {usedMargin !== null ? (
            <>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-base sm:text-lg font-extrabold font-mono tabular-nums text-sky-300">
                  {sym}{fmt(usedMargin)}
                </span>
                <span className="text-[10px] font-mono font-bold text-gray-400">
                  {utilPct.toFixed(1)}%
                </span>
              </div>
              <div className="mt-1.5 space-y-1">
                <div className="w-full h-1.5 bg-[#1A202E] rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      utilPct >= 80 ? 'bg-rose-500' : utilPct >= 50 ? 'bg-amber-400' : 'bg-sky-400'
                    }`}
                    style={{ width: `${Math.min(100, Math.max(utilPct > 0 ? 4 : 0, utilPct))}%` }}
                  />
                </div>
                <div className="text-[10px] text-gray-400 font-mono">
                  {positions.length} active position{positions.length === 1 ? '' : 's'}
                </div>
              </div>
            </>
          ) : (
            <div className="h-9 flex items-center text-xs font-mono text-gray-500">Syncing...</div>
          )}
        </div>

        {/* 4. Live Exchange Unrealized & Realized P&L */}
        <div className="bg-[#0B0E14] border border-[#1E2636] rounded-lg p-3 flex flex-col justify-between">
          <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">
            <span>Live Unrealized P&L</span>
            {unrealizedPnl >= 0 ? (
              <TrendingUp size={13} className="text-emerald-400" />
            ) : (
              <TrendingDown size={13} className="text-rose-400" />
            )}
          </div>
          <div
            className={`text-base sm:text-lg font-extrabold font-mono tabular-nums ${
              unrealizedPnl > 0 ? 'text-emerald-400' : unrealizedPnl < 0 ? 'text-rose-400' : 'text-gray-200'
            }`}
          >
            {unrealizedPnl >= 0 ? '+' : '-'}{sym}{fmt(Math.abs(unrealizedPnl))}
          </div>
          <div className="text-[10px] font-mono text-gray-400 mt-1 truncate">
            {realizedPnl !== null ? (
              <>
                Realized:{' '}
                <span className={realizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {realizedPnl >= 0 ? '+' : '-'}{sym}{fmt(Math.abs(realizedPnl))}
                </span>
              </>
            ) : (
              <span>Live exchange mark-to-market</span>
            )}
          </div>
        </div>

        {/* 5. Main Spot INR Wallet (CoinSwitch / CoinDCX) or Maintenance Margin */}
        <div className="bg-[#0B0E14] border border-[#1E2636] rounded-lg p-3 flex flex-col justify-between col-span-2 sm:col-span-1">
          <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">
            <span>{isInr ? 'Main INR Wallet' : 'Maintenance Margin'}</span>
            <Lock size={13} className="text-gray-400" />
          </div>
          {liveWallet ? (
            isInr ? (
              <>
                <div className="text-base sm:text-lg font-extrabold font-mono tabular-nums text-gray-100">
                  ₹{fmt(spotTotal)}
                </div>
                <div className="text-[10px] font-mono text-gray-400 mt-1 truncate" title={`Free: ₹${fmt(spotFree)} | Locked in orders: ₹${fmt(spotLocked)}`}>
                  Free ₹{fmt(spotFree)} · Locked ₹{fmt(spotLocked)}
                </div>
              </>
            ) : (
              <>
                <div className="text-base sm:text-lg font-extrabold font-mono tabular-nums text-gray-100">
                  {sym}{fmt(liveWallet.maintenanceMarginInr ?? 0)}
                </div>
                <div className="text-[10px] font-mono text-gray-400 mt-1 truncate">
                  Exchange live risk buffer
                </div>
              </>
            )
          ) : (
            <div className="h-9 flex items-center text-xs font-mono text-gray-500">Syncing...</div>
          )}
        </div>
      </div>
    </div>
  );
}
