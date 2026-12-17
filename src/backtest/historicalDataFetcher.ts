/**
 * Historical Binance Futures Kline Fetcher, Multi-Timeframe Builder & Dataset Validator (Phase 3A/3B)
 *
 * Fetches strictly CLOSED historical candles from Binance Futures public REST API
 * (`https://fapi.binance.com/fapi/v1/klines`), normalizes timestamps to Unix SECONDS,
 * caches locally under `.backtest_cache/` (outside `data/` so live bot state is untouched),
 * and validates alignment, gaps, duplicates, warmup, and macro regime coverage.
 */

import fs from 'fs';
import path from 'path';
import { Candle } from '../utils/strategies/liquiditySweepReversal';
import { parseTimeframeToMs } from '../utils/candles';
import { ReplayDataset } from './replayEngine';
import { computeCausalRegimeSnapshot } from './adapters';

const BINANCE_FAPI_BASE = 'https://fapi.binance.com/fapi/v1/klines';
const CACHE_DIR = path.join(process.cwd(), '.backtest_cache');

function ensureCacheDir(): void {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }
}

export async function fetchBinanceFuturesKlines(
  symbol: string,
  interval: string,
  daysBack: number,
  options: { useCache?: boolean; endTimeMs?: number } = {}
): Promise<Candle[]> {
  const useCache = options.useCache !== false;
  const intervalMs = parseTimeframeToMs(interval);
  const nowClosedBoundaryMs =
    (options.endTimeMs ?? Date.now()) - ((options.endTimeMs ?? Date.now()) % intervalMs);
  const startTimeMs = nowClosedBoundaryMs - daysBack * 24 * 60 * 60 * 1000;

  ensureCacheDir();
  const dayKey = new Date(nowClosedBoundaryMs).toISOString().slice(0, 10);
  const cacheFile = path.join(CACHE_DIR, `${symbol}_${interval}_${daysBack}d_${dayKey}.json`);

  if (useCache && fs.existsSync(cacheFile)) {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    if (Array.isArray(cached) && cached.length > 50) {
      return cached;
    }
  }

  const all: Candle[] = [];
  let cursorMs = startTimeMs;
  const limit = 1500;
  let guard = 0;
  const maxPages = Math.max(40, Math.ceil((daysBack * 86_400_000) / (intervalMs * limit)) + 5);

  while (cursorMs < nowClosedBoundaryMs - intervalMs && guard < maxPages) {
    guard++;
    const url =
      `${BINANCE_FAPI_BASE}?symbol=${encodeURIComponent(symbol)}` +
      `&interval=${encodeURIComponent(interval)}` +
      `&startTime=${cursorMs}&endTime=${nowClosedBoundaryMs - 1}&limit=${limit}`;

    let raw: any[] | null = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const resp = await fetch(url);
      if (resp.ok) {
        raw = await resp.json();
        break;
      }
      if (resp.status === 429 || resp.status >= 500) {
        const retryAfterSec = Number(resp.headers.get('retry-after') || 0);
        const waitMs = Math.max(retryAfterSec * 1000, attempt * 3000);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      throw new Error(`Binance klines HTTP ${resp.status} for ${symbol} ${interval}`);
    }
    if (!Array.isArray(raw) || raw.length === 0) break;

    for (const row of raw) {
      const openTimeMs = Number(row[0]);
      const closeTimeMs = Number(row[6]);
      // Strictly closed candles only
      if (closeTimeMs >= nowClosedBoundaryMs) continue;
      all.push({
        time: Math.floor(openTimeMs / 1000),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
      });
    }

    const lastOpenMs = Number(raw[raw.length - 1][0]);
    if (lastOpenMs <= cursorMs) break;
    cursorMs = lastOpenMs + intervalMs;

    // Gentle pacing to avoid rate limits
    await new Promise(r => setTimeout(r, 120));
  }

  // Deduplicate by timestamp and sort ascending
  const byTime = new Map<number, Candle>();
  for (const c of all) {
    byTime.set(c.time, c);
  }
  const deduped = Array.from(byTime.values()).sort((a, b) => a.time - b.time);

  if (useCache && deduped.length > 0) {
    fs.writeFileSync(cacheFile, JSON.stringify(deduped));
  }

  return deduped;
}

export async function buildReplayDatasets(
  symbols: string[],
  daysBack: number = 60,
  options: { useCache?: boolean; endTimeMs?: number } = {}
): Promise<{
  datasets: ReplayDataset[];
  btcMeta: { bars15m: number; bars1h: number; bars4h: number; startIso: string; endIso: string };
}> {
  const res = await buildMultiTimeframeReplayDatasets(symbols, {
    timeframe: '15m',
    daysBack,
    ...options,
  });
  return {
    datasets: res.datasets,
    btcMeta: {
      bars15m: res.btcMeta.execBars,
      bars1h: res.btcMeta.dirBars,
      bars4h: res.btcMeta.macroBars,
      startIso: res.btcMeta.startIso,
      endIso: res.btcMeta.endIso,
    },
  };
}

