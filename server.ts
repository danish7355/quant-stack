import express from "express";
import path from "path";
import fs from "fs";
import expressWs from "express-ws";
import { WebSocket } from "ws";
import { exec } from "child_process";
import { promisify } from "util";
const execAsync = promisify(exec);
import { db } from "./server/firebase.js";
import { collection, query, where, getDocs, orderBy, limit, writeBatch, deleteDoc, doc } from "firebase/firestore";
import { oms } from "./server/services/OMS.js";
import { executionAdapter } from "./server/services/ExecutionAdapter.js";
import { riskManager } from "./server/services/RiskManager.js";
import { priceStream } from "./server/services/PriceStream.js";
import { positionMonitor } from "./server/services/PositionMonitor.js";
import { telegramService } from "./server/services/TelegramService.js";
import { autoTrader } from "./server/services/AutoTrader.js";
import { coinDcxSimulator } from "./server/services/CoinDcxSimulator.js";
import { getSignalAudits, getAuditAnalytics } from "./server/services/SignalAuditService.js";
import { executionAnalyticsService, AnalyticsWindow } from "./server/services/ExecutionAnalyticsService.js";
import { isQuotaExhausted, getRecentTradeLogsFromDisk, loadAllTradeLogsFromStore, readLocalJson, writeLocalJson, syncTradeLogsWithFirestore, safeGetDocs } from "./server/services/firestoreSafe.js";
import { consolidateAndDeduplicateTradeLogs, deduplicateRawTradeLogs, analyzeTradeLogAccuracy } from "./src/shared/tradeLogUtils.js";
import { validateSettings, DEFAULT_SETTINGS } from "./src/shared/settingsSchema.js";
import { shadowValidationRunner } from "./server/shadow/shadowRunner.js";
import { ALL_SHADOW_PORTFOLIO_IDS, type ShadowPortfolioId } from "./src/shadow/shadowConfigs.js";

