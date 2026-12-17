/**
 * Phase 3B Stage 1: Fetch, Cache & Validate 180d (15m/1h/4h) and 365d (1h/4h/1d) Historical Datasets
 */
import fs from 'fs';
import path from 'path';
import {
  buildMultiTimeframeReplayDatasets,
  validateReplayDatasets,
} from '../src/backtest/historicalDataFetcher';
import { ReplayDataset } from '../src/backtest/replayEngine';

export const PHASE3B_SYMBOLS = [
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'ADAUSDT',
];

async function main() {
  const now = Date.now();
  const anchorEndMs = now - (now % 3_600_000);

  console.log(`Loading/fetching 180d 15m/1h/4h datasets for ${PHASE3B_SYMBOLS.length} coins + BTCUSDT...`);
  const ds15m180 = await buildMultiTimeframeReplayDatasets(PHASE3B_SYMBOLS, {
    timeframe: '15m',
    daysBack: 180,
    useCache: true,
    endTimeMs: anchorEndMs,
  });
  const val15m180 = validateReplayDatasets(ds15m180.datasets);

  console.log(`Loading/fetching 365d 1h/4h/1d datasets (full 1-year multi-regime window)...`);
  const ds1h365 = await buildMultiTimeframeReplayDatasets(PHASE3B_SYMBOLS, {
    timeframe: '1h',
    daysBack: 365,
    useCache: true,
    endTimeMs: anchorEndMs,
  });
  const val1h365 = validateReplayDatasets(ds1h365.datasets);

  // Derive exact common 180d 1h slice from 365d 1h dataset (zero extra API requests!)
  const common180StartSec = Math.floor(new Date(val15m180.commonStartIso).getTime() / 1000);
  const ds1h180: ReplayDataset[] = ds1h365.datasets.map(d => ({
    ...d,
    execCandles: d.execCandles.filter(c => c.time >= common180StartSec),
    btcExecCandles: d.btcExecCandles?.filter(c => c.time >= common180StartSec),
  }));
  const val1h180 = validateReplayDatasets(ds1h180);

  const out = {
    anchorEndIso: new Date(anchorEndMs).toISOString(),
    symbols: PHASE3B_SYMBOLS,
    validation15m180: val15m180,
    validation1h180: val1h180,
    validation1h365: val1h365,
  };

  const outPath = path.join(process.cwd(), '.backtest_cache', 'phase3b_dataset_validation.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));

  console.log('\n=== DATASET VALIDATION SUMMARY ===');
  for (const [label, v] of [
    ['180d 15m (15m/1h/4h)', val15m180],
    ['180d 1h  (1h/4h/1d) ', val1h180],
    ['365d 1h  (1h/4h/1d) ', val1h365],
  ] as const) {
    console.log(
      `${label} | ${v.commonStartIso.slice(0, 10)}..${v.commonEndIso.slice(0, 10)} (${v.commonDays}d) | ` +
      `missing=${v.totalMissingBars} dupes=${v.totalDuplicateBars} corrupt=${v.totalCorruptBars} | ` +
      `BTC ret=${v.btcMacroPriceReturnPct}% maxDD=${v.btcMaxDrawdownPct}%`
    );
    console.log(`  BTC Regimes:`, v.btcRegimeDistributionPct);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