/**
 * Builds synchronized multi-timeframe datasets:
 * - timeframe === '15m': exec=15m, dir=1h (+15d warmup), macro=4h (+40d warmup)
 * - timeframe === '1h' : exec=1h,  dir=4h (+40d warmup), macro=1d (+90d warmup)
 */
export async function buildMultiTimeframeReplayDatasets(
  symbols: string[],
  options: {
    timeframe: '15m' | '1h';
    daysBack: number;
    useCache?: boolean;
    endTimeMs?: number;
  }
): Promise<{
  datasets: ReplayDataset[];
  btcMeta: {
    execTf: string;
    dirTf: string;
    macroTf: string;
    execBars: number;
    dirBars: number;
    macroBars: number;
    startIso: string;
    endIso: string;
  };
}> {
  const { timeframe, daysBack, useCache, endTimeMs } = options;
  const dirTf = timeframe === '15m' ? '1h' : '4h';
  const macroTf = timeframe === '15m' ? '4h' : '1d';
  const dirExtraDays = timeframe === '15m' ? 15 : 40;
  const macroExtraDays = timeframe === '15m' ? 40 : 100;

  const fetchOpts = { useCache, endTimeMs };

  const btcExec = await fetchBinanceFuturesKlines('BTCUSDT', timeframe, daysBack, fetchOpts);
  const btcDir = await fetchBinanceFuturesKlines('BTCUSDT', dirTf, daysBack + dirExtraDays, fetchOpts);
  const btcMacro = await fetchBinanceFuturesKlines('BTCUSDT', macroTf, daysBack + macroExtraDays, fetchOpts);

  const datasets: ReplayDataset[] = [];
  for (const sym of symbols) {
    const execCandles =
      sym === 'BTCUSDT' ? btcExec : await fetchBinanceFuturesKlines(sym, timeframe, daysBack, fetchOpts);
    const htfDirCandles =
      sym === 'BTCUSDT' ? btcDir : await fetchBinanceFuturesKlines(sym, dirTf, daysBack + dirExtraDays, fetchOpts);
    const htfMacroCandles =
      sym === 'BTCUSDT' ? btcMacro : await fetchBinanceFuturesKlines(sym, macroTf, daysBack + macroExtraDays, fetchOpts);

    datasets.push({
      symbol: sym,
      timeframe,
      directionTimeframe: dirTf,
      macroTimeframe: macroTf,
      execCandles,
      htf1hCandles: htfDirCandles,
      htf4hCandles: htfMacroCandles,
      btcExecCandles: btcExec,
      btc1hCandles: btcDir,
      btc4hCandles: btcMacro,
    });
  }

  const startIso = btcExec.length > 0 ? new Date(btcExec[0].time * 1000).toISOString() : '';
  const endIso = btcExec.length > 0 ? new Date(btcExec[btcExec.length - 1].time * 1000).toISOString() : '';

  return {
    datasets,
    btcMeta: {
      execTf: timeframe,
      dirTf,
      macroTf,
      execBars: btcExec.length,
      dirBars: btcDir.length,
      macroBars: btcMacro.length,
      startIso,
      endIso,
    },
  };
}

export interface SymbolValidationReport {
  symbol: string;
  execBars: number;
  dirBars: number;
  macroBars: number;
  startIso: string;
  endIso: string;
  missingExecBars: number;
  duplicateTimestamps: number;
  corruptOhlcBars: number;
  warmupDirBarsBeforeExecStart: number;
  warmupMacroBarsBeforeExecStart: number;
}

export interface DatasetValidationReport {
  timeframe: string;
  directionTimeframe: string;
  macroTimeframe: string;
  symbolCount: number;
  commonStartIso: string;
  commonEndIso: string;
  commonDays: number;
  totalMissingBars: number;
  totalDuplicateBars: number;
  totalCorruptBars: number;
  btcMacroPriceReturnPct: number;
  btcMaxDrawdownPct: number;
  btcRegimeDistributionPct: Record<string, number>;
  symbols: SymbolValidationReport[];
  survivorshipBiasNote: string;
}

