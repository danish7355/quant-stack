/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo } from 'react';
import { TradeLog } from '../types';
import {
  FileSpreadsheet,
  Search,
  Filter,
  Download,
  ArrowUpDown,
  Zap,
  Flame,
  Activity,
  Shield,
  Target,
  Sparkles,
  Droplets,
  Box,
  Compass,
  ChevronsUp,
  ChevronsDown,
  Clock,
  CheckCircle2,
  XCircle,
  HelpCircle,
  LayoutGrid,
  List
} from 'lucide-react';
import { formatPrice, formatISTDateTime } from '../utils/format';
import { consolidateAndDeduplicateTradeLogs } from '../shared/tradeLogUtils';

interface FullTradeLogTableProps {
  logs: TradeLog[];
  currencySymbol?: string;
}

type OutcomeFilter = 'ALL' | 'WINS' | 'LOSSES' | 'TP3' | 'SL';
type SortField = 'timeOpen' | 'timeClose' | 'profit' | 'pctReturn' | 'duration' | 'scoreAtEntry';
type SortOrder = 'desc' | 'asc';

export default function FullTradeLogTable({ logs, currencySymbol = '$' }: FullTradeLogTableProps) {
  const [searchTerm, setSearchTerm] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>('ALL');
  const [strategyFilter, setStrategyFilter] = useState<string>('ALL');
  const [selectedCoinFilter, setSelectedCoinFilter] = useState<string>('ALL');
  const [consolidatePartials, setConsolidatePartials] = useState<boolean>(true);
  const [sortField, setSortField] = useState<SortField>('timeOpen');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
  const [currentPage, setCurrentPage] = useState(1);
  const [viewMode, setViewMode] = useState<'auto' | 'table' | 'cards'>('auto');
  const itemsPerPage = 15;

  const availableSymbols = useMemo(() => {
    return Array.from(new Set(logs.map(l => l.symbol))).filter(Boolean).sort();
  }, [logs]);

  // Helper to compute duration in ms and human string
  const getDurationInfo = (openTime?: string, closeTime?: string) => {
    if (!openTime || !closeTime) return { ms: 0, text: 'N/A' };
    const tOpen = new Date(openTime).getTime();
    const tClose = new Date(closeTime).getTime();
    if (isNaN(tOpen) || isNaN(tClose) || tClose < tOpen) return { ms: 0, text: 'N/A' };
    
    const diffMs = tClose - tOpen;
    const totalMins = Math.floor(diffMs / 60000);
    if (totalMins < 1) return { ms: diffMs, text: '<1 min' };
    if (totalMins < 60) return { ms: diffMs, text: `${totalMins}m` };
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    if (hours < 24) return { ms: diffMs, text: `${hours}h ${mins}m` };
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return { ms: diffMs, text: `${days}d ${remHours}h` };
  };

  // Helper for Exit Reason Badges
  const getExitReasonBadge = (reason: string, isProfit: boolean) => {
    const upper = (reason || '').toUpperCase();
    if (upper.includes('TP3') || upper.includes('1:3') || upper === 'TP3') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-950/60 text-emerald-300 border border-emerald-600/60 text-[10px] font-bold">
          <Target className="w-2.5 h-2.5 text-emerald-400" /> 1:3 Target Hit (TP3)
        </span>
      );
    }
    if (upper.includes('TP2') || upper === 'TP2') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-950/40 text-emerald-300 border border-emerald-700/50 text-[10px] font-bold">
          <Target className="w-2.5 h-2.5 text-emerald-400" /> 2:1 Target Hit (TP2)
        </span>
      );
    }
    if (upper.includes('TP1') || upper.includes('PARTIAL') || upper === 'TP1') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-teal-950/40 text-teal-300 border border-teal-700/50 text-[10px] font-bold">
          <Target className="w-2.5 h-2.5 text-teal-400" /> Partial Target (TP1)
        </span>
      );
    }
    if (upper.includes('SL') || upper.includes('STOP') || upper === 'SL') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-950/50 text-rose-300 border border-rose-700/60 text-[10px] font-bold">
          <Shield className="w-2.5 h-2.5 text-rose-400" /> Stop Loss Hit (SL)
        </span>
      );
    }
    if (upper.includes('TS') || upper.includes('TRAILING')) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-950/40 text-indigo-300 border border-indigo-700/50 text-[10px] font-bold">
          <Activity className="w-2.5 h-2.5 text-indigo-400" /> Trailing Stop (TS)
        </span>
      );
    }
    if (upper.includes('MANUAL') || upper.includes('FLATTEN')) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-800 text-gray-300 border border-gray-700 text-[10px] font-bold">
          Manual Flatten
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-800/80 text-gray-300 border border-gray-700 text-[10px] font-mono">
        {reason || 'CLOSED'}
      </span>
    );
  };

  const getTradeOutcomeBadge = (outcome?: string) => {
    if (!outcome) return null;
    if (outcome === 'Full 1:3') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-emerald-950/80 text-emerald-300 border border-emerald-500/50 text-[9px] font-bold">
          🎯 Full 1:3
        </span>
      );
    }
    if (outcome === 'Partial') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-teal-950/80 text-teal-300 border border-teal-500/50 text-[9px] font-bold">
          ⚡ Partial
        </span>
      );
    }
    if (outcome === 'Scratch') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-gray-800 text-gray-300 border border-gray-600 text-[9px] font-bold">
          ⚖️ Scratch
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-rose-950/80 text-rose-300 border border-rose-500/50 text-[9px] font-bold">
        🛑 Loss
      </span>
    );
  };

  const getOutcomeClassificationBadge = (classification?: string) => {
    if (!classification) return null;
    switch (classification) {
      case 'CONTINUED_WITHOUT_RETEST':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-blue-950/70 text-blue-300 border border-blue-600/50 text-[9px] font-bold">
            🚀 Continued No Retest
          </span>
        );
      case 'HEALTHY_RETEST_THEN_CONTINUATION':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-emerald-950/70 text-emerald-300 border border-emerald-600/50 text-[9px] font-bold">
            ✅ Healthy Retest + Cont
          </span>
        );
      case 'STOPPED_BY_NORMAL_NOISE':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-amber-950/70 text-amber-300 border border-amber-600/50 text-[9px] font-bold">
            ⚠️ Normal Noise Stop
          </span>
        );
      case 'STOPPED_BY_LIQUIDITY_SWEEP':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-purple-950/70 text-purple-300 border border-purple-600/50 text-[9px] font-bold">
            🧹 Liquidity Sweep Stop
          </span>
        );
      case 'FAILED_CONFIRMATION':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-rose-950/70 text-rose-300 border border-rose-600/50 text-[9px] font-bold">
            ❌ Failed Confirmation
          </span>
        );
      case 'TRUE_STRUCTURE_INVALIDATION':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-red-950/80 text-red-300 border border-red-600/60 text-[9px] font-bold">
            ⛔ True Invalidation
          </span>
        );
      case 'LATE_ENTRY':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-orange-950/70 text-orange-300 border border-orange-600/50 text-[9px] font-bold">
            ⏱️ Late Entry
          </span>
        );
      case 'WRONG_MARKET_REGIME':
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-gray-800 text-gray-300 border border-gray-600 text-[9px] font-bold">
            🌪️ Wrong Regime
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-gray-800 text-gray-400 border border-gray-700 text-[8.5px] font-mono">
            {classification.replace(/_/g, ' ')}
          </span>
        );
    }
  };

  // Filter and sort logs
  const filteredAndSortedLogs = useMemo(() => {
    let sourceLogs = logs;

    if (consolidatePartials) {
      sourceLogs = consolidateAndDeduplicateTradeLogs(logs);
    }

    const seen = new Set<string>();
    const uniqueLogs = sourceLogs.filter((log, idx) => {
      const k = log.id || `${log.symbol}-${log.timeClose || ''}-${idx}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    return uniqueLogs
      .filter((log) => {
        // Coin filter
        if (selectedCoinFilter !== 'ALL' && log.symbol !== selectedCoinFilter) {
          return false;
        }

        // Search term filter
        if (searchTerm.trim()) {
          const term = searchTerm.toLowerCase();
          const matchSymbol = log.symbol.toLowerCase().includes(term);
          const matchReason = (log.exitReason || '').toLowerCase().includes(term);
          const matchStrat = (log.strategy || '').toLowerCase().includes(term);
          if (!matchSymbol && !matchReason && !matchStrat) return false;
        }

        // Outcome filter
        if (outcomeFilter === 'WINS' && log.profit <= 0) return false;
        if (outcomeFilter === 'LOSSES' && log.profit > 0) return false;
        if (outcomeFilter === 'TP3') {
          const r = (log.exitReason || '').toUpperCase();
          if (!r.includes('TP3') && !r.includes('1:3')) return false;
        }
        if (outcomeFilter === 'SL') {
          const r = (log.exitReason || '').toUpperCase();
          if (!r.includes('SL') && !r.includes('STOP')) return false;
        }

        // Strategy filter
        if (strategyFilter !== 'ALL') {
          const strat = log.strategy || 'BINANCE_COMPOSITE';
          if (strat !== strategyFilter) return false;
        }

        return true;
      })
      .sort((a, b) => {
        let valA: any = 0;
        let valB: any = 0;

        if (sortField === 'timeOpen') {
          valA = new Date(a.timeOpen || 0).getTime();
          valB = new Date(b.timeOpen || 0).getTime();
        } else if (sortField === 'timeClose') {
          valA = new Date(a.timeClose || 0).getTime();
          valB = new Date(b.timeClose || 0).getTime();
        } else if (sortField === 'profit') {
          valA = a.profit;
          valB = b.profit;
        } else if (sortField === 'pctReturn') {
          valA = a.pctReturn || 0;
          valB = b.pctReturn || 0;
        } else if (sortField === 'duration') {
          valA = getDurationInfo(a.timeOpen, a.timeClose).ms;
          valB = getDurationInfo(b.timeOpen, b.timeClose).ms;
        } else if (sortField === 'scoreAtEntry') {
          valA = a.scoreAtEntry || 0;
          valB = b.scoreAtEntry || 0;
        }

        if (sortOrder === 'desc') {
          return valB > valA ? 1 : valB < valA ? -1 : 0;
        } else {
          return valA > valB ? 1 : valA < valB ? -1 : 0;
        }
      });
  }, [logs, searchTerm, outcomeFilter, strategyFilter, selectedCoinFilter, consolidatePartials, sortField, sortOrder]);

  // Aggregates of the filtered subset
  const subsetStats = useMemo(() => {
    const total = filteredAndSortedLogs.length;
    const wins = filteredAndSortedLogs.filter((l) => l.profit > 0).length;
    const losses = filteredAndSortedLogs.filter((l) => l.profit <= 0).length;
    const netProfit = filteredAndSortedLogs.reduce((sum, l) => sum + l.profit, 0);
    const totalFees = filteredAndSortedLogs.reduce((sum, l) => sum + (typeof l.totalFees === 'number' ? l.totalFees : 0), 0);
    const grossProfit = filteredAndSortedLogs.reduce((sum, l) => sum + (typeof l.grossProfit === 'number' ? l.grossProfit : l.profit), 0);
    const winRate = total > 0 ? (wins / total) * 100 : 0;

    return { total, wins, losses, netProfit, grossProfit, totalFees, winRate };
  }, [filteredAndSortedLogs]);

  // Pagination
  const totalPages = Math.max(1, Math.ceil(filteredAndSortedLogs.length / itemsPerPage));
  const paginatedLogs = useMemo(() => {
    const start = (currentPage - 1) * itemsPerPage;
    return filteredAndSortedLogs.slice(start, start + itemsPerPage);
  }, [filteredAndSortedLogs, currentPage]);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortOrder(sortOrder === 'desc' ? 'asc' : 'desc');
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
  };

  // CSV Export
  const exportToCSV = () => {
    if (logs.length === 0) return;
    const headers = [
      'Trade ID',
      'Symbol',
      'Direction',
      'Leverage',
      'Strategy',
      'Frequency Preset',
      'Entry Price',
      'Close Price',
      'Executed Time (UTC)',
      'Executed Time (IST)',
      'Closed Time (UTC)',
      'Closed Time (IST)',
      'Duration',
      `Gross Profit (${currencySymbol})`,
      `Entry Fee (${currencySymbol})`,
      `Exit Fee (${currencySymbol})`,
      `Funding Fee (${currencySymbol})`,
      `Total Fees (${currencySymbol})`,
      `Net Profit (${currencySymbol})`,
      'Return (%)',
      'Exit Reason',
      'Score At Entry'
    ];

    const rows = filteredAndSortedLogs.map((log) => {
      const duration = getDurationInfo(log.timeOpen, log.timeClose).text;
      return [
        `"${log.id}"`,
        `"${log.symbol}"`,
        `"${log.direction}"`,
        `${log.leverage || 1}`,
        `"${log.strategy || 'BINANCE_COMPOSITE'}"`,
        `"${log.frequencyPreset || 'LOW'}"`,
        `${log.entryPrice}`,
        `${log.closePrice}`,
        `"${log.timeOpen || ''}"`,
        `"${formatISTDateTime(log.timeOpen)}"`,
        `"${log.timeClose || ''}"`,
        `"${formatISTDateTime(log.timeClose)}"`,
        `"${duration}"`,
        `${(typeof log.grossProfit === 'number' ? log.grossProfit : log.profit).toFixed(4)}`,
        `${(log.feeEntry ?? 0).toFixed(4)}`,
        `${(log.feeExit ?? 0).toFixed(4)}`,
        `${(log.fundingFee ?? 0).toFixed(4)}`,
        `${(log.totalFees ?? 0).toFixed(4)}`,
        `${log.profit.toFixed(4)}`,
        `${(log.pctReturn || 0).toFixed(2)}`,
        `"${log.exitReason || 'CLOSED'}"`,
        `${log.scoreAtEntry || 0}`
      ].join(',');
    });

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `trade_logs_export_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div id="full-trade-log-widget" className="bg-gray-900 border border-gray-800 rounded-xl p-5 shadow-lg space-y-4">
      {/* Header & Export Button */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gray-800 pb-4">
        <div>
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded-lg bg-cyan-500/10 border border-cyan-500/20 text-cyan-400">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <h3 className="text-sm font-bold text-gray-100 uppercase tracking-wider">
              Full Trade Execution & Closure Log
            </h3>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            Complete audit record of every executed position with exact open/close timestamps (IST), entry/exit prices, and closure trigger reasons.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {/* View Mode Switcher */}
          <div className="flex items-center bg-gray-950/80 border border-gray-800 rounded-lg p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setViewMode('cards')}
              className={`p-1.5 rounded transition ${viewMode === 'cards' ? 'bg-[#21262D] text-cyan-400 font-bold' : 'text-gray-500 hover:text-gray-300'}`}
              title="Cards view"
              aria-label="Cards view"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              className={`p-1.5 rounded transition ${viewMode === 'table' ? 'bg-[#21262D] text-cyan-400 font-bold' : 'text-gray-500 hover:text-gray-300'}`}
              title="Table view"
              aria-label="Table view"
            >
              <List className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={exportToCSV}
            disabled={logs.length === 0}
            className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700 text-xs font-bold transition-all disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
          >
            <Download className="w-3.5 h-3.5 text-cyan-400" /> <span className="hidden sm:inline">Export CSV</span>
          </button>
          <span className="text-xs font-mono font-bold text-cyan-400 bg-cyan-950/60 border border-cyan-800/50 px-2 sm:px-2.5 py-1 rounded">
            {filteredAndSortedLogs.length} / {logs.length}
          </span>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs font-mono">
        {/* Search */}
        <div className="relative">
          <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            type="text"
            placeholder="Search coin, reason..."
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setCurrentPage(1);
            }}
            className="w-full bg-gray-950/80 border border-gray-800 rounded-lg pl-9 pr-3 py-2 text-gray-200 placeholder-gray-500 focus:outline-none focus:border-cyan-500 text-xs"
          />
        </div>

        {/* Coin Filter Selector */}
        <div className="relative">
          <select
            value={selectedCoinFilter}
            onChange={(e) => {
              setSelectedCoinFilter(e.target.value);
              setCurrentPage(1);
            }}
            className="w-full bg-gray-950/80 border border-gray-800 rounded-lg px-3 py-2 text-gray-200 focus:outline-none focus:border-cyan-500 text-xs"
          >
            <option value="ALL">All Coins ({availableSymbols.length})</option>
            {availableSymbols.map((sym) => (
              <option key={sym} value={sym}>{sym}</option>
            ))}
          </select>
        </div>

        {/* Outcome Filter Buttons */}
        <div className="flex bg-gray-950/80 p-1 rounded-lg border border-gray-800">
          {(['ALL', 'WINS', 'LOSSES', 'TP3', 'SL'] as OutcomeFilter[]).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => {
                setOutcomeFilter(f);
                setCurrentPage(1);
              }}
              className={`flex-1 py-1 px-1 rounded text-[10px] font-bold transition-all ${
                outcomeFilter === f
                  ? f === 'WINS' || f === 'TP3'
                    ? 'bg-emerald-600 text-white'
                    : f === 'LOSSES' || f === 'SL'
                    ? 'bg-rose-600 text-white'
                    : 'bg-indigo-600 text-white'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              {f === 'ALL' ? 'All' : f === 'WINS' ? 'Wins' : f === 'LOSSES' ? 'Loss' : f === 'TP3' ? 'TP3' : 'SL'}
            </button>
          ))}
        </div>

        {/* Strategy Selector */}
        <div className="relative">
          <select
            value={strategyFilter}
            onChange={(e) => {
              setStrategyFilter(e.target.value);
              setCurrentPage(1);
            }}
            className="w-full bg-gray-950/80 border border-gray-800 rounded-lg px-3 py-2 text-gray-200 focus:outline-none focus:border-cyan-500 text-xs"
          >
            <option value="ALL">All Strategies</option>
            <option value="ORDER_BLOCK">Order Block (1:3.5+)</option>
            <option value="RANGE_REGIME_V1">Range Regime V1</option>
            <option value="VCB">VCB Breakout</option>
            <option value="COIL_BREAKOUT">Coil Breakout (VCB)</option>
            <option value="MULTICOIN_SCALPER_PRO">Scalper PRO</option>
            <option value="VOLATILITY_COMPRESSION">Volatility Compression</option>
            <option value="BINANCE_COMPOSITE">10-Gate Scanner</option>
            <option value="DELTA_CLIMAX">Climax Reversal</option>
            <option value="TREND_PULLBACK">Trend Pullback</option>
            <option value="LIQUIDITY_SWEEP_REVERSAL">Liquidity Sweep (LSR)</option>
            <option value="SMC_LIQUIDITY_SWEEP">SMC Liquidity Sweep</option>
          </select>
        </div>

        {/* Consolidation Toggle & Summary */}
        <div className="flex items-center justify-between gap-1 bg-gray-950/50 border border-gray-800/80 px-2.5 py-1.5 rounded-lg text-[10.5px]">
          <button
            type="button"
            onClick={() => setConsolidatePartials(!consolidatePartials)}
            className={`px-2 py-1 rounded font-bold transition text-[10px] cursor-pointer ${
              consolidatePartials 
                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30' 
                : 'bg-gray-800 text-gray-400 hover:text-gray-200'
            }`}
            title="Consolidate partial take-profit executions into 1 unified position per trade"
          >
            {consolidatePartials ? '✔ 1 Row/Trade' : 'All Ticks'}
          </button>
          <span className="text-gray-400">WR: <strong className="text-emerald-400">{subsetStats.winRate.toFixed(0)}%</strong></span>
          <span
            className="text-amber-300/90 text-[10px]"
            title={`Gross: ${subsetStats.grossProfit >= 0 ? '+' : '-'}${currencySymbol}${Math.abs(subsetStats.grossProfit).toFixed(2)} | Total Fees: -${currencySymbol}${subsetStats.totalFees.toFixed(2)}`}
          >
            Fees: -{currencySymbol}{subsetStats.totalFees.toFixed(0)}
          </span>
          <span className={`font-bold ${subsetStats.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
            {subsetStats.netProfit >= 0 ? '+' : '-'}{currencySymbol}{Math.abs(subsetStats.netProfit).toFixed(1)}
          </span>
        </div>
      </div>

      {/* Trade Log Content */}
      {filteredAndSortedLogs.length === 0 ? (
        <div className="text-center p-12 text-gray-500 text-xs border border-dashed border-gray-800 rounded-lg">
          No trade records match your filter criteria.
        </div>
      ) : (
        <div className="space-y-3">
          {/* Mobile Cards View */}
          <div className={`${viewMode === 'table' ? 'hidden' : viewMode === 'cards' ? 'block' : 'block md:hidden'} space-y-2.5`}>
            {paginatedLogs.map((trade, index) => {
              const isProfit = trade.profit > 0;
              const duration = getDurationInfo(trade.timeOpen, trade.timeClose);

              return (
                <div
                  key={`trade-card-${trade.id || 'trade'}-${trade.timeClose || trade.timeOpen || index}-${index}`}
                  className="bg-gray-950/80 border border-gray-800 rounded-xl p-3.5 space-y-2.5"
                >
                  {/* Row 1: Symbol, Direction, PnL */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-gray-100 font-mono text-sm">{trade.symbol}</span>
                      <span
                        className={`inline-flex items-center gap-0.5 px-2 py-0.5 rounded text-[10px] font-bold ${
                          trade.direction === 'LONG'
                            ? 'bg-emerald-950/60 text-emerald-400 border border-emerald-800/60'
                            : 'bg-rose-950/60 text-rose-400 border border-rose-800/60'
                        }`}
                      >
                        {trade.direction === 'LONG' ? <ChevronsUp className="w-3 h-3" /> : <ChevronsDown className="w-3 h-3" />}
                        {trade.direction} {trade.leverage || 10}x
                      </span>
                    </div>

                    <div className="text-right">
                      <div className={`font-bold font-mono text-xs ${isProfit ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {isProfit ? '+' : '-'}{currencySymbol}{Math.abs(trade.profit).toFixed(2)}
                      </div>
                      <div className={`text-[10.5px] font-mono ${isProfit ? 'text-emerald-500' : 'text-rose-500'}`}>
                        ({isProfit ? '+' : ''}{(trade.pctReturn || 0).toFixed(2)}%)
                      </div>
                      {(typeof trade.grossProfit === 'number' || typeof trade.totalFees === 'number') && (
                        <div className="text-[9.5px] font-mono text-gray-400">
                          G:{(trade.grossProfit ?? trade.profit) >= 0 ? '+' : '-'}{currencySymbol}{Math.abs(trade.grossProfit ?? trade.profit).toFixed(2)} · F:{(trade.totalFees ?? 0) >= 0 ? `-${currencySymbol}${(trade.totalFees ?? 0).toFixed(2)}` : `+${currencySymbol}${Math.abs(trade.totalFees ?? 0).toFixed(2)}`}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Row 2: Entry / Exit prices & Duration */}
                  <div className="grid grid-cols-3 gap-2 bg-[#0E1117] p-2 rounded-lg text-[10.5px] font-mono border border-gray-900">
                    <div>
                      <div className="text-gray-500 text-[9px] uppercase">Entry</div>
                      <div className="text-gray-300 font-semibold">${formatPrice(trade.entryPrice)}</div>
                    </div>
                    <div>
                      <div className="text-gray-500 text-[9px] uppercase">Exit</div>
                      <div className="text-gray-300 font-semibold">${formatPrice(trade.closePrice || 0)}</div>
                    </div>
                    <div>
                      <div className="text-gray-500 text-[9px] uppercase">Duration</div>
                      <div className="text-gray-400 flex items-center gap-1">
                        <Clock className="w-2.5 h-2.5 text-gray-500" /> {duration.text}
                      </div>
                    </div>
                  </div>

                  {/* Row 3: Timestamps */}
                  <div className="flex items-center justify-between text-[10px] text-gray-500 font-mono">
                    <span>In: {formatISTDateTime(trade.timeOpen)}</span>
                    <span>Out: {formatISTDateTime(trade.timeClose)}</span>
                  </div>

                  {/* Row 4: Strategy & Reason Badge */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-gray-900 text-[10px]">
                    <span className="text-gray-400">
                      {trade.strategy || '10-Gate Scanner'}
                    </span>
                    <div className="flex flex-col items-end gap-1">
                      {getExitReasonBadge(trade.exitReason, isProfit)}
                      {trade.manualCloseReason && (
                        <span className="text-[9px] text-amber-300/90 max-w-[180px] truncate" title={trade.manualCloseReason}>
                          Reason: {trade.manualCloseReason}
                        </span>
                      )}
                      {getOutcomeClassificationBadge((trade as any).outcomeClassification)}
                      {(trade as any).mae !== undefined && (
                        <span className="text-[9px] font-mono text-rose-400 font-medium">
                          MAE: -${formatPrice((trade as any).mae)}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Desktop Table View */}
          <div className={`overflow-x-auto custom-scrollbar ${viewMode === 'cards' ? 'hidden' : viewMode === 'table' ? 'block' : 'hidden md:block'}`}>
            <table className="w-full text-left font-mono text-xs">
              <thead>
                <tr className="border-b border-gray-800 text-gray-400 text-[10.5px] uppercase">
                  <th className="pb-3 pr-4">Pair & Type</th>
                  <th className="pb-3 pr-4">Strategy & Mode</th>
                  <th
                    className="pb-3 pr-4 cursor-pointer hover:text-gray-200"
                    onClick={() => handleSort('timeOpen')}
                  >
                    <div className="flex items-center gap-1">
                      <span>Executed (IST)</span>
                      <ArrowUpDown className="w-3 h-3 text-gray-500" />
                    </div>
                  </th>
                  <th
                    className="pb-3 pr-4 cursor-pointer hover:text-gray-200"
                    onClick={() => handleSort('timeClose')}
                  >
                    <div className="flex items-center gap-1">
                      <span>Closed (IST)</span>
                      <ArrowUpDown className="w-3 h-3 text-gray-500" />
                    </div>
                  </th>
                  <th
                    className="pb-3 pr-4 cursor-pointer hover:text-gray-200"
                    onClick={() => handleSort('duration')}
                  >
                    <div className="flex items-center gap-1">
                      <span>Duration</span>
                      <ArrowUpDown className="w-3 h-3 text-gray-500" />
                    </div>
                  </th>
                  <th className="pb-3 pr-4 text-right">Entry → Exit</th>
                  <th
                    className="pb-3 pr-4 text-right cursor-pointer hover:text-gray-200"
                    onClick={() => handleSort('profit')}
                  >
                    <div className="flex items-center justify-end gap-1">
                      <span>Net PnL</span>
                      <ArrowUpDown className="w-3 h-3 text-gray-500" />
                    </div>
                  </th>
                  <th className="pb-3 pr-4 text-center">Exit Reason</th>
                  <th
                    className="pb-3 text-right cursor-pointer hover:text-gray-200"
                    onClick={() => handleSort('scoreAtEntry')}
                  >
                    <div className="flex items-center justify-end gap-1">
                      <span>Score</span>
                      <ArrowUpDown className="w-3 h-3 text-gray-500" />
                    </div>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800/60">
                {paginatedLogs.map((trade, index) => {
                  const isLong = trade.direction === 'LONG';
                  const isProfit = trade.profit >= 0;
                  const strat = trade.strategy || 'BINANCE_COMPOSITE';
                  const freq = trade.frequencyPreset || 'LOW';
                  const duration = getDurationInfo(trade.timeOpen, trade.timeClose);
                  const rowKey = `trade-row-${trade.id || 'trade'}-${trade.timeClose || trade.timeOpen || index}-${index}`;

                  return (
                    <tr key={rowKey} className="hover:bg-gray-800/30 transition-colors">
                      {/* Pair and Direction */}
                      <td className="py-3 pr-4">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-gray-100">{trade.symbol}</span>
                          <span
                            className={`inline-flex items-center text-[9.5px] px-1.5 py-0.2 rounded font-bold ${
                              isLong
                                ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                                : 'bg-rose-500/10 text-rose-400 border border-rose-500/20'
                            }`}
                          >
                            {isLong ? <ChevronsUp className="w-2.5 h-2.5 mr-0.5" /> : <ChevronsDown className="w-2.5 h-2.5 mr-0.5" />}
                            {trade.direction} {trade.leverage ? `${trade.leverage}x` : ''}
                          </span>
                        </div>
                      </td>

                      {/* Strategy & Frequency Badges */}
                      <td className="py-3 pr-4">
                        <div className="flex flex-col gap-1">
                          {strat === 'ORDER_BLOCK' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-purple-950/60 text-purple-300 border border-purple-700/50 text-[9.5px] font-bold w-fit">
                              <Box className="w-2.5 h-2.5 text-purple-400" /> Order Block (1:3.5+)
                            </span>
                          ) : strat === 'RANGE_REGIME_V1' || strat === 'RANGE_REGIME' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-cyan-950/60 text-cyan-300 border border-cyan-700/50 text-[9.5px] font-bold w-fit">
                              <Compass className="w-2.5 h-2.5 text-cyan-400" /> Range Regime V1
                            </span>
                          ) : strat === 'DELTA_CLIMAX' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-cyan-950/50 text-cyan-300 border border-cyan-700/50 text-[9.5px] font-bold w-fit">
                              <Zap className="w-2.5 h-2.5 text-cyan-400" /> Climax Reversal
                            </span>
                          ) : strat === 'VOLATILITY_COMPRESSION' || strat === 'VCB' || strat === 'COIL_BREAKOUT' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-purple-950/50 text-purple-300 border border-purple-700/50 text-[9.5px] font-bold w-fit">
                              <Flame className="w-2.5 h-2.5 text-purple-400" /> VCB Breakout
                            </span>
                          ) : strat === 'TREND_PULLBACK' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-blue-950/50 text-blue-300 border border-blue-700/50 text-[9.5px] font-bold w-fit">
                              <Target className="w-2.5 h-2.5 text-blue-400" /> Trend Pullback
                            </span>
                          ) : strat === 'LIQUIDITY_SWEEP_REVERSAL' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-cyan-950/60 text-cyan-300 border border-cyan-700/50 text-[9.5px] font-bold w-fit">
                              <Droplets className="w-2.5 h-2.5 text-cyan-400" /> Liquidity Sweep (LSR)
                            </span>
                          ) : strat === 'SMC_LIQUIDITY_SWEEP' || strat === 'SMC' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-purple-950/60 text-purple-300 border border-purple-700/50 text-[9.5px] font-bold w-fit">
                              <Sparkles className="w-2.5 h-2.5 text-purple-400" /> SMC Liquidity
                            </span>
                          ) : strat === 'BINANCE_DIRECT' || strat === 'COINDCX_DIRECT' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-amber-950/60 text-amber-300 border border-amber-700/50 text-[9.5px] font-bold w-fit" title="Direct exchange position imported from Binance (manual trade or external order, not generated by bot signals)">
                              <Activity className="w-2.5 h-2.5 text-amber-400" /> Binance Sync (Manual)
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-emerald-950/50 text-emerald-300 border border-emerald-700/50 text-[9.5px] font-bold w-fit">
                              <Activity className="w-2.5 h-2.5 text-emerald-400" /> {strat === 'BINANCE_COMPOSITE' ? '10-Gate Scanner' : strat.replace(/_/g, ' ')}
                            </span>
                          )}

                          {freq === 'HIGH' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-rose-950/40 text-rose-300 border border-rose-800/50 text-[9px] font-bold w-fit">
                              <Sparkles className="w-2.5 h-2.5 text-rose-400" /> High Freq
                            </span>
                          ) : freq === 'LOW' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-indigo-950/40 text-indigo-300 border border-indigo-800/50 text-[9px] font-bold w-fit">
                              <Shield className="w-2.5 h-2.5 text-indigo-400" /> 1:3 Sniper (Confirmed)
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-teal-950/50 text-teal-300 border border-teal-700/60 text-[9px] font-bold w-fit">
                              <Target className="w-2.5 h-2.5 text-teal-400" /> Medium Freq
                            </span>
                          )}

                          {trade.marketRegime && (
                            <div className="flex items-center gap-1 flex-wrap mt-0.5">
                              <span className="text-[8.5px] font-mono text-cyan-300 bg-cyan-950/40 px-1 py-0.2 rounded border border-cyan-800/40">
                                {trade.marketRegime} {trade.regimeConfidence ? `(${trade.regimeConfidence}%)` : ''}
                              </span>
                              {trade.strategyPriority && (
                                <span className="text-[8.5px] font-mono font-bold text-indigo-300 bg-indigo-950/40 px-1 py-0.2 rounded border border-indigo-800/40">
                                  {trade.strategyPriority}
                                </span>
                              )}
                              {(trade.rrStruct || trade.structuralRR) && (
                                <span className="text-[8.5px] font-mono font-bold text-purple-300 bg-purple-950/40 px-1 py-0.2 rounded border border-purple-800/40">
                                  {trade.rrStruct ? `R:R ${trade.rrStruct}` : `R:R 1:${trade.structuralRR}`}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </td>

                      {/* Executed Time (IST) */}
                      <td className="py-3 pr-4 text-gray-300 text-[11px]">
                        <div>{formatISTDateTime(trade.timeOpen)}</div>
                      </td>

                      {/* Closed Time (IST) */}
                      <td className="py-3 pr-4 text-gray-300 text-[11px]">
                        <div>{formatISTDateTime(trade.timeClose)}</div>
                      </td>

                      {/* Duration */}
                      <td className="py-3 pr-4 text-gray-400 text-[11px]">
                        <div className="flex items-center gap-1">
                          <Clock className="w-3 h-3 text-gray-500" />
                          <span>{duration.text}</span>
                        </div>
                      </td>

                      {/* Entry -> Exit Price */}
                      <td className="py-3 pr-4 text-right text-gray-300 text-[11px]">
                        <div>${formatPrice(trade.entryPrice)}</div>
                        <div className="text-gray-500 text-[10px]">
                          → ${formatPrice(trade.closePrice)}
                        </div>
                      </td>

                      {/* Net PnL (After Fees) */}
                      <td className="py-3 pr-4 text-right">
                        <div className={`font-bold text-[12px] ${isProfit ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {isProfit ? '+' : '-'}{currencySymbol}{Math.abs(trade.profit).toFixed(2)}
                        </div>
                        <div className={`text-[10px] ${isProfit ? 'text-emerald-500/80' : 'text-rose-500/80'}`}>
                          {isProfit ? '+' : ''}{(trade.pctReturn || 0).toFixed(2)}%
                        </div>
                        {(typeof trade.grossProfit === 'number' || typeof trade.totalFees === 'number') && (
                          <div
                            className="text-[9.5px] text-gray-400 whitespace-nowrap"
                            title={typeof trade.feeEntry === 'number' || typeof trade.feeExit === 'number'
                              ? `Entry: ${currencySymbol}${(trade.feeEntry ?? 0).toFixed(2)} | Exit: ${currencySymbol}${(trade.feeExit ?? 0).toFixed(2)} | Funding: ${currencySymbol}${(trade.fundingFee ?? 0).toFixed(2)}`
                              : 'Gross P&L minus brokerage, 18% GST, and funding fees'}
                          >
                            G:{(trade.grossProfit ?? trade.profit) >= 0 ? '+' : '-'}{currencySymbol}{Math.abs(trade.grossProfit ?? trade.profit).toFixed(2)} · <span className={(trade.totalFees ?? 0) >= 0 ? 'text-amber-300/90' : 'text-emerald-300/90'}>F:{(trade.totalFees ?? 0) >= 0 ? `-${currencySymbol}${(trade.totalFees ?? 0).toFixed(2)}` : `+${currencySymbol}${Math.abs(trade.totalFees ?? 0).toFixed(2)}`}</span>
                          </div>
                        )}
                      </td>

                      {/* Exit Reason with full badge & outcome */}
                      <td className="py-3 pr-4 text-center">
                        <div className="flex flex-col items-center gap-1">
                          {getTradeOutcomeBadge((trade as any).tradeOutcome)}
                          {getExitReasonBadge(trade.exitReason, isProfit)}
                          {trade.manualCloseReason && (
                            <span className="text-[9px] text-amber-300/90 max-w-[180px] truncate" title={trade.manualCloseReason}>
                              {trade.manualCloseReason}
                            </span>
                          )}
                          {getOutcomeClassificationBadge((trade as any).outcomeClassification)}
                          {(trade as any).mae !== undefined && (
                            <span className="text-[9px] font-mono text-rose-400 font-medium">
                              MAE: -${formatPrice((trade as any).mae)}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Score at Entry */}
                      <td className="py-3 text-right text-gray-400 text-[11px]">
                        {trade.scoreAtEntry ? (
                          <span className="font-bold text-gray-300">
                            {trade.scoreAtEntry}
                          </span>
                        ) : (
                          <span className="text-gray-600">-</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination Controls */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-gray-800 pt-3 text-xs font-mono text-gray-400">
              <span>
                Page {currentPage} of {totalPages} ({filteredAndSortedLogs.length} total entries)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={currentPage === 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  className="px-2.5 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-200 disabled:opacity-40 transition-all cursor-pointer disabled:cursor-not-allowed"
                >
                  Prev
                </button>
                <button
                  type="button"
                  disabled={currentPage === totalPages}
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  className="px-2.5 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-200 disabled:opacity-40 transition-all cursor-pointer disabled:cursor-not-allowed"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
