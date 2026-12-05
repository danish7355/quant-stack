import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';

// Mock all external I/O (Firestore, disk persistence, PriceStream WS, Telegram) so tests are 100% isolated
vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, name) => ({ path: name })),
  doc: vi.fn((_dbOrCol, colOrId, maybeId) => ({ path: maybeId ? `${colOrId}/${maybeId}` : String(colOrId) })),
  query: vi.fn(() => ({})),
  where: vi.fn(() => ({})),
  getDocs: vi.fn(async () => ({ docs: [] })),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => null })),
  setDoc: vi.fn(async () => undefined),
  updateDoc: vi.fn(async () => undefined),
  deleteDoc: vi.fn(async () => undefined),
  writeBatch: vi.fn(() => ({
    set: vi.fn().mockReturnThis(),
    commit: vi.fn(async () => undefined)
  }))
}));

vi.mock('../../server/firebase.js', () => ({
  db: {}
}));

vi.mock('../../server/services/firestoreSafe.js', () => ({
  isQuotaExhausted: vi.fn(() => true),
  isQuotaError: vi.fn(() => false),
  markQuotaExhausted: vi.fn(),
  readLocalJson: vi.fn((_file: string, def: any) => def),
  writeLocalJson: vi.fn(() => true),
  appendLocalJsonl: vi.fn(() => true),
  getRecentTradeLogsFromDisk: vi.fn(() => []),
  loadAllTradeLogsFromStore: vi.fn(async () => []),
  syncTradeLogsWithFirestore: vi.fn(async () => []),
  safeSetDoc: vi.fn(async () => ({ success: true, isQuotaExhausted: false })),
  safeUpdateDoc: vi.fn(async () => ({ success: true, isQuotaExhausted: false })),
  safeDeleteDoc: vi.fn(async () => ({ success: true, isQuotaExhausted: false })),
  safeGetDoc: vi.fn(async () => ({ success: true, exists: false, data: null })),
  safeGetDocs: vi.fn(async () => ({ success: true, docs: [] }))
}));

vi.mock('../../server/services/PriceStream.js', () => ({
  priceStream: {
    subscribe: vi.fn(),
    getPrice: vi.fn(() => 0),
    getAllPrices: vi.fn(() => new Map()),
    isConnected: vi.fn(() => true)
  }
}));

vi.mock('../../server/services/TelegramService.js', () => ({
  telegramService: {
    updateConfig: vi.fn(),
    updateSettings: vi.fn(),
    notifyEntry: vi.fn(async () => undefined),
    notifyClose: vi.fn(async () => undefined),
    notifyPartialTp: vi.fn(async () => undefined),
    notifyTradeOpen: vi.fn(async () => undefined),
    notifyTradeOpened: vi.fn(async () => undefined),
    notifyTradeClosed: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => undefined)
  }
}));

import { oms } from '../../server/services/OMS';
import { positionMonitor } from '../../server/services/PositionMonitor';
import { executionAdapter } from '../../server/services/ExecutionAdapter';
import { coinDcxSimulator } from '../../server/services/CoinDcxSimulator';
import { riskManager } from '../../server/services/RiskManager';
import { autoTrader } from '../../server/services/AutoTrader';