export function validateReplayDatasets(datasets: ReplayDataset[]): DatasetValidationReport {
  if (datasets.length === 0) {
    return {
      timeframe: '15m',
      directionTimeframe: '1h',
      macroTimeframe: '4h',
      symbolCount: 0,
      commonStartIso: '',
      commonEndIso: '',
      commonDays: 0,
      totalMissingBars: 0,
      totalDuplicateBars: 0,
      totalCorruptBars: 0,
      btcMacroPriceReturnPct: 0,
      btcMaxDrawdownPct: 0,
      btcRegimeDistributionPct: {},
      symbols: [],
      survivorshipBiasNote: '',
    };
  }

  const execTf = datasets[0].timeframe || '15m';
  const dirTf = datasets[0].directionTimeframe || (execTf === '1h' ? '4h' : '1h');
  const macroTf = datasets[0].macroTimeframe || (execTf === '1h' ? '1d' : '4h');
  const execStepSec = Math.round(parseTimeframeToMs(execTf) / 1000);

  let commonStartSec = 0;
  let commonEndSec = Infinity;
  let totalMissing = 0;
  let totalDupes = 0;
  let totalCorrupt = 0;
  const symbolReports: SymbolValidationReport[] = [];

  for (const ds of datasets) {
    const c = ds.execCandles;
    if (c.length === 0) continue;
    const firstT = c[0].time;
    const lastT = c[c.length - 1].time;
    if (firstT > commonStartSec) commonStartSec = firstT;
    if (lastT < commonEndSec) commonEndSec = lastT;

    let missing = 0;
    let dupes = 0;
    let corrupt = 0;
    for (let i = 0; i < c.length; i++) {
      const b = c[i];
      if (
        !Number.isFinite(b.open) || !Number.isFinite(b.high) || !Number.isFinite(b.low) || !Number.isFinite(b.close) ||
        b.open <= 0 || b.high <= 0 || b.low <= 0 || b.close <= 0 ||
        b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close) || b.high < b.low
      ) {
        corrupt++;
      }
      if (i > 0) {
        const dt = b.time - c[i - 1].time;
        if (dt === 0) dupes++;
        else if (dt > execStepSec) missing += Math.round(dt / execStepSec) - 1;
      }
    }

    const warmupDir = (ds.htf1hCandles || []).filter(h => h.time < firstT).length;
    const warmupMacro = (ds.htf4hCandles || []).filter(h => h.time < firstT).length;

    totalMissing += missing;
    totalDupes += dupes;
    totalCorrupt += corrupt;

    symbolReports.push({
      symbol: ds.symbol,
      execBars: c.length,
      dirBars: (ds.htf1hCandles || []).length,
      macroBars: (ds.htf4hCandles || []).length,
      startIso: new Date(firstT * 1000).toISOString(),
      endIso: new Date(lastT * 1000).toISOString(),
      missingExecBars: missing,
      duplicateTimestamps: dupes,
      corruptOhlcBars: corrupt,
      warmupDirBarsBeforeExecStart: warmupDir,
      warmupMacroBarsBeforeExecStart: warmupMacro,
    });
  }

  // BTC macro path & regime coverage across the common period
  const btcDir = (datasets[0].btc1hCandles || []).filter(b => b.time >= commonStartSec && b.time <= commonEndSec);
  const btcExec = (datasets[0].btcExecCandles || []).filter(b => b.time >= commonStartSec && b.time <= commonEndSec);
  let btcReturnPct = 0;
  let btcMaxDdPct = 0;
  if (btcExec.length >= 2) {
    btcReturnPct = ((btcExec[btcExec.length - 1].close - btcExec[0].close) / btcExec[0].close) * 100;
    let peak = btcExec[0].close;
    for (const b of btcExec) {
      if (b.close > peak) peak = b.close;
      const dd = ((peak - b.close) / peak) * 100;
      if (dd > btcMaxDdPct) btcMaxDdPct = dd;
    }
  }

  const regimeCounts: Record<string, number> = {};
  let sampledRegimes = 0;
  const fullBtcDir = datasets[0].btc1hCandles || [];
  const sampleStep = Math.max(1, Math.floor(fullBtcDir.length / 400));
  for (let i = 60; i < fullBtcDir.length; i += sampleStep) {
    if (fullBtcDir[i].time < commonStartSec || fullBtcDir[i].time > commonEndSec) continue;
    const snap = computeCausalRegimeSnapshot(fullBtcDir.slice(Math.max(0, i - 119), i + 1), {}, 'EXPERIMENTAL_RANGE_FIX');
    regimeCounts[snap.regime] = (regimeCounts[snap.regime] || 0) + 1;
    sampledRegimes++;
  }
  const btcRegimeDistributionPct: Record<string, number> = {};
  for (const [reg, cnt] of Object.entries(regimeCounts)) {
    btcRegimeDistributionPct[reg] = Number(((cnt / Math.max(1, sampledRegimes)) * 100).toFixed(1));
  }

  const commonDays = commonEndSec > commonStartSec ? Number(((commonEndSec - commonStartSec) / 86400).toFixed(1)) : 0;

  return {
    timeframe: execTf,
    directionTimeframe: dirTf,
    macroTimeframe: macroTf,
    symbolCount: datasets.length,
    commonStartIso: commonStartSec > 0 ? new Date(commonStartSec * 1000).toISOString() : '',
    commonEndIso: Number.isFinite(commonEndSec) ? new Date(commonEndSec * 1000).toISOString() : '',
    commonDays,
    totalMissingBars: totalMissing,
    totalDuplicateBars: totalDupes,
    totalCorruptBars: totalCorrupt,
    btcMacroPriceReturnPct: Number(btcReturnPct.toFixed(2)),
    btcMaxDrawdownPct: Number(btcMaxDdPct.toFixed(2)),
    btcRegimeDistributionPct,
    symbols: symbolReports,
    survivorshipBiasNote:
      'Selected universe consists of top liquid, continuously listed Binance USDT-M perpetuals (established > 2 years). Excludes delisted or collapsed low-cap coins (e.g. small-cap CoinSwitch listings), introducing moderate positive survivorship bias relative to live dynamic altcoin scanning.',
  };
}