async function startServer() {
  const { app } = expressWs(express());
  
  const PORT = Number(process.env.PORT) || 3000;
  
  console.log(`🔥 Starting Trading Engine on port ${PORT}...`);

  // Ensure trade logs in Firestore and on-disk are bidirectionally synchronized
  syncTradeLogsWithFirestore().then(logs => {
    console.log(`✅ [Firestore] Trade logs synchronized across cloud and disk (${logs.length} trades loaded).`);
    autoTrader.loadRecentTradeHistory();
  }).catch(err => {
    console.warn(`⚠️ [Firestore] Trade logs sync notice:`, err?.message || err);
  });

  // Body parser
  app.use(express.json());

  // Secret keys definition
  const SECRET_KEYS = ['binanceApiKey', 'binanceApiSecret', 'telegramBotToken', 'coindcxApiKey', 'coindcxApiSecret', 'coinswitchApiKey', 'coinswitchApiSecret', 'githubPat'];

  // Credential Masking Helpers: return <key>Set: boolean and never the credentials
  const maskSecrets = (obj: any) => {
    if (!obj || typeof obj !== 'object') return obj;
    const clone = { ...obj };
    for (const k of SECRET_KEYS) {
      const isSet = Boolean(clone[k] && typeof clone[k] === 'string' && clone[k].trim() !== '' && clone[k] !== 'not set' && clone[k] !== 'set');
      clone[`${k}Set`] = (clone[`${k}Set`] !== undefined) ? Boolean(clone[`${k}Set`]) : isSet;
      delete clone[k];
    }
    return clone;
  };

  const unmaskPreservingSecrets = (payload: any, existingSettings: any) => {
    for (const k of SECRET_KEYS) {
      if (payload[k] === 'set' || payload[k] === 'not set' || payload[k] === '' || payload[k] === undefined || payload[k] === null) {
        if (existingSettings && existingSettings[k]) {
          payload[k] = existingSettings[k];
        } else {
          delete payload[k];
        }
      }
      delete payload[`${k}Set`];
    }
  };

  // HTTP Basic Auth from env APP_USER/APP_PASS on every /api route and /ws upgrade
  const appUser = process.env.APP_USER;
  const appPass = process.env.APP_PASS;

  if (!appUser || !appPass) {
    console.warn("⚠️ [SECURITY WARNING] APP_USER and/or APP_PASS are unset! Running API routes and WebSocket upgrades without Basic Auth.");
  }

  const basicAuthMiddleware = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path === '/api/health' || req.path === '/health') {
      return next();
    }
    if (!appUser || !appPass) {
      if (process.env.NODE_ENV === 'production') {
        if ((req as any).ws) {
          try { (req as any).ws.close(1008, 'auth not configured'); } catch (e) {}
          return;
        }
        return res.status(503).json({ error: 'auth not configured' });
      }
      return next();
    }
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Basic ')) {
      if ((req as any).ws) {
        try { (req as any).ws.close(1008, 'Unauthorized: Basic Auth required'); } catch (e) {}
        return;
      }
      res.setHeader('WWW-Authenticate', 'Basic realm="TradingEngine"');
      return res.status(401).json({ error: 'Unauthorized: Basic Auth required' });
    }
    const credentials = Buffer.from(authHeader.slice(6), 'base64').toString('utf-8');
    const [user, pass] = credentials.split(':');
    if (user !== appUser || pass !== appPass) {
      if ((req as any).ws) {
        try { (req as any).ws.close(1008, 'Unauthorized: Invalid credentials'); } catch (e) {}
        return;
      }
      res.setHeader('WWW-Authenticate', 'Basic realm="TradingEngine"');
      return res.status(401).json({ error: 'Unauthorized: Invalid credentials' });
    }
    next();
  };

  // Mount Basic Auth middleware on all /api and /ws routes
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      return basicAuthMiddleware(req, res, next);
    }
    next();
  });

  const requireAuth = (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();

  // Connected browser UI WebSocket clients
  const clients = new Set<any>();

  // Keepalive heartbeat ping for connected clients every 15s to prevent proxy timeouts
  setInterval(() => {
    for (const client of clients) {
      if (client.readyState === 1) {
        try {
          client.ping();
        } catch (e) {}
      }
    }
  }, 15000);

  // Central broadcast helper to push events to all connected frontend clients
  const broadcastToClients = (payload: any) => {
    if (clients.size > 0) {
      const msg = JSON.stringify(payload);
      for (const client of clients) {
        if (client.readyState === 1) { // OPEN
          try {
            client.send(msg);
          } catch (e) {}
        }
      }
    }
  };

  // Subscribe server-side to the 24/7 Binance Futures price stream
  // and broadcast live price ticks to connected browser interfaces
  priceStream.subscribe((priceMap, batch) => {
    if (clients.size > 0 && batch.length > 0) {
      const msg = JSON.stringify(batch);
      for (const client of clients) {
        if (client.readyState === 1) { // OPEN
          try {
            client.send(msg);
          } catch (e) {}
        }
      }
    }
  });

  // Broadcast trade execution events to connected browser UI interfaces for instant popup notifications & sound
  oms.onTradePlaced = (tradeData: any) => {
    console.log(`[WS] Broadcasting TRADE_EXECUTED for ${tradeData.symbol} (${tradeData.direction}) to ${clients.size} clients`);
    broadcastToClients({
      type: 'TRADE_EXECUTED',
      trade: tradeData
    });
    broadcastToClients({
      type: 'POSITIONS_CHANGED',
      activeCount: positionMonitor.getActivePositions().length
    });
  };

  // Broadcast trade closure events, balance updates, and position state updates in real-time
  const getPaperWalletSnapshot = (curSettings: any) => {
    const provider = curSettings?.exchangeProvider || executionAdapter.getExchangeProvider();
    const isInrExchange = provider === 'COINDCX' || provider === 'COINSWITCH';
    if (isInrExchange) {
      const allocatedMarginInr = positionMonitor.getActivePositions().reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
      const usdtRate = executionAdapter.getUsdtToInrRate();
      const simWallet = coinDcxSimulator.getSimulatedWallet(allocatedMarginInr, usdtRate);
      return {
        demoBalance: simWallet?.walletBalance ?? curSettings?.coindcxDemoBalanceInr ?? 5000,
        startingBalance: simWallet?.startingBalance ?? curSettings?.coindcxStartingBalanceInr ?? 5000,
        equitySnapshots: simWallet?.equitySnapshots ?? []
      };
    }
    return {
      demoBalance: curSettings?.demoBalance ?? curSettings?.startingBalance ?? 10000,
      startingBalance: curSettings?.startingBalance ?? 10000,
      equitySnapshots: curSettings?.equitySnapshots || []
    };
  };

  const prevOnTradeClosed = oms.onTradeClosed;
  oms.onTradeClosed = (pnl: number, pos?: any, exitReason?: string) => {
    try {
      if (prevOnTradeClosed) prevOnTradeClosed(pnl, pos, exitReason);
    } catch (e) {}
    const curSettings = autoTrader.getSettings();
    const isLiveNow = executionAdapter.getIsLive();
    const cachedLive = isLiveNow ? executionAdapter.getLastLiveBalance() : null;
    const paperSnap = isLiveNow ? null : getPaperWalletSnapshot(curSettings);
    if (isLiveNow) {
      // Refresh live exchange balance in background after trade close so UI gets fresh CoinSwitch equity
      executionAdapter.fetchBalance(true).then((fresh) => {
        if (fresh) {
          broadcastToClients({
            type: 'BALANCE_UPDATED',
            isLive: true,
            liveWallet: fresh,
            pnl
          });
        }
      }).catch(() => {});
    }
    broadcastToClients({
      type: 'BALANCE_UPDATED',
      isLive: isLiveNow,
      liveWallet: cachedLive,
      demoBalance: isLiveNow ? undefined : paperSnap?.demoBalance,
      startingBalance: isLiveNow ? undefined : paperSnap?.startingBalance,
      equitySnapshots: isLiveNow ? undefined : paperSnap?.equitySnapshots,
      pnl
    });
    broadcastToClients({
      type: 'POSITIONS_CHANGED',
      activeCount: positionMonitor.getActivePositions().length
    });
  };

  // Broadcast position state updates (opened, closed, SL/TP triggered)
  positionMonitor.onPositionsChanged = () => {
    broadcastToClients({
      type: 'POSITIONS_CHANGED',
      activeCount: positionMonitor.getActivePositions().length
    });
  };

  // Client WebSocket endpoint with 2-way real-time command & sync support
  app.ws("/ws/binance", (ws, req) => {
    console.log(`[WS] UI Client connected from ${req.ip || 'unknown'}`);
    clients.add(ws);
    // Send immediate cached prices on connect
    const currentPrices = priceStream.getAllPrices();
    if (currentPrices.length > 0) {
      try {
        ws.send(JSON.stringify(currentPrices));
      } catch (e) {}
    }
    // Send immediate system & settings synchronization on connect
    const activeSettings = autoTrader.getSettings();
    const isLiveConnect = executionAdapter.getIsLive();
    const liveBalConnect = isLiveConnect ? executionAdapter.getLastLiveBalance() : null;
    const paperConnect = isLiveConnect ? null : getPaperWalletSnapshot(activeSettings);
    const balance = isLiveConnect
      ? (liveBalConnect ? (liveBalConnect.futuresInr ?? liveBalConnect.walletBalance ?? 0) : undefined)
      : paperConnect?.demoBalance;
    try {
      ws.send(JSON.stringify({
        type: 'INITIAL_SYNC',
        engineRunning: autoTrader.isEngineActive(),
        autoTradeEnabled: activeSettings.autoTradeEnabled,
        settings: maskSecrets(activeSettings),
        isLive: isLiveConnect,
        liveWallet: liveBalConnect,
        balance,
        activePositionsCount: positionMonitor.getActivePositions().length
      }));
    } catch (e) {}

    // Handle incoming client messages for low-latency bidirectional sync
    ws.on('message', async (rawMsg: any) => {
      try {
        const msg = JSON.parse(rawMsg.toString());
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'PING') {
          ws.send(JSON.stringify({ type: 'PONG', timestamp: Date.now() }));
          return;
        }

        if (msg.type === 'REQUEST_SYNC') {
          const s = autoTrader.getSettings();
          const isLiveReq = executionAdapter.getIsLive();
          const liveBalReq = isLiveReq ? executionAdapter.getLastLiveBalance() : null;
          const paperReq = isLiveReq ? null : getPaperWalletSnapshot(s);
          ws.send(JSON.stringify({
            type: 'INITIAL_SYNC',
            engineRunning: autoTrader.isEngineActive(),
            autoTradeEnabled: s.autoTradeEnabled,
            settings: maskSecrets(s),
            isLive: isLiveReq,
            liveWallet: liveBalReq,
            balance: isLiveReq
              ? (liveBalReq ? (liveBalReq.futuresInr ?? liveBalReq.walletBalance ?? 0) : undefined)
              : paperReq?.demoBalance,
            activePositionsCount: positionMonitor.getActivePositions().length
          }));
          return;
        }

        if (msg.type === 'TOGGLE_ENGINE') {
          const run = Boolean(msg.enabled);
          if (run) autoTrader.startLoop();
          else autoTrader.stopLoop();
          await autoTrader.saveSettings({ autoTradeEnabled: run });
          broadcastToClients({ type: 'ENGINE_STATUS', engineRunning: run, autoTradeEnabled: run });
          return;
        }

        if (msg.type === 'UPDATE_SETTINGS' && msg.settings) {
          await autoTrader.waitUntilSettingsLoaded();
          const cur = autoTrader.getSettings();
          const payload = { ...msg.settings };
          unmaskPreservingSecrets(payload, cur);
          const updated = await autoTrader.saveSettings(payload);
          broadcastToClients({ type: 'SETTINGS_UPDATED', settings: maskSecrets(updated) });
          return;
        }
      } catch (err) {}
    });

    ws.on('close', () => {
      console.log(`[WS] UI Client disconnected`);
      clients.delete(ws);
    });
    ws.on('error', () => clients.delete(ws));
  });

  // Cached symbols memory
  let cachedSymbols: string[] = [];
  let lastSymbolsFetchTime = 0;

  // Define API routes
  app.get("/api/debug", (req, res) => {
    res.json({
      pricesLength: priceStream.getAllPrices().length
    });
  });

  app.get("/api/health", (req, res) => {
    const execStatus = autoTrader.getTradeExecutionStatus();
    const settings = autoTrader.getSettings();
    const isLiveHealth = executionAdapter.getIsLive();
    const liveBalHealth = isLiveHealth ? executionAdapter.getLastLiveBalance() : null;
    const balance = isLiveHealth && liveBalHealth
      ? (liveBalHealth.futuresInr ?? liveBalHealth.walletBalance ?? 0)
      : (settings.demoBalance || settings.startingBalance || 10000);
    const riskStatus = riskManager.getRiskStatus(balance > 0 ? balance : 1);
    res.json({ 
      status: "ok", 
      engine: autoTrader.isEngineActive() ? 'RUNNING' : 'PAUSED',
      marketData: priceStream.isStale ? 'STALE' : 'CONNECTED',
      userStream: executionAdapter.getIsLive() ? 'CONNECTED' : 'DISCONNECTED',
      lastReconciliationAt: 'N/A',
      tradingBlocked: execStatus.blocked,
      blockReason: execStatus.reason,
      blockCode: execStatus.code,
      blockAction: execStatus.actionType,
      guardrails: execStatus.guardrails,
      summary: execStatus.summary,
      timestamp: new Date().toISOString(),
      activePositions: positionMonitor.getActivePositions().length,
      telegramConfigured: telegramService.isConfigured(),
      riskStatus
    });
  });

  app.get("/api/bot/execution-status", (req, res) => {
    try {
      const execStatus = autoTrader.getTradeExecutionStatus();
      res.json(execStatus);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/bot/prices", async (req, res) => {
    try {
      const prices = priceStream.getAllPrices();
      res.json(prices);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/binance/proxy", async (req, res) => {
    try {
      const { path: reqPath, ...queryParams } = req.query;
      const pathStr = typeof reqPath === 'string' ? reqPath : '';
      const appendParams = (u: URL) => {
        for (const [key, val] of Object.entries(queryParams)) {
          if (typeof val === 'string') {
            u.searchParams.append(key, val);
          } else if (Array.isArray(val)) {
            val.forEach(v => u.searchParams.append(key, String(v)));
          } else if (val !== undefined && val !== null) {
            u.searchParams.append(key, String(val));
          }
        }
        return u;
      };

      const fapiUrl = appendParams(new URL(`https://fapi.binance.com${pathStr}`));
      let response = await fetch(fapiUrl.toString());

      if (!response.ok) {
        if (pathStr.startsWith('/fapi/v1/premiumIndex')) {
          return res.json(queryParams.symbol ? { symbol: queryParams.symbol, lastFundingRate: '0.0001' } : []);
        }
        const mirrorPath = pathStr.replace(/^\/fapi\/v1\//, '/api/v3/');
        const mirrorUrl = appendParams(new URL(`https://data-api.binance.vision${mirrorPath}`));
        const mirrorRes = await fetch(mirrorUrl.toString());
        if (mirrorRes.ok) {
          response = mirrorRes;
        } else {
          const spotUrl = appendParams(new URL(`https://api.binance.com${mirrorPath}`));
          const spotRes = await fetch(spotUrl.toString());
          if (spotRes.ok) response = spotRes;
        }
      }

      if (!response.ok) {
        return res.status(response.status).json({ error: 'Binance API error', statusText: response.statusText });
      }
      const data = await response.json();
      res.json(data);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/server/ip", async (_req, res) => {
    try {
      const ip = await executionAdapter.getServerPublicIp();
      res.json({ ip, ephemeral: true });
    } catch (e: any) {
      res.json({ ip: null, ephemeral: true, error: e?.message || String(e) });
    }
  });

  app.post("/api/bot/credentials/clear", requireAuth, async (req, res) => {
    try {
      const rawProvider = req.body?.provider;
      const provider: 'BINANCE' | 'COINDCX' | 'COINSWITCH' =
        rawProvider === 'BINANCE' ? 'BINANCE' : rawProvider === 'COINSWITCH' ? 'COINSWITCH' : 'COINDCX';
      const updated = await autoTrader.clearProviderCredentials(provider);
      const masked = maskSecrets(updated);
      broadcastToClients({ type: 'SETTINGS_UPDATED', settings: masked });
      res.json({
        success: true,
        provider,
        settings: masked,
        message: `${provider} API credentials cleared from server and Firestore.`
      });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  const cleanCred = (v: any): string => (typeof v === 'string' ? v.replace(/[\s\u200B-\u200D\uFEFF]/g, '').trim() : '');

  app.post("/api/bot/test-binance", async (req, res) => {
    try {
      const { apiKey, apiSecret, isTestnet } = req.body;
      const incomingKey = cleanCred(apiKey);
      const incomingSec = cleanCred(apiSecret);
      const keyToTest = incomingKey || cleanCred(autoTrader.getSettings().binanceApiKey);
      const secretToTest = incomingSec || cleanCred(autoTrader.getSettings().binanceApiSecret);
      const testnet = isTestnet !== undefined ? Boolean(isTestnet) : (autoTrader.getSettings().binanceTestnet !== false);

      if (!keyToTest || !secretToTest) {
        return res.json({ success: false, error: 'Binance API Key and Secret are required.' });
      }

      const testResult = await executionAdapter.testCredentials(keyToTest, secretToTest, testnet);
      let guidance = testResult.guidance || '';
      const serverIp = testResult.serverIp ?? (await executionAdapter.getServerPublicIp());

      if (testResult.success && incomingKey && incomingSec) {
        const updated = await autoTrader.saveSettings({
          binanceApiKey: keyToTest,
          binanceApiSecret: secretToTest,
          binanceTestnet: testnet
        });
        broadcastToClients({ type: 'SETTINGS_UPDATED', settings: maskSecrets(updated) });
      } else if (!testResult.success && !testnet) {
        // Check if key is actually a valid testnet key
        const testnetCheck = await executionAdapter.testCredentials(keyToTest, secretToTest, true);
        if (testnetCheck.success) {
          guidance = `These API credentials are valid on Binance Futures Testnet (Balance: $${testnetCheck.balance?.toFixed(2)} USDT), but the 'Sandbox / Testnet Mode' switch is currently OFF. Toggle 'Sandbox / Testnet Mode' ON to trade with this account.`;
        }
      }
      res.json({ ...testResult, isTestnet: testnet, guidance, serverIp });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  app.post("/api/bot/test-coindcx", async (req, res) => {
    try {
      const { apiKey, apiSecret } = req.body;
      const incomingKey = cleanCred(apiKey);
      const incomingSec = cleanCred(apiSecret);
      const keyToTest = incomingKey || cleanCred(autoTrader.getSettings().coindcxApiKey);
      const secretToTest = incomingSec || cleanCred(autoTrader.getSettings().coindcxApiSecret);

      if (!keyToTest || !secretToTest) {
        return res.json({ success: false, error: 'CoinDCX API Key and Secret are required.' });
      }

      const binanceKey = cleanCred(autoTrader.getSettings().binanceApiKey);
      const isDuplicateBinance = Boolean(binanceKey) && keyToTest === binanceKey;

      const testResult = await executionAdapter.testCoinDcxCredentials(keyToTest, secretToTest);
      const serverIp = testResult.serverIp ?? (await executionAdapter.getServerPublicIp());

      let guidance = testResult.guidance || '';
      if (testResult.success && incomingKey && incomingSec) {
        const updated = await autoTrader.saveSettings({
          coindcxApiKey: keyToTest,
          coindcxApiSecret: secretToTest
        });
        broadcastToClients({ type: 'SETTINGS_UPDATED', settings: maskSecrets(updated) });
      } else if (!testResult.success) {
        if (isDuplicateBinance) {
          guidance = 'Notice: The API key entered is identical to your Binance API Key. Binance credentials cannot authenticate with CoinDCX. Please log in to your CoinDCX account at coindcx.com → Profile → API Management and generate a CoinDCX API Key & Secret.';
        } else if (testResult.error?.toLowerCase().includes('expired')) {
          guidance = 'CoinDCX API Key Expired: CoinDCX keys expire automatically every 90 days for account security. Please log in to coindcx.com → Profile → API Management, delete this expired key, generate a brand new API Key & Secret with "Trade" & "Balances" permissions enabled, and paste them in Settings.';
        } else if (!guidance) {
          const ipInfo = serverIp ? `current server IP ${serverIp}` : 'dynamic cloud IPs';
          guidance = `CoinDCX rejected authentication (401 Invalid credentials). Check: 1) IP Whitelist: In CoinDCX API Dashboard, UNCHECK "Bind IP Address" (allow all IPs) because Cloud Run IPs rotate on restarts (${ipInfo}). 2) Secret mismatch: Copy both Key & Secret immediately when creating the key. 3) Permissions: Ensure Trade & Balances are checked.`;
        }
      }

      res.json({ ...testResult, guidance, serverIp });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  app.post("/api/bot/test-coinswitch", requireAuth, async (req, res) => {
    try {
      const { apiKey, apiSecret } = req.body;
      const incomingKey = cleanCred(apiKey);
      const incomingSec = typeof apiSecret === 'string' && apiSecret.includes('BEGIN PRIVATE KEY')
        ? apiSecret.trim()
        : cleanCred(apiSecret);
      const savedSettings = autoTrader.getSettings();
      const keyToTest = incomingKey || cleanCred(savedSettings.coinswitchApiKey);
      const secretToTest = incomingSec || (savedSettings.coinswitchApiSecret?.includes('BEGIN PRIVATE KEY')
        ? savedSettings.coinswitchApiSecret.trim()
        : cleanCred(savedSettings.coinswitchApiSecret));

      if (!keyToTest || !secretToTest) {
        return res.json({ success: false, error: 'CoinSwitch API Key and Secret Key are required.' });
      }

      const binanceKey = cleanCred(savedSettings.binanceApiKey);
      const coindcxKey = cleanCred(savedSettings.coindcxApiKey);
      const isDuplicateOther = (Boolean(binanceKey) && keyToTest === binanceKey) || (Boolean(coindcxKey) && keyToTest === coindcxKey);

      const testResult = await executionAdapter.testCoinSwitchCredentials(keyToTest, secretToTest);
      const serverIp = testResult.serverIp ?? (await executionAdapter.getServerPublicIp());

      let guidance = testResult.guidance || '';
      if (testResult.success && incomingKey && incomingSec) {
        const updated = await autoTrader.saveSettings({
          coinswitchApiKey: keyToTest,
          coinswitchApiSecret: secretToTest
        });
        broadcastToClients({ type: 'SETTINGS_UPDATED', settings: maskSecrets(updated) });
      } else if (!testResult.success && isDuplicateOther) {
        guidance = 'Notice: The API key entered matches another exchange key (Binance/CoinDCX). Please generate a CoinSwitch PRO Ed25519 API Key & Secret in CoinSwitch PRO -> Profile -> API Management.';
      }

      res.json({ ...testResult, guidance, serverIp });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  app.post("/api/bot/coinswitch-transfer", requireAuth, async (req, res) => {
    try {
      const { direction, amount, quoteAsset, apiKey, apiSecret } = req.body || {};
      const dir = String(direction || '').toUpperCase();
      if (dir !== 'IN' && dir !== 'OUT') {
        return res.status(400).json({ success: false, error: 'direction must be IN or OUT.' });
      }
      const numAmount = Number(amount);
      if (!Number.isFinite(numAmount) || numAmount <= 0) {
        return res.status(400).json({ success: false, error: 'amount must be a positive number.' });
      }
      const asset = String(quoteAsset || 'INR').toUpperCase() === 'USDT' ? 'USDT' : 'INR';

      const incomingKey = cleanCred(apiKey);
      const incomingSec = typeof apiSecret === 'string' && apiSecret.includes('BEGIN PRIVATE KEY')
        ? apiSecret.trim()
        : cleanCred(apiSecret);
      const savedSettings = autoTrader.getSettings();
      const keyToUse = incomingKey || cleanCred(savedSettings.coinswitchApiKey);
      const secretToUse = incomingSec || (savedSettings.coinswitchApiSecret?.includes('BEGIN PRIVATE KEY')
        ? savedSettings.coinswitchApiSecret.trim()
        : cleanCred(savedSettings.coinswitchApiSecret));

      if (!keyToUse || !secretToUse) {
        return res.status(400).json({ success: false, error: 'CoinSwitch API Key and Secret Key are required.' });
      }

      const result = await executionAdapter.transferCoinSwitchDmaFunds(
        dir as 'IN' | 'OUT',
        numAmount,
        asset,
        keyToUse,
        secretToUse
      );
      if (!result.success) {
        return res.status(400).json(result);
      }

      // Broadcast updated bot status so header/dashboard immediately shows new Cross Futures INR margin
      const updatedState = await autoTrader.getState();
      broadcastToClients({ type: 'BOT_STATUS', state: updatedState });

      res.json(result);
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  app.post("/api/bot/exchange/switch", requireAuth, async (req, res) => {
    try {
      const { exchangeProvider, tradingMode, binanceTestnet, coindcxMarginCurrency, apiKey, apiSecret } = req.body;
      const targetProvider: 'BINANCE' | 'COINDCX' | 'COINSWITCH' =
        exchangeProvider === 'COINDCX' ? 'COINDCX' : exchangeProvider === 'COINSWITCH' ? 'COINSWITCH' : 'BINANCE';
      const targetMode = (tradingMode === 'LIVE') ? 'LIVE' : (tradingMode === 'TESTNET' ? 'TESTNET' : 'PAPER');
      const curSettings = autoTrader.getSettings();

      const newSettings: any = {
        exchangeProvider: targetProvider,
        tradingMode: targetMode,
      };

      if (coindcxMarginCurrency) {
        newSettings.coindcxMarginCurrency = coindcxMarginCurrency;
      }
      if (binanceTestnet !== undefined) {
        newSettings.binanceTestnet = Boolean(binanceTestnet);
      }

      if (targetProvider === 'COINDCX') {
        if (targetMode === 'LIVE') {
          const key = cleanCred(apiKey || req.body.coindcxApiKey || curSettings.coindcxApiKey);
          const secret = cleanCred(apiSecret || req.body.coindcxApiSecret || curSettings.coindcxApiSecret);
          if (!key || !secret) {
            return res.status(400).json({
              success: false,
              error: 'CoinDCX API Key and Secret are required to activate Live Mode. Please enter your credentials in Settings.'
            });
          }
          newSettings.coindcxApiKey = key;
          newSettings.coindcxApiSecret = secret;

          const liveActivation = await executionAdapter.enableCoinDcxLive(key, secret, (newSettings.coindcxMarginCurrency || curSettings.coindcxMarginCurrency || 'INR') as any);
          if (!liveActivation.success) {
            return res.status(400).json({
              success: false,
              error: liveActivation.error || 'Failed to authenticate with CoinDCX API. Check your API credentials and IP binding.',
              guidance: liveActivation.guidance,
              serverIp: liveActivation.serverIp
            });
          }
        } else {
          // Paper simulation
          executionAdapter.setExchangeProvider('COINDCX');
          executionAdapter.setCoinDcxMode(false);
        }
      } else if (targetProvider === 'COINSWITCH') {
        const rawIncomingKey = cleanCred(apiKey || req.body.coinswitchApiKey);
        const rawIncomingSecretInput = apiSecret || req.body.coinswitchApiSecret;
        const rawIncomingSecret = typeof rawIncomingSecretInput === 'string' && rawIncomingSecretInput.includes('BEGIN PRIVATE KEY')
          ? rawIncomingSecretInput.trim()
          : cleanCred(rawIncomingSecretInput);

        if (targetMode === 'LIVE') {
          const key = rawIncomingKey || cleanCred(curSettings.coinswitchApiKey);
          const secret = rawIncomingSecret || (curSettings.coinswitchApiSecret?.includes('BEGIN PRIVATE KEY')
            ? curSettings.coinswitchApiSecret.trim()
            : cleanCred(curSettings.coinswitchApiSecret));
          if (!key || !secret) {
            return res.status(400).json({
              success: false,
              error: 'CoinSwitch API Key and Secret Key are required to activate Live Mode. Please enter your credentials in Settings.'
            });
          }
          newSettings.coinswitchApiKey = key;
          newSettings.coinswitchApiSecret = secret;

          const csActivation = await executionAdapter.enableCoinSwitchLive(key, secret);
          if (!csActivation.success) {
            return res.status(400).json({
              success: false,
              error: csActivation.error || 'Failed to authenticate with CoinSwitch PRO API. Check your Ed25519 API credentials and IP permissions.',
              guidance: csActivation.guidance,
              serverIp: csActivation.serverIp
            });
          }
        } else {
          // CoinSwitch Paper Mode: persist any newly pasted keys safely so user can verify/upgrade to Live anytime
          if (rawIncomingKey) newSettings.coinswitchApiKey = rawIncomingKey;
          if (rawIncomingSecret) newSettings.coinswitchApiSecret = rawIncomingSecret;
          executionAdapter.setExchangeProvider('COINSWITCH');
          executionAdapter.setCoinSwitchMode(false, rawIncomingKey || curSettings.coinswitchApiKey, rawIncomingSecret || curSettings.coinswitchApiSecret);
        }
      } else {
        // BINANCE
        executionAdapter.setExchangeProvider('BINANCE');
        const isTestnet = targetMode === 'TESTNET' || (targetMode === 'LIVE' && Boolean(newSettings.binanceTestnet ?? curSettings.binanceTestnet ?? false));
        if (targetMode === 'LIVE' || targetMode === 'TESTNET') {
          const key = cleanCred(apiKey || req.body.binanceApiKey || curSettings.binanceApiKey);
          const secret = cleanCred(apiSecret || req.body.binanceApiSecret || curSettings.binanceApiSecret);
          if (!key || !secret) {
            return res.status(400).json({
              success: false,
              error: 'Binance API Key and Secret are required for Live / Testnet execution.'
            });
          }
          newSettings.binanceApiKey = key;
          newSettings.binanceApiSecret = secret;
          newSettings.binanceTestnet = isTestnet;

          const binanceActivation = await executionAdapter.enableBinanceLive(key, secret, isTestnet);
          if (!binanceActivation.success) {
            return res.status(400).json({
              success: false,
              error: binanceActivation.error || 'Failed to authenticate with Binance Futures API.',
              guidance: binanceActivation.guidance,
              serverIp: binanceActivation.serverIp
            });
          }
        } else {
          executionAdapter.setMode(false);
        }
      }

      const updated = await autoTrader.saveSettings(newSettings);
      const maskedSettings = maskSecrets(updated);
      broadcastToClients({ type: 'SETTINGS_UPDATED', settings: maskedSettings });
      broadcastToClients({ type: 'EXCHANGE_SWITCHED', exchangeProvider: targetProvider, tradingMode: targetMode });

      let liveWallet: any = null;
      if (executionAdapter.getIsLive()) {
        try {
          liveWallet = await executionAdapter.fetchBalance();
        } catch (balErr) {}
      }

      res.json({
        success: true,
        exchangeProvider: targetProvider,
        tradingMode: targetMode,
        isLive: executionAdapter.getIsLive(),
        liveWallet,
        settings: maskedSettings,
        message: targetProvider === 'COINDCX'
          ? (targetMode === 'LIVE' ? `CoinDCX LIVE Mode Activated! Real INR Futures Margin: ₹${(liveWallet?.futuresInr || liveWallet?.inrBalance || 0).toFixed(2)} INR` : 'CoinDCX INR Paper Simulation Mode Activated!')
          : targetProvider === 'COINSWITCH'
          ? (targetMode === 'LIVE' ? `CoinSwitch PRO LIVE Mode Activated! Real INR Futures Margin: ₹${(liveWallet?.futuresInr || liveWallet?.inrBalance || liveWallet?.walletBalance || 0).toFixed(2)} INR` : 'CoinSwitch PRO INR Paper Simulation Mode Activated!')
          : (targetMode === 'LIVE' ? `Binance LIVE Futures Activated! Balance: $${(liveWallet?.walletBalance || 0).toFixed(2)} USDT` : targetMode === 'TESTNET' ? `Binance Testnet Activated! Balance: $${(liveWallet?.walletBalance || 0).toFixed(2)} USDT` : 'Binance Paper Mode Activated ($ USDT)!')
      });
    } catch (e: any) {
      console.error('Exchange switch error:', e);
      res.status(500).json({ success: false, error: String(e?.message || e) });
    }
  });

  app.get("/api/bot/symbols", async (req, res) => {
    try {
      const now = Date.now();
      if (cachedSymbols.length > 0 && now - lastSymbolsFetchTime < 300000) { // 5 min cache
        return res.json(cachedSymbols);
      }
      const symbols = await executionAdapter.getActivePerpetualSymbols();
      if (symbols && symbols.length > 0) {
        cachedSymbols = symbols;
        lastSymbolsFetchTime = now;
      }
      res.json(cachedSymbols.length > 0 ? cachedSymbols : symbols);
    } catch(e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/bot/settings", (req, res) => {
    try {
      const settings = maskSecrets(autoTrader.getSettings());
      res.json(settings);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/bot/engine/status", (req, res) => {
    try {
      res.json({
        engineRunning: autoTrader.isEngineActive(),
        autoTradeEnabled: autoTrader.getSettings().autoTradeEnabled
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/bot/engine/start", requireAuth, async (req, res) => {
    try {
      autoTrader.startLoop();
      await autoTrader.saveSettings({ autoTradeEnabled: true });
      broadcastToClients({ type: 'ENGINE_STATUS', engineRunning: true, autoTradeEnabled: true });
      res.json({ success: true, engineRunning: true, message: "Engine started. Autonomous scanning & new trade execution active." });
    } catch (e) {
      res.status(500).json({ success: false, error: String(e) });
    }
  });

  app.post("/api/bot/engine/stop", requireAuth, async (req, res) => {
    try {
      autoTrader.stopLoop();
      await autoTrader.saveSettings({ autoTradeEnabled: false });
      broadcastToClients({ type: 'ENGINE_STATUS', engineRunning: false, autoTradeEnabled: false });
      res.json({ success: true, engineRunning: false, message: "Engine stopped. All new trade execution halted." });
    } catch (e) {
      res.status(500).json({ success: false, error: String(e) });
    }
  });

  app.get("/api/bot/regime", async (req, res) => {
    try {
      const force = req.query.refresh === 'true';
      const regime = await autoTrader.getGlobalRegime(force);
      const curSettings = autoTrader.getSettings();
      const targetStrategies = autoTrader.lastTargetStrategies ?? (regime.breadth?.recommendedStrategies || []);
      res.json({
        ...regime,
        targetStrategies,
        lastSwitchTime: curSettings.lastAutoRegimeSwitchTime || 0
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/bot/htf-bias", async (req, res) => {
    try {
      const symbol = (req.query.symbol as string) || 'BTCUSDT';
      const biasData = await autoTrader.getHtfBiasDetails(symbol);
      res.setHeader('Content-Type', 'application/json');
      res.json(biasData);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Live-mode-only rolling equity snapshots so Live monitoring never displays stale Paper history
  const liveEquitySnapshots: Array<{ time: string; balance: number }> = [];
  let lastLiveSnapshotProvider: string = '';

  app.get("/api/bot/balance", async (req, res) => {
    try {
      const settings = autoTrader.getSettings();
      const forceFresh = req.query.fresh === 'true';
      const isLiveNow = executionAdapter.getIsLive();
      let liveWallet: any = null;
      if (isLiveNow) {
        try {
          liveWallet = await executionAdapter.fetchBalance(forceFresh);
        } catch (balErr) {}
      }

      const isInrExchange =
        settings.exchangeProvider === 'COINDCX' ||
        settings.exchangeProvider === 'COINSWITCH' ||
        executionAdapter.isInrProvider();
      const isInrSim = isInrExchange && !isLiveNow;
      const isInrCurr =
        settings.exchangeProvider === 'COINSWITCH' ||
        executionAdapter.getExchangeProvider() === 'COINSWITCH' ||
        (isInrExchange && executionAdapter.getMarginCurrency() !== 'USDT');
      const allocatedMarginInr = positionMonitor.getActivePositions().reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
      const usdtRate = liveWallet?.dmaUsdtInrRate || executionAdapter.getUsdtToInrRate();
      const coindcxSimWallet = isInrSim ? coinDcxSimulator.getSimulatedWallet(allocatedMarginInr, usdtRate) : null;

      let curStartingBalance = isInrExchange ? (coindcxSimWallet?.startingBalance ?? settings.coindcxStartingBalanceInr ?? 5000) : (settings.startingBalance || 1000);
      let curDemoBalance = isInrExchange ? (coindcxSimWallet?.walletBalance ?? settings.coindcxDemoBalanceInr ?? 5000) : (settings.demoBalance ?? 1000);

      if (isLiveNow && liveWallet) {
        const curProviderKey = `${settings.exchangeProvider || 'BINANCE'}:${liveWallet.activeSurface || 'STD'}`;
        if (lastLiveSnapshotProvider !== curProviderKey) {
          liveEquitySnapshots.length = 0;
          lastLiveSnapshotProvider = curProviderKey;
        }
        const liveEq = isInrCurr
          ? (liveWallet.futuresInr ?? liveWallet.walletBalance ?? 0)
          : (liveWallet.walletBalance ?? 0);
        const lastSnap = liveEquitySnapshots[liveEquitySnapshots.length - 1];
        const nowIso = new Date().toISOString();
        if (!lastSnap || Math.abs(lastSnap.balance - liveEq) >= 0.01 || (Date.now() - new Date(lastSnap.time).getTime()) > 60000) {
          liveEquitySnapshots.push({ time: nowIso, balance: Number(liveEq.toFixed(2)) });
          if (liveEquitySnapshots.length > 240) liveEquitySnapshots.shift();
        }

        // Derive live baseline capital from exchange wallet balance minus exchange cumulative realized PnL
        // so Live ROI / P&L is never distorted by Paper startingBalance (e.g. ₹5,000)
        if (typeof liveWallet.walletBalanceInr === 'number' && typeof liveWallet.realizedPnlInr === 'number') {
          const derivedStart = Number((liveWallet.walletBalanceInr - liveWallet.realizedPnlInr).toFixed(2));
          curStartingBalance = derivedStart > 0 ? derivedStart : (liveEq > 0 ? liveEq : 0);
        } else {
          curStartingBalance = liveEq > 0 ? liveEq : 0;
        }
        curDemoBalance = liveEq;
      }

      res.json({
        demoBalance: curDemoBalance,
        startingBalance: curStartingBalance,
        currencySymbol: isInrCurr ? '₹' : '$',
        exchangeProvider: settings.exchangeProvider || 'BINANCE',
        isLive: isLiveNow,
        liveWallet,
        isCoinDcxSimulation: isInrSim,
        coindcxSimulatedWallet: coindcxSimWallet,
        coindcxMakerFeePct: coinDcxSimulator.makerFeeRate * 100,
        coindcxTakerFeePct: coinDcxSimulator.takerFeeRate * 100,
        usdtToInrRate: usdtRate,
        marginCurrency: isInrCurr ? 'INR' : executionAdapter.getMarginCurrency(),
        maxTradeMarginInr: executionAdapter.getMaxTradeMarginInr(),
        equitySnapshots: isLiveNow
          ? liveEquitySnapshots
          : isInrSim
          ? (coindcxSimWallet?.equitySnapshots || [])
          : (settings.equitySnapshots || [])
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/bot/rate", async (req, res) => {
    try {
      const rate = await executionAdapter.fetchLiveUsdtToInrRate(req.query.fresh === 'true');
      res.json({
        usdtToInrRate: rate,
        provider: executionAdapter.getExchangeProvider(),
        marginCurrency: executionAdapter.getMarginCurrency()
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/bot/coindcx/reset-simulation", (req, res) => {
    try {
      const { startingBalanceInr } = req.body;
      const amount = Number(startingBalanceInr) > 0 ? Number(startingBalanceInr) : 5000;
      coinDcxSimulator.setSimulatedBalance(amount);
      const settings = autoTrader.getSettings();
      settings.coindcxStartingBalanceInr = amount;
      settings.coindcxDemoBalanceInr = amount;
      autoTrader.saveSettings(settings).catch(() => {});
      res.json({ success: true, balance: amount });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/bot/coindcx/simulation-status", async (req, res) => {
    try {
      const instruments = await coinDcxSimulator.fetchActiveInstruments();
      const usdtRate = await executionAdapter.fetchLiveUsdtToInrRate();
      const allocatedMarginInr = positionMonitor.getActivePositions().reduce((sum, p) => sum + (p.allocated_balance || 0), 0);
      const wallet = coinDcxSimulator.getSimulatedWallet(allocatedMarginInr, usdtRate);
      res.json({
        activeInstrumentsCount: instruments.size,
        usdtToInrRate: usdtRate,
        wallet,
        makerFeePct: coinDcxSimulator.makerFeeRate * 100,
        takerFeePct: coinDcxSimulator.takerFeeRate * 100,
        maxTradeMarginInr: executionAdapter.getMaxTradeMarginInr(),
        maxRiskPerTradeInr: executionAdapter.getMaxRiskPerTradeInr(),
        sampleInstruments: Array.from(instruments).slice(0, 15)
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // GET /api/settings - Authoritative backend settings
  app.get("/api/settings", async (req, res) => {
    try {
      await autoTrader.waitUntilSettingsLoaded();
      const rawSettings = autoTrader.getSettings();
      const settings = maskSecrets(rawSettings);
      res.json({
        settings,
        version: autoTrader.getSavedVersion(),
        updatedAt: autoTrader.getUpdatedAt()
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // POST /api/settings - Validates against schema, clamps/rejects, increments version, persists
  app.post("/api/settings", requireAuth, async (req, res) => {
    try {
      await autoTrader.waitUntilSettingsLoaded();
      const curSettings = autoTrader.getSettings();
      const rawPayload = { ...req.body };
      unmaskPreservingSecrets(rawPayload, curSettings);

      const validation = validateSettings(rawPayload);
      if (!validation.valid) {
        return res.status(400).json({ error: 'Validation failed', errors: validation.errors });
      }
      const payload = { ...validation.sanitized };
      if (payload.startingBalance !== undefined && Number(payload.startingBalance) > 0) {
        if (Number(payload.startingBalance) !== curSettings.startingBalance) {
          payload.demoBalance = Number(payload.startingBalance);
        }
      } else {
        delete payload.demoBalance;
      }
      delete payload.equitySnapshots;
      const updated = await autoTrader.saveSettings(payload);
      const masked = maskSecrets(updated);
      broadcastToClients({ type: 'SETTINGS_UPDATED', settings: masked });
      if (payload.demoBalance !== undefined) {
        broadcastToClients({ type: 'BALANCE_RESET', balance: updated.demoBalance });
      }
      res.json({
        success: true,
        settings: masked,
        version: autoTrader.getSavedVersion(),
        updatedAt: autoTrader.getUpdatedAt()
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // GET /api/engine/status
  app.get("/api/engine/status", (req, res) => {
    try {
      const raw = autoTrader.getEngineStatus();
      res.json({
        ...raw,
        noTickerSymbols: autoTrader.getNoTickerSymbols ? autoTrader.getNoTickerSymbols() : (raw.noTickerSymbols || []),
        cycleSettings: maskSecrets(raw.cycleSettings)
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // POST /api/engine/reload
  app.post("/api/engine/reload", requireAuth, (req, res) => {
    try {
      const status = autoTrader.reloadSettings();
      broadcastToClients({ type: 'ENGINE_STATUS', status });
      res.json({
        success: true,
        ...status,
        cycleSettings: maskSecrets(status.cycleSettings)
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/bot/settings", requireAuth, async (req, res) => {
    try {
      await autoTrader.waitUntilSettingsLoaded();
      const curSettings = autoTrader.getSettings();
      const rawPayload = { ...req.body };
      unmaskPreservingSecrets(rawPayload, curSettings);
      const validation = validateSettings(rawPayload);
      const payload = { ...(validation.sanitized || rawPayload) };
      if (payload.startingBalance !== undefined && Number(payload.startingBalance) > 0) {
        if (Number(payload.startingBalance) !== curSettings.startingBalance) {
          payload.demoBalance = Number(payload.startingBalance);
        }
      } else {
        delete payload.demoBalance;
      }
      delete payload.equitySnapshots;
      const updated = await autoTrader.saveSettings(payload);
      const masked = maskSecrets(updated);
      broadcastToClients({ type: 'SETTINGS_UPDATED', settings: masked });
      if (payload.demoBalance !== undefined) {
        broadcastToClients({ type: 'BALANCE_RESET', balance: updated.demoBalance });
      }
      res.json({ success: true, settings: masked });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/risk/status", (req, res) => {
    try {
      const settings = autoTrader.getSettings();
      const balance = settings.demoBalance || settings.startingBalance || 10000;
      res.setHeader('Content-Type', 'application/json');
      res.json(riskManager.getRiskStatus(balance));
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/risk/kill-switch", requireAuth, async (req, res) => {
    try {
      const { active } = req.body;
      riskManager.setKillSwitch(Boolean(active));
      await autoTrader.saveSettings({ killSwitchActive: Boolean(active) });
      broadcastToClients({ type: 'KILL_SWITCH_UPDATED', killSwitchActive: Boolean(active) });
      res.json({ success: true, killSwitchActive: Boolean(active) });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/risk/reset-circuit-breaker", requireAuth, (req, res) => {
    try {
      const currentBalance = autoTrader.getEffectiveAccountEquity?.() ?? autoTrader.getSettings()?.demoBalance ?? 0;
      riskManager.resetCircuitBreakers(currentBalance);
      autoTrader.resetCircuitBreakers();
      broadcastToClients({ type: 'CIRCUIT_BREAKER_RESET' });
      res.json({ success: true, message: "Circuit breakers and daily loss stats reset successfully." });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/bot/telegram/test", async (req, res) => {
    try {
      const stored = autoTrader.getSettings();
      const botToken = (req.body.botToken || stored.telegramBotToken || '').trim();
      const chatId = (req.body.chatId || stored.telegramChatId || '').trim();
      if (botToken && chatId) {
        telegramService.updateConfig(botToken, chatId);
      }
      const success = await telegramService.sendMessage(
        `🤖 *Telegram Alerts Connected!* 🚀\n\n` +
        `Your 24/7 Crypto Futures Auto-Trade Bot is online and actively monitoring live Binance markets.\n` +
        `You will receive real-time notifications whenever a trade is executed, take-profit is reached, or stop-loss is triggered.\n\n` +
        `⏰ _Connected at ${new Date().toUTCString()}_`
      );
      if (success) {
        res.json({ success: true, message: "Telegram test message sent successfully!" });
      } else {
        res.status(400).json({ success: false, error: "Failed to send message. Please verify your Bot Token and Chat ID." });
      }
    } catch (e) {
      res.status(500).json({ success: false, error: String(e) });
    }
  });

  app.post("/api/bot/telegram/notify", async (req, res) => {
    try {
      const { text } = req.body;
      if (!text) return res.status(400).json({ success: false, error: "Missing text parameter" });
      const success = await telegramService.sendMessage(text);
      res.json({ success });
    } catch (e) {
      res.status(500).json({ success: false, error: String(e) });
    }
  });

  const getPositionsHandler = async (req: any, res: any) => {
    try {
      let dbPositions: any[] = [];
      if (isQuotaExhausted()) {
        const local = positionMonitor.getActivePositions();
        dbPositions = local.length > 0 ? local : readLocalJson<any[]>('positions.json', []);
      } else {
        const q = query(collection(db, 'positions'), where('status', '==', 'OPEN'));
        const snapshot = await getDocs(q);
        dbPositions = snapshot.docs.map(doc => ({ docId: doc.id, ...doc.data() }));
      }

      const activeProvider = executionAdapter.getExchangeProvider();
      const isCoinDcx = activeProvider === 'COINDCX';
      const isCoinSwitch = activeProvider === 'COINSWITCH';
      const curExchange = activeProvider;
      const liveStrategyName = isCoinDcx ? 'COINDCX_LIVE' : isCoinSwitch ? 'COINSWITCH_LIVE' : 'BINANCE_LIVE';
      const livePrefix = isCoinDcx ? 'coindcx' : isCoinSwitch ? 'coinswitch' : 'binance';

      // When live or testnet mode is active, exchange is authoritative
      if (executionAdapter.getIsLive()) {
        try {
          const exchangePositionsRaw = await executionAdapter.fetchPositionRisk();
          const activeExchange = (exchangePositionsRaw || []).filter((p: any) => parseFloat(p.positionAmt || '0') !== 0);

          // Only override with exchange positions if there are active positions on the exchange!
          if (activeExchange && activeExchange.length > 0) {
            const merged = activeExchange.map((bPos: any) => {
              const symbol = bPos.symbol;
              const bAmt = parseFloat(bPos.positionAmt);
              const bDirection = bAmt > 0 ? 'LONG' : 'SHORT';
              const bQty = Math.abs(bAmt);
              const bEntry = parseFloat(bPos.entryPrice || '0');
              const bMark = parseFloat(bPos.markPrice || bPos.entryPrice || '0');
              const bPnl = parseFloat(bPos.unRealizedProfit || '0');
              const bLev = parseFloat(bPos.leverage || '10');
              const bLiq = parseFloat(bPos.liquidationPrice || '0');
              const inrRate = executionAdapter.getUsdtToInrRate();
              const isMarginInr = isCoinSwitch || (isCoinDcx && (bPos.marginCurrency !== 'USDT'));
              const bNotional = Math.abs(parseFloat(bPos.notional || (bEntry * bQty).toString()));
              const bAllocatedUsd = bLev > 0 ? bNotional / bLev : bNotional;
              const bAllocated =
                isMarginInr && typeof bPos.positionIMInr === 'number' && bPos.positionIMInr > 0
                  ? bPos.positionIMInr
                  : isMarginInr
                  ? Number((bAllocatedUsd * inrRate).toFixed(2))
                  : bAllocatedUsd;

              const matchedDb = dbPositions.find((d: any) => d.symbol === symbol && d.status === 'OPEN') ||
                                positionMonitor.getActivePositions().find((d: any) => d.symbol === symbol);

              return {
                id: matchedDb?.id || matchedDb?.docId || `${livePrefix}-${symbol}`,
                symbol,
                direction: bDirection,
                quantity: bQty,
                original_quantity: matchedDb?.original_quantity || bQty,
                entry_price: bEntry > 0 ? bEntry : (matchedDb?.entry_price || bMark),
                current_price: bMark,
                mark_price: bMark,
                unRealizedProfit: bPnl !== 0 ? bPnl : (matchedDb?.unrealized_profit || 0),
                unrealized_profit: bPnl !== 0 ? bPnl : (matchedDb?.unrealized_profit || 0),
                allocated_balance: bAllocated > 0 ? bAllocated : (matchedDb?.allocated_balance || 0),
                original_allocated: matchedDb?.original_allocated || bAllocated,
                leverage: bLev,
                liquidation_price: bLiq,
                sl: matchedDb?.sl || (typeof bPos.stopLoss === 'number' ? bPos.stopLoss : 0),
                tp1: matchedDb?.tp1 || (typeof bPos.takeProfit === 'number' ? bPos.takeProfit : 0),
                tp2: matchedDb?.tp2 || 0,
                tp3: matchedDb?.tp3 || 0,
                strategy: matchedDb?.strategy || liveStrategyName,
                market_regime: matchedDb?.market_regime || 'LIVE_POSITION',
                time_open: matchedDb?.time_open || new Date(bPos.updateTime || Date.now()).toISOString(),
                status: 'OPEN',
                stopStatus: matchedDb?.stopStatus || 'ACTIVE',
                tradeQuality: matchedDb?.tradeQuality || 'High',
                confidenceLevel: matchedDb?.confidenceLevel || 'High',
                exchange: curExchange,
                margin_currency: isMarginInr ? 'INR' : 'USDT',
                currency_symbol: isMarginInr ? '₹' : '$'
              };
            });
            return res.json(merged);
          }
        } catch (exchangeErr) {
          console.warn('getPositionsHandler: Exchange positions sync error, falling back to DB:', exchangeErr);
        }
      }

      // Filter DB / memory positions by current exchange
      const filteredDb = dbPositions.filter(p => !p.exchange || p.exchange === curExchange);
      if (filteredDb.length > 0) {
        return res.json(filteredDb);
      }

      // Fallback to active positions in memory monitor
      const localMonitored = positionMonitor.getActivePositions().filter(p => !(p as any).exchange || (p as any).exchange === curExchange);
      if (localMonitored.length > 0) {
        return res.json(localMonitored);
      }

      res.json([]);
    } catch(e) {
      const local = positionMonitor.getActivePositions();
      res.json(local.length > 0 ? local : readLocalJson('positions.json', []));
    }
  };

  app.get("/api/positions", getPositionsHandler);
  app.get("/api/bot/positions", getPositionsHandler);

  const getTradeLogsHandler = async (req: any, res: any) => {
    try {
      const rawOnly = req.query.raw === 'true';
      const combined = await loadAllTradeLogsFromStore();
      res.json(rawOnly ? deduplicateRawTradeLogs(combined) : consolidateAndDeduplicateTradeLogs(combined));
    } catch (e) {
      const diskFallback = getRecentTradeLogsFromDisk();
      res.json(req.query.raw === 'true' ? deduplicateRawTradeLogs(diskFallback) : consolidateAndDeduplicateTradeLogs(diskFallback));
    }
  };

  app.get("/api/trade_logs", getTradeLogsHandler);
  app.get("/api/bot/trade_logs", getTradeLogsHandler);
  app.get("/api/bot/trade-logs", getTradeLogsHandler);

  const getSignalAuditHandler = async (req: any, res: any) => {
    try {
      const limitParam = parseInt(req.query.limit as string) || 100;
      const decisionParam = req.query.decision as string;
      const logs = getSignalAudits(limitParam, decisionParam);
      res.setHeader('Content-Type', 'application/json');
      res.json(logs);
    } catch(e) {
      res.setHeader('Content-Type', 'application/json');
      res.status(500).json({ error: String(e) });
    }
  };

  app.get("/api/signal_audit", getSignalAuditHandler);
  app.get("/api/bot/signal-audits", getSignalAuditHandler);

  app.get("/api/signal_audit/analytics", async (req, res) => {
    try {
      const stats = getAuditAnalytics();
      res.setHeader('Content-Type', 'application/json');
      res.json(stats);
    } catch(e) {
      res.setHeader('Content-Type', 'application/json');
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/analytics/execution", async (req, res) => {
    try {
      const rawWin = String(req.query.window || '7d').toLowerCase();
      const validWindows: AnalyticsWindow[] = ['24h', '7d', '14d', '30d', 'all'];
      const window: AnalyticsWindow = validWindows.includes(rawWin as AnalyticsWindow)
        ? (rawWin as AnalyticsWindow)
        : '7d';

      const currentSettings = autoTrader.getSettings();
      let activeRegime = 'UNKNOWN';
      try {
        const macro = await autoTrader.getGlobalRegime();
        activeRegime = macro?.regime || 'UNKNOWN';
      } catch {
        // non-fatal if macro cache unavailable
      }

      const allRawTrades = await loadAllTradeLogsFromStore();
      const mergedTrades = consolidateAndDeduplicateTradeLogs(allRawTrades);

      const activeStrategies = Array.isArray(currentSettings.activeStrategies) && currentSettings.activeStrategies.length > 0
        ? currentSettings.activeStrategies
        : (currentSettings.activeStrategy && currentSettings.activeStrategy !== 'NONE' ? [currentSettings.activeStrategy] : []);

      const isInr =
        currentSettings.exchangeProvider === 'COINSWITCH' ||
        (currentSettings.exchangeProvider === 'COINDCX' && (currentSettings.coindcxMarginCurrency === 'INR' || !currentSettings.coindcxMarginCurrency));

      const report = executionAnalyticsService.buildReport({
        window,
        activeStrategies,
        deletedStrategies: currentSettings.deletedStrategies || [],
        activeRegime,
        scanIntervalSec: autoTrader.getScanIntervalSec(),
        coinUniverseSize: Number(currentSettings.coinCount || 50),
        currencySymbol: isInr ? '₹' : '$',
        tradeLogsOverride: mergedTrades,
      });

      res.setHeader('Content-Type', 'application/json');
      res.json(report);
    } catch (e: any) {
      console.error('[API] /api/analytics/execution error:', e);
      res.setHeader('Content-Type', 'application/json');
      res.status(500).json({ error: String(e?.message || e) });
    }
  });

  app.get("/api/analytics/accuracy", async (_req, res) => {
    try {
      const allRawTrades = await loadAllTradeLogsFromStore();
      const accuracyReport = analyzeTradeLogAccuracy(allRawTrades);
      res.setHeader('Content-Type', 'application/json');
      res.json(accuracyReport);
    } catch (e: any) {
      console.error('[API] /api/analytics/accuracy error:', e);
      res.setHeader('Content-Type', 'application/json');
      res.status(500).json({ error: String(e?.message || e) });
    }
  });

  app.post("/api/bot/trade", requireAuth, async (req, res) => {
    try {
      if (!autoTrader.isEngineActive()) {
        return res.status(403).json({ 
          success: false, 
          error: "Trading engine is STOPPED. New trade execution is blocked." 
        });
      }
      const { symbol, direction, price, quantity, leverage, allocatedBalance, score, atr, sl, tp1, tp2, tp3, strategy, frequencyPreset, marketRegime, isAutoRegime } = req.body;
      if (!symbol || !direction || !price) {
        return res.status(400).json({ success: false, error: "Missing required trade fields (symbol, direction, price)" });
      }
      const customOpts = { qty: quantity, leverage, allocatedBalance, sl, tp1, tp2, tp3, strategy, frequencyPreset: frequencyPreset || 'MEDIUM', marketRegime, isAutoRegime };
      const posId = await oms.placeOrder(symbol, direction, price, score || 100, atr || (price * 0.01), customOpts);
      if (!posId) {
        return res.status(400).json({ success: false, error: "Risk manager rejected or order already processing" });
      }
      await positionMonitor.refreshOpenPositions();
      res.json({ success: true, posId });
    } catch(e: any) {
      console.error("Trade execution error:", e);
      res.status(500).json({ success: false, error: String(e?.message || e) });
    }
  });

  app.post("/api/bot/close", requireAuth, async (req, res) => {
    try {
      const { id, currentPrice, reason, manualCloseCategory, manualCloseReason } = req.body;
      const cleanCategory = typeof manualCloseCategory === 'string' && manualCloseCategory.trim().length > 0
        ? manualCloseCategory.trim().slice(0, 64)
        : null;
      const cleanReason = typeof manualCloseReason === 'string' && manualCloseReason.trim().length > 0
        ? manualCloseReason.trim().slice(0, 280)
        : null;
      const pnl = await oms.closePosition(id, currentPrice, reason || 'MANUAL', {
        manualCloseCategory: cleanCategory,
        manualCloseReason: cleanReason
      });
      await positionMonitor.refreshOpenPositions();
      broadcastToClients({ type: 'POSITIONS_CHANGED' });
      res.json({ success: true, pnl });
    } catch(e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/bot/reset", requireAuth, async (req, res) => {
    try {
      try {
        const posSnapshot = await getDocs(collection(db, 'positions'));
        const posBatch = writeBatch(db);
        posSnapshot.docs.forEach((doc) => {
          posBatch.delete(doc.ref);
        });
        await posBatch.commit();
        
        const logsSnapshot = await getDocs(collection(db, 'trade_logs'));
        const logsBatch = writeBatch(db);
        logsSnapshot.docs.forEach((doc) => {
          logsBatch.delete(doc.ref);
        });
        await logsBatch.commit();
      } catch (fsErr: any) {
        console.warn("Firestore reset non-fatal notice (clearing local files):", fsErr?.message || fsErr);
      }
      
      // Clear local disk data
      writeLocalJson('positions.json', []);
      const logsPath = path.join(process.cwd(), 'data', 'trade_logs.jsonl');
      if (fs.existsSync(logsPath)) {
        try { fs.unlinkSync(logsPath); } catch (e) {}
      }
      
      const settings = autoTrader.getSettings();
      settings.demoBalance = settings.startingBalance || 10000;
      settings.equitySnapshots = [];
      await autoTrader.saveSettings(settings);
      riskManager.reset(settings.demoBalance);
      
      await positionMonitor.refreshOpenPositions();
      broadcastToClients({ type: 'POSITIONS_CHANGED' });
      broadcastToClients({ type: 'BALANCE_RESET', balance: settings.startingBalance });
      broadcastToClients({ type: 'SETTINGS_UPDATED', settings: maskSecrets(autoTrader.getSettings()) });
      res.json({ success: true });
    } catch(e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/bot/flatten", requireAuth, async (req, res) => {
    try {
      const q = query(collection(db, 'positions'), where('status', '==', 'OPEN'));
      const snapshot = await getDocs(q);
      const positions = snapshot.docs.map(doc => doc.data());
      for (const p of positions) {
        await oms.closePosition(p.id, p.current_price, "FLATTEN");
      }
      await positionMonitor.refreshOpenPositions();
      broadcastToClients({ type: 'POSITIONS_CHANGED' });
      res.json({ success: true, message: `Flattened ${positions.length} positions.` });
    } catch(e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/status", async (req, res) => {
    try {
      const globalRegime = await autoTrader.getGlobalRegime();
      res.json({ 
        status: autoTrader.isEngineActive() ? "24/7 Trading engine active." : "Trading engine STOPPED.", 
        engineRunning: autoTrader.isEngineActive(),
        stream: "Binance Futures Live WebSocket",
        activePositions: positionMonitor.getActivePositions().length,
        globalRegime
      });
    } catch (e) {
      res.json({
        status: autoTrader.isEngineActive() ? "24/7 Trading engine active." : "Trading engine STOPPED.",
        engineRunning: autoTrader.isEngineActive(),
        stream: "Binance Futures Live WebSocket",
        activePositions: positionMonitor.getActivePositions().length
      });
    }
  });

  // ── Phase 3C: Isolated Paper-Only Shadow Validation Routes ─────────────────
  // Strictly isolated from production OMS/ExecutionAdapter/AutoTrader. Zero exchange orders possible.
  app.get("/api/shadow/summary", (_req, res) => {
    try {
      res.json(shadowValidationRunner.getSummary());
    } catch (e: any) {
      res.status(500).json({ error: e?.message || String(e) });
    }
  });

  app.get("/api/shadow/portfolio/:id", (req, res) => {
    try {
      const id = String(req.params.id || '') as ShadowPortfolioId;
      if (!ALL_SHADOW_PORTFOLIO_IDS.includes(id)) {
        return res.status(404).json({ error: `Unknown shadow portfolio: ${id}`, validIds: ALL_SHADOW_PORTFOLIO_IDS });
      }
      res.json(shadowValidationRunner.getPortfolioReport(id));
    } catch (e: any) {
      res.status(500).json({ error: e?.message || String(e) });
    }
  });

  app.get("/api/shadow/telemetry", (_req, res) => {
    try {
      const summary = shadowValidationRunner.getSummary();
      res.json({
        executionMode: summary.executionMode,
        lastCycleAtIso: summary.lastCycleAtIso,
        liveTelemetry: summary.liveTelemetry,
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || String(e) });
    }
  });

  app.post("/api/shadow/scan", requireAuth, async (_req, res) => {
    try {
      const summary = await shadowValidationRunner.runEvaluationCycle();
      res.json({ success: true, summary });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || String(e) });
    }
  });

  app.post("/api/git/push", async (req, res) => {
    const { token, repoUrl, commitMessage = "Auto-commit from Trading Bot Settings UI", force = false } = req.body || {};
    const savedSettings = autoTrader.getSettings();
    const rawBodyToken = typeof token === 'string' ? token.trim() : '';
    const isMaskedPlaceholder = !rawBodyToken || rawBodyToken === 'set' || rawBodyToken === 'not set' || /^•+$/.test(rawBodyToken);
    const resolvedToken = (!isMaskedPlaceholder ? rawBodyToken : (savedSettings.githubPat || process.env.GITHUB_PAT || process.env.GITHUB_TOKEN || '')).trim();

    if (!resolvedToken) {
      return res.status(400).json({ success: false, error: "GitHub token required. Please provide a Personal Access Token with repo scope." });
    }

    const cleanToken = resolvedToken;
    const encodedToken = encodeURIComponent(cleanToken);
    const gitExecOpts = {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    };

    const sanitizeText = (input: string) => {
      let out = input || '';
      for (const secret of [cleanToken, encodedToken]) {
        if (secret && secret.length > 0) {
          out = out.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '***');
        }
      }
      return out.replace(/https:\/\/[^@\s/]+@/gi, 'https://***@');
    };

    const extractGitErrorText = (err: any) => {
      if (!err) return 'Unknown git error';
      const parts = [
        typeof err.stderr === 'string' ? err.stderr.trim() : '',
        typeof err.stdout === 'string' ? err.stdout.trim() : '',
        typeof err.message === 'string' ? err.message.trim() : String(err),
      ].filter(Boolean);
      const combined = Array.from(new Set(parts)).join('\n');
      if (err.killed || err.signal === 'SIGKILL' || err.signal === 'SIGTERM') {
        return `Git push process interrupted (${err.signal || 'timeout/memory limit'}). ${combined}`.trim();
      }
      return combined || 'Unknown git error';
    };

    let cleanHttpsRepoUrl: string | null = null;

    try {
      // 1. Ensure git global configuration is set without duplicating safe.directory
      const existingSafeDirs = await execAsync('git config --global --get-all safe.directory', gitExecOpts).then(r => r.stdout || '').catch(() => '');
      if (!existingSafeDirs.split(/\r?\n/).some(line => line.trim() === '*')) {
        await execAsync('git config --global --add safe.directory "*"', gitExecOpts).catch(() => {});
      }
      await execAsync('git config --global user.name "AI Studio Bot"', gitExecOpts).catch(() => {});
      await execAsync('git config --global user.email "bot@aistudio.local"', gitExecOpts).catch(() => {});

      // 2. Ensure repository is initialized
      try {
        await execAsync('git rev-parse --is-inside-work-tree', gitExecOpts);
      } catch {
        await execAsync('git init -b main', gitExecOpts);
      }

      await execAsync('git config user.name "AI Studio Bot"', gitExecOpts).catch(() => {});
      await execAsync('git config user.email "bot@aistudio.local"', gitExecOpts).catch(() => {});
      await execAsync('git branch -M main', gitExecOpts).catch(() => {});

      // 3. Stage all files (respecting .gitignore and keeping runtime/build artifacts untracked)
      await execAsync('git rm -r --cached data/ dist/ dist-server/ 2>/dev/null || true', gitExecOpts).catch(() => {});
      await execAsync('git add -A', gitExecOpts);

      // 4. Commit changes if working tree is dirty, or ensure initial commit exists
      const statusRes = await execAsync('git status --porcelain', gitExecOpts).catch(() => ({ stdout: '' }));
      const hasChanges = statusRes.stdout && statusRes.stdout.trim().length > 0;

      if (hasChanges) {
        const safeCommitMsg = String(commitMessage || "Auto-commit from Trading Bot Settings UI").replace(/"/g, '\\"');
        await execAsync(`git commit -m "${safeCommitMsg}"`, gitExecOpts);
      } else {
        const hasCommits = await execAsync('git rev-parse --verify HEAD', gitExecOpts).then(() => true).catch(() => false);
        if (!hasCommits) {
          await execAsync('git commit --allow-empty -m "Initial commit from Trading Bot"', gitExecOpts);
        }
      }

      // 5. Clean and format the repository URL with x-access-token authentication
      const rawRepo = (repoUrl || savedSettings.githubRepoUrl || 'https://github.com/danish7355/quant-stack.git').trim();
      let cleanRepo = rawRepo.replace(/^https?:\/\//i, '').replace(/^[^/@]+@/i, '');
      if (!cleanRepo.startsWith('github.com/')) {
        cleanRepo = `github.com/${cleanRepo.replace(/^\/+/, '')}`;
      }
      if (!cleanRepo.endsWith('.git')) {
        cleanRepo = `${cleanRepo}.git`;
      }

      cleanHttpsRepoUrl = `https://${cleanRepo}`;
      const authRepoUrl = `https://x-access-token:${encodedToken}@${cleanRepo}`;

      // 6. Set origin remote temporarily with auth URL
      try {
        await execAsync(`git remote add origin "${authRepoUrl}"`, gitExecOpts);
      } catch {
        await execAsync(`git remote set-url origin "${authRepoUrl}"`, gitExecOpts);
      }

      // 7. Execute push with low-memory pack settings, HTTP/1.1 buffering, and smart conflict/transient recovery
      const gitNetFlags = '-c http.postBuffer=524288000 -c http.version=HTTP/1.1 -c pack.threads=1 -c pack.windowMemory=64m -c pack.packSizeLimit=64m -c core.compression=1';
      const pushArgs = force ? 'push -u origin main --force' : 'push -u origin main';
      const pushCommand = `git ${gitNetFlags} ${pushArgs}`;

      try {
        await execAsync(pushCommand, gitExecOpts);
      } catch (pushErr: any) {
        const errStr = extractGitErrorText(pushErr);
        if (errStr.includes('fetch first') || errStr.includes('non-fast-forward') || errStr.includes('Updates were rejected')) {
          if (force) {
            throw new Error(errStr);
          }
          try {
            await execAsync(`git ${gitNetFlags} fetch origin main`, gitExecOpts);
            await execAsync('git merge origin/main -s ours -m "Sync remote repository" --no-edit', gitExecOpts);
            await execAsync(`git ${gitNetFlags} push -u origin main`, gitExecOpts);
          } catch (mergeErr: any) {
            await execAsync('git merge --abort', gitExecOpts).catch(() => {});
            throw new Error('Remote repository has divergent commits that could not be automatically reconciled: ' + extractGitErrorText(mergeErr));
          }
        } else if (errStr.includes('RPC failed') || errStr.includes('early EOF') || errStr.includes('send-pack') || errStr.includes('unexpected disconnect') || errStr.includes('HTTP 4') || errStr.includes('HTTP 5')) {
          try {
            await execAsync(`git ${gitNetFlags} ${pushArgs} --no-thin`, gitExecOpts);
          } catch (retryErr: any) {
            throw new Error(extractGitErrorText(retryErr));
          }
        } else if (errStr.includes('GH013') || errStr.includes('Repository rule violations') || errStr.includes('push protection')) {
          throw new Error(`GitHub Push Rejected (GH013): ${errStr}`);
        } else if (errStr.includes('Authentication failed') || errStr.includes('Invalid username or personal access token') || errStr.includes('could not read Username') || errStr.includes('Permission to') || errStr.includes('403')) {
          throw new Error(`GitHub Authentication/Permission failed: Verify your Personal Access Token has "repo" (or Contents read/write) scope. (${errStr})`);
        } else if (errStr.includes('Repository not found')) {
          throw new Error('Repository not found or access denied: Please check that the repository exists on GitHub and your token has permission to access it.');
        } else {
          throw new Error(errStr);
        }
      }

      res.json({ success: true, message: "Code successfully pushed to GitHub main branch!" });
    } catch (error: any) {
      const rawError = extractGitErrorText(error);
      const sanitized = sanitizeText(rawError);
      console.error('Git push error:', sanitized);
      res.status(500).json({ success: false, error: sanitized });
    } finally {
      if (cleanHttpsRepoUrl) {
        await execAsync(`git remote set-url origin "${cleanHttpsRepoUrl}"`, gitExecOpts).catch(() => {});
      }
    }
  });

  // Vite middleware for development or Static files for production
  if (process.env.NODE_ENV !== "production") {
    process.env.DISABLE_HMR = 'true';
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      const indexPath = path.join(distPath, "index.html");
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send("Application frontend build not found. Please ensure 'npm run build' has completed.");
      }
    });
  }

  // Wait for persisted Firestore/disk settings & API keys to hydrate BEFORE accepting HTTP or WS traffic
  await autoTrader.waitUntilSettingsLoaded();

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
    if (process.env.ENABLE_SHADOW_RUNNER !== 'false') {
      try {
        shadowValidationRunner.start();
        console.log('🧪 [ShadowValidation] Isolated Phase 3C paper-only shadow runner started (C6_SHADOW, C8_SHADOW, BASELINE_1H_PROD, OBS_REGIME_*).');
      } catch (err: any) {
        console.warn('⚠️ [ShadowValidation] Runner startup notice:', err?.message || err);
      }
    } else {
      console.log('🧪 [ShadowValidation] Disabled via ENABLE_SHADOW_RUNNER=false.');
    }
  });

  // Graceful shutdown handler for cloud providers (like Render)
  process.on('SIGTERM', () => {
    console.log('🛑 [SIGTERM] Received termination signal. Shutting down gracefully...');
    try { shadowValidationRunner.stop(); } catch {}
    server.close(() => {
      console.log('✅ Server closed.');
      process.exit(0);
    });
  });

  process.on('SIGINT', () => {
    console.log('🛑 [SIGINT] Received interrupt signal. Shutting down...');
    try { shadowValidationRunner.stop(); } catch {}
    server.close(() => {
      process.exit(0);
    });
  });
}

startServer();
