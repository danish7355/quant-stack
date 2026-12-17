/**
 * Phase 3C Live Feed & Production-Isolation Verification Script
 *
 * Executes one strictly read-only live shadow evaluation cycle against live Binance Futures
 * public endpoints (klines + L2 depth + funding rate), verifies isolated disk persistence under
 * data/shadow/, and prints structured diagnostic telemetry for the Phase 3C final report.
 */

import fs from 'fs';
import path from 'path';
import { shadowValidationRunner } from '../server/shadow/shadowRunner';

async function main() {
  try {
    console.log('=== PHASE 3C: LIVE READ-ONLY SHADOW EVALUATION CYCLE ===');
    const summary = await shadowValidationRunner.runEvaluationCycle();

    console.log('\n[System Status]');
    console.log(
      JSON.stringify(
        {
          executionMode: summary.executionMode,
          lastCycleAtIso: summary.lastCycleAtIso,
          lastCycleDurationMs: summary.lastCycleDurationMs,
          lastError: summary.lastError,
          btcMacroRegimeProdExact: summary.liveTelemetry?.btcMacroRegimeProdExact,
          btcMacroRegimeExpRangeFix: summary.liveTelemetry?.btcMacroRegimeExpRangeFix,
          btcMacroColor: summary.liveTelemetry?.btcMacroColor,
        },
        null,
        2
      )
    );

    console.log('\n[Live L2 Order-Book & MTF Telemetry Across 8-Coin Universe]');
    if (summary.liveTelemetry) {
      for (const sym of Object.values(summary.liveTelemetry.symbols)) {
        const ob = sym.orderBook;
        console.log(
          `  ${sym.symbol.padEnd(9)} | 1H/4H/1D=${sym.mtfContext.tf1h.trendDirection[0]}/${sym.mtfContext.tf4h.trendDirection[0]}/${sym.mtfContext.tf1d.trendDirection[0]} | ` +
            `Regime(Prod/Exp)=${sym.coinRegimeProdExact}/${sym.coinRegimeExpRangeFix} | ` +
            `Bid/Ask=${ob.bestBid}/${ob.bestAsk} | Spread=${ob.spreadBps}bps | ` +
            `Top20Depth=$${ob.askDepthTop20Usd?.toFixed(0)} | EstImpact($1k)=${ob.estimatedMarketImpactBps}bps | ` +
            `Fund8h=${ob.observedFundingRate8hPct}%`
        );
      }
    }

    console.log('\n[Independent Shadow Portfolio Snapshots]');
    for (const [id, rep] of Object.entries(summary.portfolios)) {
      console.log(
        `  ${id.padEnd(22)} | role=${rep.role.padEnd(24)} | bars=${rep.counters.barsEvaluated} | ` +
          `accSig=${rep.counters.acceptedSignals} | rejSig=${rep.counters.rejectedSignals} | ` +
          `pend=${rep.pendingOrders.length} | open=${rep.openPositions.length} | closed=${rep.overall.trades} | ` +
          `status=${rep.forwardValidation.status}`
      );
      if (Object.keys(rep.rejectReasonCounts).length > 0) {
        console.log(`    rejectReasons: ${JSON.stringify(rep.rejectReasonCounts)}`);
      }
    }

    const shadowDir = path.join(process.cwd(), 'data', 'shadow');
    const createdEntries = fs.existsSync(shadowDir) ? fs.readdirSync(shadowDir) : [];
    console.log('\n[Isolated Storage Verification: data/shadow/]', createdEntries);
  } finally {
    shadowValidationRunner.stop();
    process.exit(0);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