describe('Paper vs Live Mode Parity (Profit-Focused & Capital-Preserving)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    for (const p of [...positionMonitor.getActivePositions()]) {
      positionMonitor.removePosition(p.id);
    }
    riskManager.updateSettings({
      maxTotalExposurePct: 100,
      maxDailyLossPct: 50,
      maxDrawdownPct: 50,
      maxConsecutiveLosses: 10,
      riskPerTradePct: 5
    });
    riskManager.updateCurrentExposure(0);
    vi.spyOn(fs, 'appendFileSync').mockImplementation(() => undefined);
    oms.isEngineActive = () => true;
    coinDcxSimulator.setSimulatedBalance(5000);
    coinDcxSimulator.setFeeSchedule(0.05, 18);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const p of [...positionMonitor.getActivePositions()]) {
      positionMonitor.removePosition(p.id);
    }
  });

  it('Live mode NEVER creates a phantom position when exchange credentials are invalid', async () => {
    vi.spyOn(executionAdapter, 'getIsLive').mockReturnValue(true);
    vi.spyOn(executionAdapter, 'getExchangeProvider').mockReturnValue('COINSWITCH');
    vi.spyOn(executionAdapter, 'getMarginCurrency').mockReturnValue('INR');
    vi.spyOn(executionAdapter, 'getUsdtToInrRate').mockReturnValue(100);
    vi.spyOn(executionAdapter, 'getLastLiveBalance').mockReturnValue({
      availableBalance: 2000,
      futuresInr: 2000,
      walletBalance: 2000
    } as any);
    vi.spyOn(executionAdapter, 'getAvailableFuturesMarginInr').mockReturnValue(2000);
    vi.spyOn(executionAdapter, 'formatQuantity').mockImplementation((_s, q) => Number(q.toFixed(4)));
    vi.spyOn(executionAdapter, 'ensureCoinDcxMinQuantity').mockImplementation((_s, q) => Math.max(q, 0.1));
    vi.spyOn(executionAdapter, 'getMaxAllowedLeverage').mockReturnValue(20);
    vi.spyOn(executionAdapter, 'getExchangeInfoCache').mockReturnValue({ SOLUSDT: { stepSize: 0.01 } } as any);
    const marketSpy = vi.spyOn(executionAdapter, 'createMarketOrder');

    executionAdapter.isValidCoinSwitchCredentials = false;
    executionAdapter.coinswitchCredentialError = 'API key expired';

    oms.getSettings = () => ({
      tradingMode: 'LIVE',
      exchangeProvider: 'COINSWITCH',
      coindcxMarginCurrency: 'INR',
      maxTradeMarginInr: 500,
      maxTradeRiskInr: 150
    });
    oms.getEffectiveAccountEquity = () => 2000;

    const result = await oms.placeOrder('SOLUSDT', 'LONG', 100, 85, 1.0, {
      sl: 98,
      tp1: 104,
      tp2: 108,
      tp3: 112,
      allocatedBalance: 200,
      leverage: 10,
      strategy: 'TREND_PULLBACK'
    });

    expect(result).toBeNull();
    expect(marketSpy).not.toHaveBeenCalled();
    expect(positionMonitor.getActivePositions()).toHaveLength(0);
  });

  it('Live mode preserves multi-tier Fib/TP runners by placing ceiling TP (not 100%-qty TP1) and syncs actual fill price & qty', async () => {
    vi.spyOn(executionAdapter, 'getIsLive').mockReturnValue(true);
    vi.spyOn(executionAdapter, 'getExchangeProvider').mockReturnValue('COINSWITCH');
    vi.spyOn(executionAdapter, 'getMarginCurrency').mockReturnValue('INR');
    vi.spyOn(executionAdapter, 'getUsdtToInrRate').mockReturnValue(100);
    vi.spyOn(executionAdapter, 'getLastLiveBalance').mockReturnValue({
      availableBalance: 2000,
      futuresInr: 2000,
      walletBalance: 2000
    } as any);
    vi.spyOn(executionAdapter, 'getAvailableFuturesMarginInr').mockReturnValue(2000);
    vi.spyOn(executionAdapter, 'formatQuantity').mockImplementation((_s, q) => Number(q.toFixed(4)));
    vi.spyOn(executionAdapter, 'ensureCoinDcxMinQuantity').mockImplementation((_s, q) => Math.max(q, 0.1));
    vi.spyOn(executionAdapter, 'getMaxAllowedLeverage').mockReturnValue(20);
    vi.spyOn(executionAdapter, 'getExchangeInfoCache').mockReturnValue({ SOLUSDT: { stepSize: 0.01 } } as any);

    executionAdapter.isValidCoinSwitchCredentials = true;
    executionAdapter.coinswitchCredentialError = null;

    const createMarketSpy = vi.spyOn(executionAdapter, 'createMarketOrder').mockResolvedValue({
      id: 'ord_live_1',
      filled_quantity: 0.22,
      avg_price: 100.5
    } as any);
    const createStopSpy = vi.spyOn(executionAdapter, 'createStopMarketOrder').mockResolvedValue({ id: 'sl_1' } as any);
    const createTpSpy = vi.spyOn(executionAdapter, 'createTakeProfitMarketOrder').mockResolvedValue({ id: 'tp_final_1' } as any);

    oms.getSettings = () => ({
      tradingMode: 'LIVE',
      exchangeProvider: 'COINSWITCH',
      coindcxMarginCurrency: 'INR',
      maxTradeMarginInr: 500,
      maxTradeRiskInr: 150,
      tp1ClosePct: 40,
      tp2ClosePct: 30,
      tp3ClosePct: 30,
      fibScalingEnabled: true,
      fibScalingOverrideTp: true,
      fibScaleTiers: [
        { id: 'fib_1618', level: 1.618, label: 'Fib 1.618', closePct: 30, enabled: true, lockSlMode: 'BREAKEVEN' },
        { id: 'fib_2618', level: 2.618, label: 'Fib 2.618', closePct: 35, enabled: true, lockSlMode: 'PREV_TIER' },
        { id: 'fib_4000', level: 4.0, label: 'Fib 4.0', closePct: 35, enabled: true, lockSlMode: 'PREV_TIER' }
      ]
    });
    oms.getEffectiveAccountEquity = () => 2000;

    const placed = await oms.placeOrder('SOLUSDT', 'LONG', 100, 90, 1.0, {
      sl: 98,
      tp1: 104,
      tp2: 108,
      tp3: 112,
      allocatedBalance: 200,
      leverage: 10,
      strategy: 'TREND_PULLBACK'
    });

    expect(placed).not.toBeNull();
    expect(createMarketSpy).toHaveBeenCalledTimes(1);
    expect(createStopSpy).toHaveBeenCalledWith('SOLUSDT', 'sell', 0.22, 98, expect.any(String), 10);

    // Must place ceiling TP at final target (TP3 $112 or higher Fib), NOT 100%-qty TP1 ($104)
    expect(createTpSpy).toHaveBeenCalledTimes(1);
    const tpPriceArg = createTpSpy.mock.calls[0][3];
    expect(tpPriceArg).toBeGreaterThanOrEqual(112);
    expect(tpPriceArg).not.toBe(104);

    // Synced actual live fill price & quantity onto monitored position
    const monitored = positionMonitor.getActivePositions()[0];
    expect(monitored).toBeDefined();
    expect(monitored.entry_price).toBe(100.5);
    expect(monitored.quantity).toBe(0.22);
  });

  it('Live closePosition uses actual live close fill price and cancels orphaned SL/TP bracket orders', async () => {
    vi.spyOn(executionAdapter, 'getIsLive').mockReturnValue(true);
    vi.spyOn(executionAdapter, 'getExchangeProvider').mockReturnValue('COINSWITCH');
    vi.spyOn(executionAdapter, 'getMarginCurrency').mockReturnValue('INR');
    vi.spyOn(executionAdapter, 'getUsdtToInrRate').mockReturnValue(100);
    vi.spyOn(executionAdapter, 'getLastLiveBalance').mockReturnValue({
      availableBalance: 2000,
      futuresInr: 2000
    } as any);

    const closeMarketSpy = vi.spyOn(executionAdapter, 'closeMarketPosition').mockResolvedValue({
      id: 'close_1',
      avg_price: 105.25
    } as any);
    const fetchOpenSpy = vi.spyOn(executionAdapter, 'fetchOpenOrders').mockResolvedValue([
      { orderId: 'sl_orphan_1', symbol: 'SOLUSDT', type: 'STOP_MARKET', stopPrice: 98 },
      { orderId: 'tp_orphan_2', symbol: 'SOLUSDT', type: 'TAKE_PROFIT_MARKET', stopPrice: 112 },
      { orderId: 'other_coin_3', symbol: 'BTCUSDT', type: 'STOP_MARKET', stopPrice: 60000 }
    ]);
    const cancelSpy = vi.spyOn(executionAdapter, 'cancelOrder').mockResolvedValue({ success: true } as any);

    positionMonitor.addPosition({
      id: 'pos_live_close_test',
      symbol: 'SOLUSDT',
      direction: 'LONG',
      entry_price: 100,
      current_price: 105,
      quantity: 1,
      original_quantity: 1,
      leverage: 10,
      allocated_balance: 1000,
      original_allocated: 1000,
      tp1: 105,
      tp2: 108,
      tp3: 112,
      sl: 98,
      time_open: new Date().toISOString(),
      status: 'OPEN'
    });

    const closePnl = await oms.closePosition('pos_live_close_test', 105, 'TRAIL_BE');

    expect(closePnl).not.toBeNull();
    expect(closeMarketSpy).toHaveBeenCalledWith('SOLUSDT', 'sell', 1, undefined, 10);
    expect(fetchOpenSpy).toHaveBeenCalledWith('SOLUSDT');
    // Cancelled BOTH orphaned SOLUSDT orders, untouched BTCUSDT order
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(cancelSpy).toHaveBeenCalledWith('SOLUSDT', 'sl_orphan_1');
    expect(cancelSpy).toHaveBeenCalledWith('SOLUSDT', 'tp_orphan_2');
    // Used actual live close fill price (105.25 -> gross ₹525 before ~₹12.11 fees => net > ₹505)
    expect(closePnl).toBeGreaterThan(505);
  });

  it('Paper mode enforces strict free-margin guard and never inflates INR balance by usdtToInrRate', async () => {
    vi.spyOn(executionAdapter, 'getIsLive').mockReturnValue(false);
    vi.spyOn(executionAdapter, 'getExchangeProvider').mockReturnValue('COINSWITCH');
    vi.spyOn(executionAdapter, 'getMarginCurrency').mockReturnValue('INR');
    vi.spyOn(executionAdapter, 'getUsdtToInrRate').mockReturnValue(100);
    vi.spyOn(executionAdapter, 'formatQuantity').mockImplementation((_s, q) => Number(q.toFixed(4)));
    vi.spyOn(executionAdapter, 'ensureCoinDcxMinQuantity').mockImplementation((_s, q) => Math.max(q, 0.1));
    vi.spyOn(executionAdapter, 'getMaxAllowedLeverage').mockReturnValue(20);
    vi.spyOn(executionAdapter, 'getExchangeInfoCache').mockReturnValue({ SOLUSDT: { stepSize: 0.01 } } as any);

    oms.getSettings = () => ({
      tradingMode: 'PAPER',
      exchangeProvider: 'COINSWITCH',
      coindcxMarginCurrency: 'INR',
      maxTradeMarginInr: 1000,
      maxTradeRiskInr: 300
    });
    oms.getEffectiveAccountEquity = () => 50; // Only ₹50 free equity available

    // 1. Trying to allocate ₹300 margin (min ₹100) with only ₹50 free equity -> MUST reject in Paper mode just like Live
    await expect(
      oms.placeOrder('SOLUSDT', 'LONG', 100, 85, 1.0, {
        sl: 98,
        tp1: 104,
        allocatedBalance: 300,
        leverage: 10,
        strategy: 'TREND_PULLBACK'
      })
    ).rejects.toThrow(/Insufficient free margin/i);

    // 2. With ₹100 equity and ₹100 allocated margin -> RiskManager sees 100% exposure (NOT 1% from buggy * usdtToInrRate inflation)
    oms.getEffectiveAccountEquity = () => 100;
    await expect(
      oms.placeOrder('SOLUSDT', 'LONG', 100, 85, 1.0, {
        sl: 98,
        tp1: 104,
        allocatedBalance: 100,
        leverage: 10,
        strategy: 'TREND_PULLBACK'
      })
    ).rejects.toThrow(/Exposure limit exceeded/i);

    expect(positionMonitor.getActivePositions()).toHaveLength(0);
  });

  it('AutoTrader.getEffectiveAccountEquity returns 0 in Live mode when balance is 0/unfetched, and deducts open margin in Paper mode', () => {
    autoTrader.settings = {
      ...autoTrader.settings,
      exchangeProvider: 'COINSWITCH',
      coindcxDemoBalanceInr: 5000,
      coindcxStartingBalanceInr: 5000
    };

    // 1. Live mode with unfetched balance -> strictly 0 (never fabricates ₹5,000 paper balance)
    const isLiveSpy = vi.spyOn(executionAdapter, 'getIsLive').mockReturnValue(true);
    vi.spyOn(executionAdapter, 'isInrProvider').mockReturnValue(true);
    const liveBalSpy = vi.spyOn(executionAdapter, 'getLastLiveBalance').mockReturnValue(null);
    expect(autoTrader.getEffectiveAccountEquity()).toBe(0);

    // 2. Live mode with ₹0 available balance -> strictly 0
    liveBalSpy.mockReturnValue({ availableBalance: 0, walletBalance: 0 } as any);
    expect(autoTrader.getEffectiveAccountEquity()).toBe(0);

    // 3. Live mode with ₹3,250 real available balance -> ₹3,250
    liveBalSpy.mockReturnValue({ availableBalance: 3250, walletBalance: 3250 } as any);
    expect(autoTrader.getEffectiveAccountEquity()).toBe(3250);

    // 4. Paper mode with ₹5,000 wallet and ₹1,200 open margin -> ₹3,800 available equity
    isLiveSpy.mockReturnValue(false);
    coinDcxSimulator.setSimulatedBalance(5000);
    positionMonitor.addPosition({
      id: 'paper_open_1',
      symbol: 'ETHUSDT',
      direction: 'LONG',
      entry_price: 2000,
      current_price: 2020,
      quantity: 0.06,
      leverage: 10,
      allocated_balance: 1200,
      tp1: 2100,
      tp2: 2200,
      tp3: 2300,
      sl: 1960,
      time_open: new Date().toISOString(),
      status: 'OPEN'
    });
    expect(autoTrader.getEffectiveAccountEquity()).toBeCloseTo(3800, 1);
  });

  it('PositionMonitor syncs tightened ATR Trailing Stop to live exchange by replacing the old stop order', async () => {
    vi.spyOn(executionAdapter, 'getIsLive').mockReturnValue(true);
    const fetchOpenSpy = vi.spyOn(executionAdapter, 'fetchOpenOrders').mockResolvedValue([
      { orderId: 'old_sl_101', symbol: 'SOLUSDT', type: 'STOP_MARKET', stopPrice: 100.5 }
    ]);
    const cancelSpy = vi.spyOn(executionAdapter, 'cancelOrder').mockResolvedValue({ success: true } as any);
    const createStopSpy = vi.spyOn(executionAdapter, 'createStopMarketOrder').mockResolvedValue({ id: 'new_sl_102' } as any);

    positionMonitor.settings = {
      tradingMode: 'LIVE',
      useAtrTrailingStop: true,
      trailingStopActivation: 'TP1',
      trailingStopAtrMultiplier: 2.0,
      earlyBreakevenAtR: 0
    };

    positionMonitor.addPosition({
      id: 'pos_trail_live',
      symbol: 'SOLUSDT',
      direction: 'LONG',
      entry_price: 100,
      current_price: 105,
      quantity: 2,
      original_quantity: 2,
      leverage: 10,
      allocated_balance: 200,
      original_allocated: 200,
      tp1: 104,
      tp2: 112,
      tp3: 120,
      sl: 100.5,
      initial_sl: 98,
      entryAtr: 1,
      initialTpHit: true, // Post-TP1 runner phase where trailing stop actively locks profits
      trailing_stop_active: 1,
      extremeSinceEntry: 105,
      time_open: new Date().toISOString(),
      status: 'OPEN',
      strategy: 'ORDER_BLOCK'
    });

    // Price surges to $108 (>= TP1 $104) -> candidate SL = 108 - 2.0*1 = 106 > prior $100.5
    await (positionMonitor as any).evaluatePositions(new Map([['SOLUSDT', 108]]));

    // Wait briefly for the async exchange stop sync microtasks
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(fetchOpenSpy).toHaveBeenCalledWith('SOLUSDT');
    expect(cancelSpy).toHaveBeenCalledWith('SOLUSDT', 'old_sl_101');
    expect(createStopSpy).toHaveBeenCalledTimes(1);
    const syncedSl = createStopSpy.mock.calls[0][3];
    expect(syncedSl).toBeCloseTo(106, 2);
  });
});
