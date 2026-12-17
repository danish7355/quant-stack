/**
 * Phase 3C: Isolated Shadow Disk Persistence
 *
 * Strictly writes ONLY inside `<cwd>/data/shadow/` with independent per-portfolio folders:
 *   data/shadow/C6_SHADOW/{state.json, signals.jsonl, trades.jsonl}
 *   data/shadow/C8_SHADOW/{state.json, signals.jsonl, trades.jsonl}
 *   data/shadow/BASELINE_1H_PROD/{state.json, signals.jsonl, trades.jsonl}
 *   data/shadow/OBS_REGIME_COIL_COMP/{state.json, signals.jsonl, trades.jsonl}
 *   data/shadow/OBS_REGIME_RANGE_V1/{state.json, signals.jsonl, trades.jsonl}
 *   data/shadow/live_market_telemetry.json
 *
 * ISOLATION GUARANTEE:
 * - Never reads or writes data/settings.json, data/trade_logs.jsonl, or Firestore.
 */

import fs from 'fs';
import path from 'path';
import type { ShadowPortfolioId } from '../../src/shadow/shadowConfigs';
import type {
  ShadowPortfolioPersistedState,
  ShadowSignalRecord,
  ShadowTradeRecord,
} from '../../src/shadow/shadowEngine';
import type { OrderBookDepthSnapshot, MultiTimeframeContextSnapshot } from '../../src/shadow/marketDataTelemetry';

export interface LiveSymbolTelemetrySnapshot {
  symbol: string;
  capturedAtIso: string;
  lastClosed1hBarTimeSec: number | null;
  lastClosed1hClose: number | null;
  forming1hOpen: number | null;
  coinRegimeProdExact: string;
  coinRegimeExpRangeFix: string;
  mtfContext: MultiTimeframeContextSnapshot;
  orderBook: OrderBookDepthSnapshot;
}

export interface LiveMarketTelemetryState {
  updatedAtIso: string;
  btcMacroRegimeProdExact: string;
  btcMacroRegimeExpRangeFix: string;
  btcMacroColor: string;
  symbols: Record<string, LiveSymbolTelemetrySnapshot>;
}

const SHADOW_ROOT_DIR = path.join(process.cwd(), 'data', 'shadow');

function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function portfolioDir(configId: ShadowPortfolioId, baseDir: string = SHADOW_ROOT_DIR): string {
  const dir = path.join(baseDir, configId);
  ensureDir(dir);
  return dir;
}

function readJsonl<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf-8');
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // Skip malformed partial lines safely
    }
  }
  return out;
}

function appendJsonl(filePath: string, records: unknown[]): void {
  if (!records || records.length === 0) return;
  const payload = records.map(r => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(filePath, payload, 'utf-8');
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

export class IsolatedShadowStorage {
  private readonly baseDir: string;

  constructor(baseDir: string = SHADOW_ROOT_DIR) {
    this.baseDir = baseDir;
    ensureDir(this.baseDir);
  }

  public loadState(configId: ShadowPortfolioId): ShadowPortfolioPersistedState | null {
    const filePath = path.join(portfolioDir(configId, this.baseDir), 'state.json');
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ShadowPortfolioPersistedState;
    } catch {
      return null;
    }
  }

  public saveState(configId: ShadowPortfolioId, state: ShadowPortfolioPersistedState): void {
    const filePath = path.join(portfolioDir(configId, this.baseDir), 'state.json');
    writeJsonAtomic(filePath, state);
  }

  public loadSignals(configId: ShadowPortfolioId): ShadowSignalRecord[] {
    const filePath = path.join(portfolioDir(configId, this.baseDir), 'signals.jsonl');
    return readJsonl<ShadowSignalRecord>(filePath);
  }

  public appendSignals(configId: ShadowPortfolioId, signals: ShadowSignalRecord[]): void {
    const filePath = path.join(portfolioDir(configId, this.baseDir), 'signals.jsonl');
    appendJsonl(filePath, signals);
  }

  public loadTrades(configId: ShadowPortfolioId): ShadowTradeRecord[] {
    const filePath = path.join(portfolioDir(configId, this.baseDir), 'trades.jsonl');
    return readJsonl<ShadowTradeRecord>(filePath);
  }

  public appendTrades(configId: ShadowPortfolioId, trades: ShadowTradeRecord[]): void {
    const filePath = path.join(portfolioDir(configId, this.baseDir), 'trades.jsonl');
    appendJsonl(filePath, trades);
  }

  public saveLiveTelemetry(telemetry: LiveMarketTelemetryState): void {
    ensureDir(this.baseDir);
    const filePath = path.join(this.baseDir, 'live_market_telemetry.json');
    writeJsonAtomic(filePath, telemetry);
  }

  public loadLiveTelemetry(): LiveMarketTelemetryState | null {
    const filePath = path.join(this.baseDir, 'live_market_telemetry.json');
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as LiveMarketTelemetryState;
    } catch {
      return null;
    }
  }
}

export const shadowStorage = new IsolatedShadowStorage();
