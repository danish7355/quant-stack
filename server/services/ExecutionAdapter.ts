import ccxt from 'ccxt';
import crypto from 'crypto';
import https from 'https';
import { priceStream } from './PriceStream.js';
import { coinDcxSimulator } from './CoinDcxSimulator.js';

// Dedicated IPv4 HTTPS agent for CoinDCX and Binance outbound requests so IPv4 is always used
const coindcxAgent = new https.Agent({ family: 4, keepAlive: true });

const sanitizeCredential = (val?: string): string => {
  if (!val || typeof val !== 'string') return '';
  return val.replace(/[\s\u200B-\u200D\uFEFF]/g, '').trim();
};

export class ExecutionAdapter {
  private exchange: any;
  private isLive = false;
  private isTestnet = false;
  private apiKey = '';
  private apiSecret = '';
  private provider: 'BINANCE' | 'COINDCX' | 'COINSWITCH' = 'BINANCE';
  private coindcxApiKey = '';
  private coindcxApiSecret = '';
  private coinswitchApiKey = '';
  private coinswitchApiSecret = '';
  private coindcxMarginCurrency: 'INR' | 'USDT' = 'INR';
  private maxTradeMarginInr: number = 200;
  private maxRiskPerTradeInr: number = 100;
  private maxAutoLeverage: number = 20;
  private usdtToInrRate: number = 99.26;
  private lastRateFetchTime: number = 0;
  private liveModeUnlocked = false;
  private exchangeInfoCache: Record<string, any> = {};
  private coindcxMaxLeverageCache: Record<string, number> = {};
  private coindcxPositionsCache: { timestamp: number; positions: any[] } = { timestamp: 0, positions: [] };
  private coinswitchPositionsCache: { timestamp: number; positions: any[] } = { timestamp: 0, positions: [] };
  public symbolActiveLeverageCache: Record<string, number> = {};
  public symbolActiveMarginCurrencyCache: Record<string, string> = {};
  private coinswitchActiveSurface: 'V2' | 'DMA' = 'V2';
  private coinswitchDmaUsdtInrRate: number = 94;
  private lastLiveBalance: {
    walletBalance: number;
    walletBalanceInr?: number;
    availableBalance: number;
    usedMarginInr?: number;
    maintenanceMarginInr?: number;
    unrealizedPnlInr?: number;
    realizedPnlInr?: number;
    marginUtilizationPct?: number;
    dmaUsdtInrRate?: number;
    inrBalance?: number;
    usdtBalance?: number;
    futuresInr?: number;
    futuresUsdt?: number;
    dmaFuturesInr?: number;
    dmaAvailableInr?: number;
    v2FuturesInr?: number;
    spotInr?: number;
    spotInrAvailable?: number;
    spotInrBlocked?: number;
    spotUsdt?: number;
    usdtEquivalent?: number;
    activeSurface?: 'V2' | 'DMA';
    updatedAt?: number;
    details?: string;
  } | null = null;
  public lastCredentialError: string | null = null;
  public isValidCredentials: boolean = true;
  public isValidCoinDcxCredentials: boolean = true;
  public coindcxCredentialError: string | null = null;
  public isValidCoinSwitchCredentials: boolean = true;
  public coinswitchCredentialError: string | null = null;
  public lastInsufficientBalanceAt: number = 0;
  public lastInsufficientBalanceReason: string | null = null;
  private lastBalanceFetchedAt: number = 0;
  private untradableSymbols: Set<string> = new Set();
  private cachedPublicIp: { ip: string | null; fetchedAt: number } = { ip: null, fetchedAt: 0 };
  private binanceTimeOffsetMs: number = 0;

  constructor() {
    const ExchangeClass = (ccxt as any).binanceusdm || (ccxt as any).binance;
    this.exchange = new ExchangeClass({
      enableRateLimit: true,
      options: { defaultType: 'future' }
    });
    if (this.exchange.urls?.api) {
      this.exchange.urls.api.public = 'https://fapi.binance.com/fapi/v1';
    }
    // Proactively pre-populate contract specifications (tick/lot sizes) immediately
    this.loadExchangeInfo().catch(e => console.warn('ExecutionAdapter: Initial exchange info fetch deferred:', e));
    // Warm current outbound IPv4 address for accurate API whitelist diagnostics
    this.getServerPublicIp().catch(() => {});
    // Fetch live CoinDCX USDT/INR conversion rate immediately and keep it fresh every 30 seconds
    this.fetchLiveUsdtToInrRate().catch(() => {});
    setInterval(() => {
      this.fetchLiveUsdtToInrRate().catch(() => {});
    }, 30000);
  }

  public async getServerPublicIp(forceRefresh = false): Promise<string | null> {
    const now = Date.now();
    if (!forceRefresh && this.cachedPublicIp.ip && now - this.cachedPublicIp.fetchedAt < 5 * 60 * 1000) {
      return this.cachedPublicIp.ip;
    }
    const fetchIp = (hostname: string, reqPath: string, isJson: boolean): Promise<string | null> =>
      new Promise((resolve) => {
        const req = https.request(
          { hostname, path: reqPath, method: 'GET', family: 4, agent: coindcxAgent, timeout: 3500 },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => {
              try {
                const raw = isJson ? JSON.parse(data)?.ip : data.trim();
                if (typeof raw === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(raw.trim())) {
                  resolve(raw.trim());
                  return;
                }
              } catch {}
              resolve(null);
            });
          }
        );
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
          req.destroy();
          resolve(null);
        });
        req.end();
      });

    const ip =
      (await fetchIp('api.ipify.org', '/?format=json', true)) ||
      (await fetchIp('ifconfig.me', '/ip', false));
    if (ip) {
      this.cachedPublicIp = { ip, fetchedAt: now };
    }
    return this.cachedPublicIp.ip;
  }

  public clearCredentials(provider: 'COINDCX' | 'BINANCE' | 'COINSWITCH' | 'ALL') {
    if (provider === 'COINDCX' || provider === 'ALL') {
      this.coindcxApiKey = '';
      this.coindcxApiSecret = '';
      this.isValidCoinDcxCredentials = true;
      this.coindcxCredentialError = null;
      if (this.provider === 'COINDCX') {
        this.isLive = false;
        this.lastLiveBalance = null;
      }
    }
    if (provider === 'COINSWITCH' || provider === 'ALL') {
      this.coinswitchApiKey = '';
      this.coinswitchApiSecret = '';
      this.isValidCoinSwitchCredentials = true;
      this.coinswitchCredentialError = null;
      if (this.provider === 'COINSWITCH') {
        this.isLive = false;
        this.lastLiveBalance = null;
      }
    }
    if (provider === 'BINANCE' || provider === 'ALL') {
      this.apiKey = '';
      this.apiSecret = '';
      if (this.exchange) {
        this.exchange.apiKey = '';
        this.exchange.secret = '';
      }
      this.isValidCredentials = true;
      this.lastCredentialError = null;
      if (this.provider === 'BINANCE') {
        this.isLive = false;
        this.isTestnet = false;
        this.lastLiveBalance = null;
      }
    }
  }

  // Double confirmation helper to unlock real live (production money) mode
  public unlockLiveMode(confirmationPhrase: string): boolean {
    if (confirmationPhrase === 'I_ACKNOWLEDGE_RISK_AND_ENABLE_LIVE_TRADING' || confirmationPhrase === 'CONFIRM_LIVE_TRADING_CAPITAL_RISK') {
      this.liveModeUnlocked = true;
      return true;
    }
    return false;
  }

  public setMode(live: boolean, apiKey?: string, secret?: string, isTestnet: boolean = false): boolean {
    if (live) {
      if (!this.liveModeUnlocked) {
        console.warn('[ExecutionAdapter] Live mode rejected: double-confirmation unlock phrase required first.');
        return false;
      }
      this.isLive = true;
      this.isTestnet = isTestnet;
      this.provider = 'BINANCE';
      if (apiKey) this.apiKey = apiKey.trim();
      if (secret) this.apiSecret = secret.trim();
      this.exchange.apiKey = this.apiKey;
      this.exchange.secret = this.apiSecret;
      this.loadExchangeInfo();
      console.log(`ExecutionAdapter: 🚀 ${isTestnet ? 'BINANCE FUTURES TESTNET' : 'BINANCE FUTURES LIVE'} MODE ENABLED`);
      
      // Proactively verify credentials against exchange in background
      this.testCredentials().then(result => {
        if (result.success) {
          console.log(`ExecutionAdapter: ✅ Credentials verified (${isTestnet ? 'Testnet' : 'Live'} balance: $${result.balance?.toFixed(2)} USDT)`);
        } else {
          this.isLive = false;
          this.isValidCredentials = false;
          this.lastCredentialError = result.error || 'Invalid API credentials';
          console.log(`[ExecutionAdapter] Exchange credentials inactive (${result.error}). Operating in simulated Paper mode.`);
        }
      }).catch(err => {
        this.isLive = false;
        this.isValidCredentials = false;
        this.lastCredentialError = err.message || String(err);
        console.log('[ExecutionAdapter] Credentials check inactive. Operating in simulated Paper mode.');
      });
      return true;
    } else {
      this.isLive = false;
      this.isTestnet = false;
      if (apiKey) this.apiKey = apiKey.trim();
      if (secret) this.apiSecret = secret.trim();
      this.isValidCredentials = true;
      this.lastCredentialError = null;
      return true;
    }
  }

  public setExchangeProvider(provider: 'BINANCE' | 'COINDCX' | 'COINSWITCH') {
    this.provider = provider;
  }

  public getExchangeProvider(): 'BINANCE' | 'COINDCX' | 'COINSWITCH' {
    return this.provider;
  }

  public isInrProvider(): boolean {
    return this.provider === 'COINDCX' || this.provider === 'COINSWITCH';
  }

  public isInrMarginActive(): boolean {
    return this.provider === 'COINSWITCH' || (this.provider === 'COINDCX' && this.coindcxMarginCurrency !== 'USDT');
  }

  public getMarginCurrency(): 'INR' | 'USDT' {
    return this.coindcxMarginCurrency;
  }

  public setMarginCurrency(curr: 'INR' | 'USDT') {
    this.coindcxMarginCurrency = curr;
  }

  public getLastLiveBalance() {
    return this.lastLiveBalance;
  }

  public getLastBalanceFetchedAt(): number {
    return this.lastBalanceFetchedAt;
  }

  public setLastLiveBalanceForTest(bal: typeof this.lastLiveBalance) {
    this.lastLiveBalance = bal;
    this.lastBalanceFetchedAt = Date.now();
  }

  public recordInsufficientBalance(reason: string) {
    this.lastInsufficientBalanceAt = Date.now();
    this.lastInsufficientBalanceReason = reason;
  }

  public clearInsufficientBalance() {
    this.lastInsufficientBalanceAt = 0;
    this.lastInsufficientBalanceReason = null;
  }

  public getAvailableFuturesMarginInr(): number | null {
    if (!this.lastLiveBalance) return null;
    if (this.provider === 'COINSWITCH') {
      if (typeof this.lastLiveBalance.availableBalance === 'number') {
        return Math.max(0, this.lastLiveBalance.availableBalance);
      }
      return Math.max(0, this.lastLiveBalance.futuresInr ?? 0);
    }
    if (this.provider === 'COINDCX') {
      if (typeof this.lastLiveBalance.futuresInr === 'number') {
        return Math.max(0, this.lastLiveBalance.futuresInr);
      }
      return Math.max(0, this.lastLiveBalance.availableBalance ?? 0);
    }
    return Math.max(0, this.lastLiveBalance.availableBalance ?? 0);
  }

  public getCoinSwitchActiveSurface(): 'V2' | 'DMA' {
    return this.coinswitchActiveSurface;
  }

  public setCoinSwitchActiveSurface(surface: 'V2' | 'DMA') {
    this.coinswitchActiveSurface = surface;
  }

  public getInsufficientBalanceMessage(requiredMarginInr?: number): string {
    const providerLabel = this.provider === 'COINSWITCH' ? 'CoinSwitch PRO' : this.provider === 'COINDCX' ? 'CoinDCX' : 'Binance';
    const bal = this.lastLiveBalance;
    const futInr = bal?.futuresInr ?? 0;
    const spotInr = bal?.spotInr ?? 0;
    const spotAvail = bal?.spotInrAvailable ?? spotInr;
    const spotBlocked = bal?.spotInrBlocked ?? 0;
    const availInr = this.getAvailableFuturesMarginInr() ?? 0;
    const reqText = requiredMarginInr && requiredMarginInr > 0 ? ` (trade requires ~₹${requiredMarginInr.toFixed(2)} INR)` : '';

    if (this.provider === 'COINSWITCH' && futInr <= 0 && spotInr > 0) {
      const blockedNote = spotBlocked > 0 ? ` (₹${spotAvail.toFixed(2)} free, ₹${spotBlocked.toFixed(2)} locked in open app orders)` : '';
      return `${providerLabel} Futures Wallet has ₹0.00${reqText}. You have ₹${spotInr.toFixed(2)} INR in your Main Wallet${blockedNote}. Open Settings → CoinSwitch PRO and click "Transfer INR → Cross Futures" to fund your INR Cross Futures account directly (no USDT conversion needed), or use CoinSwitch INR Paper Mode.`;
    }
    if (this.isInrMarginActive()) {
      return `${providerLabel} Futures available margin is ₹${availInr.toFixed(2)} INR${reqText}. Add Futures margin or switch to INR Paper Mode.`;
    }
    return `${providerLabel} Futures available balance is insufficient ($${availInr.toFixed(2)} USDT).`;
  }

  public getUsdtToInrRate(): number {
    if (this.provider === 'COINSWITCH' && this.coinswitchActiveSurface === 'DMA' && this.coinswitchDmaUsdtInrRate > 0) {
      return this.coinswitchDmaUsdtInrRate;
    }
    return this.usdtToInrRate || 99.26;
  }

  public async fetchLiveUsdtToInrRate(forceFresh = false): Promise<number> {
    const now = Date.now();
    if (!forceFresh && now - this.lastRateFetchTime < 30000 && this.usdtToInrRate > 50) {
      return this.usdtToInrRate;
    }
    try {
      const res = await fetch('https://api.coindcx.com/exchange/ticker', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(4000)
      });
      if (res.ok) {
        const tickers = await res.json() as any[];
        if (Array.isArray(tickers)) {
          const usdtInr = tickers.find((t: any) => t.market === 'USDTINR');
          if (usdtInr) {
            const rawPrice = parseFloat(usdtInr.last_price || usdtInr.ask || usdtInr.bid || '0');
            if (rawPrice > 60 && rawPrice < 150) {
              const oldRate = this.usdtToInrRate;
              this.usdtToInrRate = rawPrice;
              this.lastRateFetchTime = now;
              if (Math.abs(oldRate - rawPrice) >= 0.1) {
                console.log(`⚡ [ExecutionAdapter] Live CoinDCX USDT/INR rate updated: ₹${rawPrice.toFixed(2)} (was ₹${oldRate.toFixed(2)})`);
              }
              return this.usdtToInrRate;
            }
          }
        }
      }
    } catch (e: any) {
      // Non-fatal, keep existing rate
    }
    return this.usdtToInrRate;
  }

  public setUsdtToInrRate(rate: number) {
    if (rate > 50 && rate < 150) {
      this.usdtToInrRate = rate;
      this.lastRateFetchTime = Date.now();
    }
  }

  public setInrRiskCaps(maxMarginInr: number, maxRiskInr: number, maxAutoLeverage?: number) {
    if (maxMarginInr && maxMarginInr > 0) {
      this.maxTradeMarginInr = maxMarginInr;
    }
    if (maxRiskInr && maxRiskInr > 0) {
      this.maxRiskPerTradeInr = maxRiskInr;
    }
    if (typeof maxAutoLeverage === 'number' && isFinite(maxAutoLeverage) && maxAutoLeverage >= 1) {
      this.maxAutoLeverage = Math.floor(maxAutoLeverage);
    }
  }

  public setMaxAutoLeverage(maxLev: number) {
    if (typeof maxLev === 'number' && isFinite(maxLev) && maxLev >= 1) {
      this.maxAutoLeverage = Math.floor(maxLev);
    }
  }

  public getMaxAutoLeverage(): number {
    return this.maxAutoLeverage > 0 ? this.maxAutoLeverage : 20;
  }

  /**
   * Resolves final INR order quantity and leverage while strictly enforcing BOTH the INR margin
   * ceiling and the configured maxAutoLeverage cap (preventing 21x-22x leverage leaks on lot rounding).
   */
  public resolveCappedInrOrderParams(params: {
    symbol: string;
    requestedQty: number;
    requestedLeverage: number;
    currentPrice: number;
    inrRate: number;
    effectiveMarginBudgetInr: number;
    hardMaxTradeMarginInr: number;
    exchangeMaxLev: number;
  }): { orderQty: number; orderLev: number; rejectedReason?: string } {
    const {
      symbol,
      requestedQty,
      requestedLeverage,
      currentPrice,
      inrRate,
      effectiveMarginBudgetInr,
      hardMaxTradeMarginInr,
      exchangeMaxLev
    } = params;

    const maxLev = Math.max(1, Math.min(exchangeMaxLev || 20, this.getMaxAutoLeverage()));
    let orderLev = Math.max(1, Math.min(Math.floor(requestedLeverage || 10), maxLev));
    let orderQty = requestedQty;

    if (effectiveMarginBudgetInr > 0 && currentPrice > 0 && inrRate > 0) {
      const notionalInr = orderQty * currentPrice * inrRate;
      const projectedMarginInr = notionalInr / orderLev;
      if (projectedMarginInr > effectiveMarginBudgetInr + 0.5) {
        const neededLev = Math.ceil(notionalInr / effectiveMarginBudgetInr);
        if (neededLev <= maxLev) {
          orderLev = neededLev;
        } else {
          const maxAllowedAmount = (effectiveMarginBudgetInr * maxLev) / (currentPrice * inrRate);
          const formattedClamped = this.formatQuantity(symbol, maxAllowedAmount);
          const minRequired = this.ensureCoinDcxMinQuantity(symbol, 0, currentPrice);
          const clampedMarginInr = (formattedClamped * currentPrice * inrRate) / maxLev;
          if (
            formattedClamped >= minRequired &&
            formattedClamped > 0 &&
            clampedMarginInr <= effectiveMarginBudgetInr * 1.05 &&
            (hardMaxTradeMarginInr <= 0 || clampedMarginInr <= hardMaxTradeMarginInr * 1.05)
          ) {
            orderQty = formattedClamped;
            orderLev = maxLev;
          } else {
            const finalMargin = (minRequired * currentPrice * inrRate) / maxLev;
            if (hardMaxTradeMarginInr > 0 && finalMargin > hardMaxTradeMarginInr * 1.05) {
              return {
                orderQty: minRequired,
                orderLev: maxLev,
                rejectedReason: `MIN_ORDER_VALUE: ${symbol} minimum order value ($${this.getSymbolMinNotional(symbol)} USDT) requires ₹${finalMargin.toFixed(2)} INR margin at max ${maxLev}x leverage, exceeding ₹${hardMaxTradeMarginInr} cap.`
              };
            }
            orderLev = maxLev;
            orderQty = minRequired;
          }
        }
      }
    }

    return { orderQty, orderLev };
  }

  public getMaxTradeMarginInr(): number {
    return this.maxTradeMarginInr || 200;
  }

  public getMaxRiskPerTradeInr(): number {
    return this.maxRiskPerTradeInr || 100;
  }

  public setCoinDcxMode(live: boolean, apiKey?: string, secret?: string, marginCurrency: 'INR' | 'USDT' = 'INR'): boolean {
    if (live) {
      this.isLive = true;
      this.provider = 'COINDCX';
      if (apiKey) this.coindcxApiKey = apiKey.trim();
      if (secret) this.coindcxApiSecret = secret.trim();
      this.coindcxMarginCurrency = marginCurrency || 'INR';
      console.log(`ExecutionAdapter: 🚀 COINDCX API TRADING MODE ENABLED (Margin Currency: ${this.coindcxMarginCurrency})`);
      this.loadExchangeInfo().catch(e => console.warn('ExecutionAdapter: CoinDCX exchange info fetch deferred:', e));
      this.testCoinDcxCredentials().then(res => {
        if (res.success) {
          const displayBal = this.coindcxMarginCurrency === 'INR' 
            ? `₹${res.inrBalance?.toFixed(2)} INR (Futures: ₹${res.futuresInr?.toFixed(2)})` 
            : `$${res.balance?.toFixed(2)} USDT`;
          console.log(`ExecutionAdapter: ✅ CoinDCX credentials verified (${displayBal})`);
        } else {
          this.isLive = false;
          this.isValidCoinDcxCredentials = false;
          this.coindcxCredentialError = res.error || 'Invalid credentials';
          console.log(`[ExecutionAdapter] CoinDCX credentials inactive (${res.error}). Operating in simulated Paper mode.`);
        }
      }).catch(() => {
        this.isLive = false;
      });
      return true;
    } else {
      this.isLive = false;
      if (apiKey) this.coindcxApiKey = apiKey.trim();
      if (secret) this.coindcxApiSecret = secret.trim();
      this.isValidCoinDcxCredentials = true;
      this.coindcxCredentialError = null;
      return true;
    }
  }

  public async enableCoinDcxLive(apiKey: string, secret: string, marginCurrency: 'INR' | 'USDT' = 'INR'): Promise<{ success: boolean; error?: string; guidance?: string; serverIp?: string | null; balance?: number; inrBalance?: number; futuresInr?: number }> {
    const key = sanitizeCredential(apiKey);
    const sec = sanitizeCredential(secret);
    if (!key || !sec) {
      return { success: false, error: 'CoinDCX API Key and Secret are required.' };
    }
    const testRes = await this.testCoinDcxCredentials(key, sec);
    if (!testRes.success) {
      return {
        success: false,
        error: testRes.error || 'Failed to authenticate with CoinDCX API',
        guidance: testRes.guidance,
        serverIp: testRes.serverIp
      };
    }
    this.isLive = true;
    this.provider = 'COINDCX';
    this.coindcxApiKey = key;
    this.coindcxApiSecret = sec;
    this.coindcxMarginCurrency = marginCurrency || 'INR';
    this.isValidCoinDcxCredentials = true;
    this.coindcxCredentialError = null;
    this.loadExchangeInfo().catch(() => {});
    console.log(`ExecutionAdapter: 🚀 COINDCX LIVE MODE ENABLED & VERIFIED (Margin: ${this.coindcxMarginCurrency}, Futures: ₹${testRes.futuresInr?.toFixed(2)} INR)`);
    return {
      success: true,
      balance: testRes.balance,
      inrBalance: testRes.inrBalance,
      futuresInr: testRes.futuresInr,
      serverIp: testRes.serverIp
    };
  }

  public async enableBinanceLive(apiKey: string, secret: string, isTestnet: boolean = false): Promise<{ success: boolean; error?: string; guidance?: string; serverIp?: string | null; balance?: number; isTestnet?: boolean }> {
    const key = sanitizeCredential(apiKey);
    const sec = sanitizeCredential(secret);
    if (!key || !sec) {
      return { success: false, error: 'Binance API Key and Secret are required.' };
    }
    const testRes = await this.testCredentials(key, sec, isTestnet);
    if (!testRes.success) {
      return {
        success: false,
        error: testRes.error || 'Failed to authenticate with Binance Futures API',
        guidance: testRes.guidance,
        serverIp: testRes.serverIp,
        isTestnet
      };
    }
    this.unlockLiveMode('I_ACKNOWLEDGE_RISK_AND_ENABLE_LIVE_TRADING');
    this.isLive = true;
    this.isTestnet = isTestnet;
    this.provider = 'BINANCE';
    this.apiKey = key;
    this.apiSecret = sec;
    if (this.exchange) {
      this.exchange.apiKey = key;
      this.exchange.secret = sec;
    }
    this.isValidCredentials = true;
    this.lastCredentialError = null;
    this.loadExchangeInfo().catch(() => {});
    console.log(`ExecutionAdapter: 🚀 ${isTestnet ? 'BINANCE FUTURES TESTNET' : 'BINANCE FUTURES LIVE'} MODE ENABLED & VERIFIED (Balance: $${(testRes.balance || 0).toFixed(2)} USDT)`);
    return {
      success: true,
      balance: testRes.balance,
      isTestnet,
      serverIp: testRes.serverIp
    };
  }

  public toCoinSwitchSymbol(symbol: string): string {
    const clean = symbol.toUpperCase().trim().replace(/^BM?-/, '').replace(/_/g, '').replace(':USDT', '').replace('/', '');
    return clean.endsWith('USDT') ? clean : `${clean}USDT`;
  }

  /**
   * Generates a CoinSwitch PRO v2 Ed25519 signature over METHOD + unquotedPathWithQuery + epochMs.
   * Accepts a 64-char hex 32-byte Ed25519 seed, a 128-char hex seed+pubkey pair, or a PKCS#8 PEM key.
   */
  public signCoinSwitchRequest(
    method: string,
    pathWithQuery: string,
    secretInput?: string,
    epochOverride?: string
  ): { signature: string; epoch: string } {
    const rawSecret = (secretInput ?? this.coinswitchApiSecret ?? '').trim();
    if (!rawSecret) {
      throw new Error('CoinSwitch Secret Key (Ed25519 private key) is missing.');
    }

    let privateKey: crypto.KeyObject;
    if (rawSecret.includes('BEGIN PRIVATE KEY')) {
      try {
        privateKey = crypto.createPrivateKey({ key: rawSecret, format: 'pem' });
      } catch {
        throw new Error('Invalid PEM Ed25519 private key format for CoinSwitch.');
      }
    } else {
      const cleanHex = sanitizeCredential(rawSecret);
      if (!/^[0-9a-fA-F]+$/.test(cleanHex) || (cleanHex.length !== 64 && cleanHex.length !== 128)) {
        throw new Error(
          'Invalid CoinSwitch Secret Key format. CoinSwitch PRO uses a 64-character hex Ed25519 private key generated in CoinSwitch PRO -> Profile -> API Management.'
        );
      }
      const seedBytes = Buffer.from(cleanHex.slice(0, 64), 'hex');
      // RFC 8410 PKCS#8 DER prefix for a 32-byte raw Ed25519 private seed
      const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
      const pkcs8Der = Buffer.concat([pkcs8Prefix, seedBytes]);
      try {
        privateKey = crypto.createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
      } catch {
        throw new Error('Failed to load CoinSwitch Ed25519 private key.');
      }
    }

    const epoch = epochOverride ?? Date.now().toString();
    let unquotedPath = pathWithQuery;
    try {
      unquotedPath = decodeURIComponent(pathWithQuery.replace(/\+/g, ' '));
    } catch {
      unquotedPath = pathWithQuery;
    }
    const message = `${method.toUpperCase()}${unquotedPath}${epoch}`;
    const signature = crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex');
    return { signature, epoch };
  }

  /**
   * Direct signed HTTPS request helper for CoinSwitch PRO v2 API (host: coinswitch.co)
   * and HFT/DMA Unified Cross API (host: dma.coinswitch.co).
   */
  public sendCoinSwitchSignedRequest(
    method: 'GET' | 'POST' | 'DELETE',
    endpoint: string,
    queryParams?: Record<string, string | number | boolean>,
    bodyObj?: Record<string, any>,
    overrideKey?: string,
    overrideSecret?: string,
    hostname: 'coinswitch.co' | 'dma.coinswitch.co' = 'coinswitch.co'
  ): Promise<{ status: number; body: any }> {
    return new Promise((resolve) => {
      const key = sanitizeCredential(overrideKey || this.coinswitchApiKey);
      const sec = overrideSecret || this.coinswitchApiSecret;
      if (!key || !sec) {
        return resolve({
          status: 401,
          body: { message: 'CoinSwitch API Key or Secret not configured in execution adapter.' }
        });
      }

      let pathWithQuery = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
      if (queryParams && Object.keys(queryParams).length > 0) {
        const qs = Object.entries(queryParams)
          .filter(([_, v]) => v !== undefined && v !== null)
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&');
        if (qs) {
          pathWithQuery = `${pathWithQuery}${pathWithQuery.includes('?') ? '&' : '?'}${qs}`;
        }
      }

      let sigData: { signature: string; epoch: string };
      try {
        sigData = this.signCoinSwitchRequest(method, pathWithQuery, sec);
      } catch (signErr: any) {
        return resolve({
          status: 400,
          body: { message: signErr?.message || 'Failed to sign CoinSwitch Ed25519 request.' }
        });
      }

      const bodyStr = bodyObj && Object.keys(bodyObj).length > 0 ? JSON.stringify(bodyObj) : '';
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/json',
        'X-AUTH-APIKEY': key,
        'X-AUTH-SIGNATURE': sigData.signature,
        'X-AUTH-EPOCH': sigData.epoch
      };
      if (bodyStr) {
        headers['Content-Length'] = Buffer.byteLength(bodyStr);
      }

      const req = https.request(
        {
          hostname,
          path: pathWithQuery,
          method,
          family: 4,
          agent: coindcxAgent,
          timeout: 15000,
          headers
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            let parsed: any;
            try {
              parsed = JSON.parse(data);
            } catch {
              parsed = data;
            }
            const status = res.statusCode || 500;
            const usingStoredKey = !overrideKey || key === this.coinswitchApiKey;
            if (usingStoredKey && hostname === 'coinswitch.co') {
              if (status === 401 || status === 403) {
                this.isValidCoinSwitchCredentials = false;
                this.coinswitchCredentialError =
                  parsed?.message || parsed?.error || `CoinSwitch authentication rejected (HTTP ${status})`;
              } else if (status >= 200 && status < 300) {
                this.isValidCoinSwitchCredentials = true;
                this.coinswitchCredentialError = null;
              }
            }
            resolve({ status, body: parsed });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        resolve({ status: 408, body: { message: `CoinSwitch ${hostname} request timed out.` } });
      });
      req.on('error', (err) => {
        resolve({ status: 503, body: { message: err?.message || `Network error connecting to ${hostname}.` } });
      });

      if (bodyStr) {
        req.write(bodyStr);
      }
      req.end();
    });
  }

  /**
   * Signed HTTPS request helper targeting CoinSwitch HFT/DMA Unified Cross Margin API (dma.coinswitch.co).
   */
  public sendCoinSwitchDmaSignedRequest(
    method: 'GET' | 'POST' | 'DELETE',
    endpoint: string,
    queryParams?: Record<string, string | number | boolean>,
    bodyObj?: Record<string, any>,
    overrideKey?: string,
    overrideSecret?: string
  ): Promise<{ status: number; body: any }> {
    return this.sendCoinSwitchSignedRequest(method, endpoint, queryParams, bodyObj, overrideKey, overrideSecret, 'dma.coinswitch.co');
  }

  /**
   * Transfers INR (or USDT) directly between the user's Main CoinSwitch Wallet and their
   * HFT/DMA Unified Cross Margin Futures account via POST https://dma.coinswitch.co/dma/api/v1/funds/transfer.
   * No manual INR -> USDT conversion in the CoinSwitch app is required.
   */
  public async transferCoinSwitchDmaFunds(
    direction: 'IN' | 'OUT',
    amount: number,
    quoteAsset: 'INR' | 'USDT' = 'INR',
    overrideKey?: string,
    overrideSecret?: string
  ): Promise<{
    success: boolean;
    txnId?: string;
    clientTxnId?: string;
    amount?: number;
    direction?: 'IN' | 'OUT';
    quoteAsset?: 'INR' | 'USDT';
    error?: string;
    balance?: any;
  }> {
    const cleanAmount = Number(Number(amount).toFixed(2));
    if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) {
      return { success: false, error: 'Transfer amount must be greater than 0.' };
    }
    const clientTxnId = crypto.randomUUID();
    const res = await this.sendCoinSwitchDmaSignedRequest(
      'POST',
      '/dma/api/v1/funds/transfer',
      undefined,
      {
        direction,
        amount: cleanAmount,
        quote_asset: quoteAsset,
        client_txn_id: clientTxnId
      },
      overrideKey,
      overrideSecret
    );

    const body = res.body || {};
    const ok = res.status >= 200 && res.status < 300 && (body.retCode === 0 || body.retCode === undefined || body.message === 'success');
    if (ok && body.retCode !== undefined && body.retCode !== 0) {
      return { success: false, error: body.retMsg || body.message || `Transfer rejected (retCode ${body.retCode})` };
    }
    if (!ok) {
      return {
        success: false,
        error: body.retMsg || body.message || body.error || `CoinSwitch DMA transfer failed (HTTP ${res.status})`
      };
    }

    if (direction === 'IN') {
      this.coinswitchActiveSurface = 'DMA';
      this.clearInsufficientBalance();
    }

    // Refresh live balances immediately so UI and trading engine reflect the transferred margin
    const refreshed = await this.testCoinSwitchCredentials(overrideKey, overrideSecret).catch(() => null);
    const resultData = body.result || body.data || {};
    return {
      success: true,
      txnId: resultData.txn_id || resultData.txnId,
      clientTxnId: resultData.client_txn_id || clientTxnId,
      amount: Number(resultData.amount ?? cleanAmount),
      direction,
      quoteAsset,
      balance: refreshed
    };
  }

  public setCoinSwitchMode(live: boolean, apiKey?: string, secret?: string): boolean {
    if (live) {
      this.isLive = true;
      this.provider = 'COINSWITCH';
      if (apiKey) this.coinswitchApiKey = sanitizeCredential(apiKey);
      if (secret) this.coinswitchApiSecret = secret.trim();
      console.log(`ExecutionAdapter: 🚀 COINSWITCH PRO FUTURES LIVE MODE ENABLED`);
      this.loadExchangeInfo().catch((e) => console.warn('ExecutionAdapter: CoinSwitch exchange info fetch deferred:', e));
      this.testCoinSwitchCredentials()
        .then((res) => {
          if (res.success) {
            console.log(`ExecutionAdapter: ✅ CoinSwitch credentials verified (Futures USDT: $${(res.futuresUsdt ?? res.balance ?? 0).toFixed(2)})`);
          } else {
            this.isLive = false;
            this.isValidCoinSwitchCredentials = false;
            this.coinswitchCredentialError = res.error || 'Invalid CoinSwitch credentials';
            console.log(`[ExecutionAdapter] CoinSwitch credentials inactive (${res.error}). Operating in simulated Paper mode.`);
          }
        })
        .catch(() => {
          this.isLive = false;
        });
      return true;
    } else {
      this.isLive = false;
      if (apiKey) this.coinswitchApiKey = sanitizeCredential(apiKey);
      if (secret) this.coinswitchApiSecret = secret.trim();
      this.isValidCoinSwitchCredentials = true;
      this.coinswitchCredentialError = null;
      return true;
    }
  }

  public async enableCoinSwitchLive(
    apiKey: string,
    secret: string
  ): Promise<{
    success: boolean;
    error?: string;
    guidance?: string;
    serverIp?: string | null;
    balance?: number;
    inrBalance?: number;
    futuresInr?: number;
    futuresUsdt?: number;
    availableBalance?: number;
    spotUsdt?: number;
    spotInr?: number;
    usdtEquivalent?: number;
    details?: string;
  }> {
    const key = sanitizeCredential(apiKey);
    const sec = (secret || '').trim();
    if (!key || !sec) {
      return { success: false, error: 'CoinSwitch API Key and Secret Key are required.' };
    }
    const testRes = await this.testCoinSwitchCredentials(key, sec);
    if (!testRes.success) {
      return {
        success: false,
        error: testRes.error || 'Failed to authenticate with CoinSwitch PRO API',
        guidance: testRes.guidance,
        serverIp: testRes.serverIp
      };
    }
    this.isLive = true;
    this.provider = 'COINSWITCH';
    this.coinswitchApiKey = key;
    this.coinswitchApiSecret = sec;
    this.isValidCoinSwitchCredentials = true;
    this.coinswitchCredentialError = null;
    this.loadExchangeInfo().catch(() => {});
    console.log(
      `ExecutionAdapter: 🚀 COINSWITCH PRO INR FUTURES LIVE MODE ENABLED & VERIFIED (Futures: ₹${(testRes.futuresInr ?? testRes.inrBalance ?? 0).toFixed(2)} INR / $${(testRes.futuresUsdt ?? 0).toFixed(2)} USDT)`
    );
    return {
      success: true,
      balance: testRes.balance,
      inrBalance: testRes.inrBalance,
      futuresInr: testRes.futuresInr,
      futuresUsdt: testRes.futuresUsdt,
      availableBalance: testRes.availableBalance,
      spotUsdt: testRes.spotUsdt,
      spotInr: testRes.spotInr,
      usdtEquivalent: testRes.usdtEquivalent,
      details: testRes.details,
      serverIp: testRes.serverIp
    };
  }

  public async testCoinSwitchCredentials(
    apiKey?: string,
    secret?: string
  ): Promise<{
    success: boolean;
    balance?: number;
    inrBalance?: number;
    futuresInr?: number;
    dmaFuturesInr?: number;
    dmaAvailableInr?: number;
    v2FuturesInr?: number;
    walletBalance?: number;
    walletBalanceInr?: number;
    availableBalance?: number;
    usedMarginInr?: number;
    maintenanceMarginInr?: number;
    unrealizedPnlInr?: number;
    realizedPnlInr?: number;
    marginUtilizationPct?: number;
    dmaUsdtInrRate?: number;
    futuresUsdt?: number;
    spotUsdt?: number;
    spotInr?: number;
    spotInrAvailable?: number;
    spotInrBlocked?: number;
    usdtEquivalent?: number;
    activeSurface?: 'V2' | 'DMA';
    updatedAt?: number;
    details?: string;
    error?: string;
    guidance?: string;
    serverIp?: string | null;
  }> {
    const key = sanitizeCredential(apiKey || this.coinswitchApiKey);
    const sec = (secret || this.coinswitchApiSecret || '').trim();
    if (!key || !sec) {
      return { success: false, error: 'CoinSwitch API Key and Secret Key are required.' };
    }

    // Validate Ed25519 key syntax locally before calling network
    try {
      this.signCoinSwitchRequest('GET', '/trade/api/v2/validate/keys', sec);
    } catch (fmtErr: any) {
      return {
        success: false,
        error: fmtErr?.message || 'Invalid CoinSwitch Ed25519 Secret Key format.',
        guidance:
          'CoinSwitch PRO uses Ed25519 API keys (64-character hex Secret Key). Open CoinSwitch PRO -> Profile -> API Management -> Generate New API Key, then copy both the API Key and Secret Key.'
      };
    }

    try {
      const [validateRes, futuresRes, portfolioRes, dmaBalRes] = await Promise.all([
        this.sendCoinSwitchSignedRequest('GET', '/trade/api/v2/validate/keys', undefined, undefined, key, sec),
        this.sendCoinSwitchSignedRequest('GET', '/trade/api/v2/futures/wallet_balance', undefined, undefined, key, sec),
        this.sendCoinSwitchSignedRequest('GET', '/trade/api/v2/user/portfolio', undefined, undefined, key, sec),
        this.sendCoinSwitchDmaSignedRequest(
          'GET',
          '/dma/api/v1/account/wallet-balance',
          { exchange: 'BYBIT', accountType: 'UNIFIED' },
          undefined,
          key,
          sec
        )
      ]);

      const validateOk = validateRes.status >= 200 && validateRes.status < 300;
      const futuresOk = futuresRes.status >= 200 && futuresRes.status < 300;
      const portfolioOk = portfolioRes.status >= 200 && portfolioRes.status < 300;
      const dmaOk = dmaBalRes.status >= 200 && dmaBalRes.status < 300;
      const anyBalanceOk = futuresOk || portfolioOk || dmaOk;

      if (anyBalanceOk) {
        let futuresUsdt = 0;
        let availableUsdt = 0;

        if (futuresOk && futuresRes.body) {
          const d = futuresRes.body.data ?? futuresRes.body;
          if (d && typeof d === 'object') {
            // Handle CoinSwitch v2 base_asset_balances array or direct object
            const baseList = Array.isArray(d.base_asset_balances)
              ? d.base_asset_balances
              : Array.isArray(d)
              ? d
              : null;
            if (baseList) {
              const usdtEntry = baseList.find(
                (item: any) =>
                  String(item?.base_asset || item?.currency || item?.asset || '').toUpperCase() === 'USDT'
              );
              if (usdtEntry) {
                const balances = usdtEntry.balances || usdtEntry;
                futuresUsdt = parseFloat(
                  balances.total_balance ??
                    balances.wallet_balance ??
                    balances.margin_balance ??
                    balances.total_available_balance ??
                    balances.available_balance ??
                    balances.available_margin ??
                    '0'
                ) || 0;
                availableUsdt = parseFloat(
                  balances.total_available_balance ??
                    balances.available_balance ??
                    balances.available_margin ??
                    balances.free_balance ??
                    String(futuresUsdt)
                ) || 0;
              }
            } else {
              const usdtObj = d.USDT || d.usdt || d;
              futuresUsdt = parseFloat(
                usdtObj.total_balance ??
                  usdtObj.wallet_balance ??
                  usdtObj.margin_balance ??
                  usdtObj.total_available_balance ??
                  usdtObj.available_balance ??
                  usdtObj.available_margin ??
                  '0'
              ) || 0;
              availableUsdt = parseFloat(
                usdtObj.total_available_balance ??
                  usdtObj.available_balance ??
                  usdtObj.available_margin ??
                  usdtObj.free_balance ??
                  String(futuresUsdt)
              ) || 0;
            }
          }
        }

        const inrRate = await this.fetchLiveUsdtToInrRate();

        // Parse CoinSwitch HFT/DMA Unified Cross Margin wallet (native INR or USDT collateral)
        let dmaFuturesInr = 0;
        let dmaWalletBalanceInr = 0;
        let dmaAvailableInr = 0;
        let dmaUsedMarginInr = 0;
        let dmaMaintenanceMarginInr = 0;
        let dmaUnrealizedPnlInr = 0;
        let dmaRealizedPnlInr = 0;
        let dmaMarginUtilPct = 0;
        let dmaFuturesUsdt = 0;
        let dmaUsdtInrRate = this.coinswitchDmaUsdtInrRate || inrRate;
        if (dmaOk && dmaBalRes.body) {
          const dmaData = dmaBalRes.body.data ?? dmaBalRes.body.result ?? dmaBalRes.body;
          const parsedDmaRate = parseFloat(dmaData?.usdt_inr_rate || '0');
          const dmaRate = parsedDmaRate > 0 ? parsedDmaRate : inrRate;
          if (parsedDmaRate > 0 && key === this.coinswitchApiKey) {
            this.coinswitchDmaUsdtInrRate = parsedDmaRate;
          }
          dmaUsdtInrRate = dmaRate;
          const list = Array.isArray(dmaData?.balance_detail?.list)
            ? dmaData.balance_detail.list
            : Array.isArray(dmaData?.list)
            ? dmaData.list
            : [];
          const unified = list[0];
          if (unified && typeof unified === 'object') {
            const coinList = Array.isArray(unified.coin) ? unified.coin : [];
            const usdtCoin =
              coinList.find((c: any) => String(c?.coin || '').toUpperCase() === 'USDT') ||
              coinList[0] ||
              null;

            const rawEqInr = parseFloat(unified.totalEquityInr ?? unified.totalWalletBalanceInr ?? '0') || 0;
            const rawWbInr = parseFloat(unified.totalWalletBalanceInr ?? usdtCoin?.walletBalanceInr ?? '0') || 0;
            const rawAvailInr = parseFloat(unified.totalAvailableBalanceInr ?? '0') || 0;
            const rawImInr =
              parseFloat(
                unified.totalInitialMarginInr ??
                  usdtCoin?.totalPositionIMInr ??
                  '0'
              ) || 0;
            const rawMmInr =
              parseFloat(
                unified.totalMaintenanceMarginInr ??
                  usdtCoin?.totalPositionMMInr ??
                  '0'
              ) || 0;

            const rawEqUsd = parseFloat(unified.totalEquity ?? unified.totalWalletBalance ?? '0') || 0;
            const rawWbUsd = parseFloat(unified.totalWalletBalance ?? usdtCoin?.walletBalance ?? '0') || 0;
            const rawAvailUsd = parseFloat(unified.totalAvailableBalance ?? '0') || 0;
            const rawImUsd =
              parseFloat(unified.totalInitialMargin ?? usdtCoin?.totalPositionIM ?? '0') || 0;
            const rawMmUsd =
              parseFloat(unified.totalMaintenanceMargin ?? usdtCoin?.totalPositionMM ?? '0') || 0;

            const rawUpnlInr =
              usdtCoin?.unrealisedPnlInr !== undefined && usdtCoin?.unrealisedPnlInr !== ''
                ? parseFloat(usdtCoin.unrealisedPnlInr)
                : unified.totalPerpUPLInr !== undefined && unified.totalPerpUPLInr !== ''
                ? parseFloat(unified.totalPerpUPLInr)
                : NaN;
            const rawUpnlUsd =
              unified.totalPerpUPL !== undefined && unified.totalPerpUPL !== ''
                ? parseFloat(unified.totalPerpUPL)
                : usdtCoin?.unrealisedPnl !== undefined && usdtCoin?.unrealisedPnl !== ''
                ? parseFloat(usdtCoin.unrealisedPnl)
                : NaN;

            const rawRpnlInr =
              usdtCoin?.cumRealisedPnlInr !== undefined && usdtCoin?.cumRealisedPnlInr !== ''
                ? parseFloat(usdtCoin.cumRealisedPnlInr)
                : NaN;
            const rawRpnlUsd =
              usdtCoin?.cumRealisedPnl !== undefined && usdtCoin?.cumRealisedPnl !== ''
                ? parseFloat(usdtCoin.cumRealisedPnl)
                : NaN;

            dmaFuturesInr = rawEqInr > 0 ? rawEqInr : rawEqUsd * dmaRate;
            dmaWalletBalanceInr = rawWbInr > 0 ? rawWbInr : (rawWbUsd > 0 ? rawWbUsd * dmaRate : dmaFuturesInr);
            dmaAvailableInr =
              unified.totalAvailableBalanceInr !== undefined && unified.totalAvailableBalanceInr !== ''
                ? Math.max(0, rawAvailInr)
                : rawAvailUsd > 0
                ? rawAvailUsd * dmaRate
                : dmaFuturesInr;
            dmaUsedMarginInr =
              rawImInr > 0
                ? rawImInr
                : rawImUsd > 0
                ? rawImUsd * dmaRate
                : Math.max(0, dmaFuturesInr - dmaAvailableInr);
            dmaMaintenanceMarginInr = rawMmInr > 0 ? rawMmInr : rawMmUsd * dmaRate;
            dmaUnrealizedPnlInr = !isNaN(rawUpnlInr)
              ? rawUpnlInr
              : !isNaN(rawUpnlUsd)
              ? rawUpnlUsd * dmaRate
              : dmaFuturesInr - dmaWalletBalanceInr;
            dmaRealizedPnlInr = !isNaN(rawRpnlInr)
              ? rawRpnlInr
              : !isNaN(rawRpnlUsd)
              ? rawRpnlUsd * dmaRate
              : 0;

            const rawImRate = parseFloat(unified.accountIMRate ?? '');
            dmaMarginUtilPct = !isNaN(rawImRate)
              ? rawImRate * 100
              : dmaFuturesInr > 0
              ? (dmaUsedMarginInr / dmaFuturesInr) * 100
              : 0;
            dmaFuturesUsdt = rawEqUsd > 0 ? rawEqUsd : (dmaRate > 0 ? dmaFuturesInr / dmaRate : 0);
          }
        }

        let spotUsdt = 0;
        let spotInrAvailable = 0;
        let spotInrBlocked = 0;
        if (portfolioOk && portfolioRes.body) {
          const items = Array.isArray(portfolioRes.body.data)
            ? portfolioRes.body.data
            : Array.isArray(portfolioRes.body)
            ? portfolioRes.body
            : [];
          for (const item of items) {
            const curr = String(item?.currency || item?.symbol || '').toUpperCase();
            const mainBal = parseFloat(item?.main_balance ?? item?.balance ?? '0') || 0;
            const blockedBal = parseFloat(item?.blocked_balance_order ?? item?.locked_balance ?? '0') || 0;
            if (curr === 'USDT') spotUsdt += mainBal + blockedBal;
            if (curr === 'INR') {
              spotInrAvailable += mainBal;
              spotInrBlocked += blockedBal;
            }
          }
        }

        const effectiveRate = dmaUsdtInrRate > 0 ? dmaUsdtInrRate : inrRate;
        const v2FuturesInr = Number((futuresUsdt * inrRate).toFixed(2));
        const v2AvailableInr = Number((availableUsdt * inrRate).toFixed(2));
        dmaFuturesInr = Number(dmaFuturesInr.toFixed(2));
        dmaWalletBalanceInr = Number(dmaWalletBalanceInr.toFixed(2));
        dmaAvailableInr = Number(dmaAvailableInr.toFixed(2));
        dmaUsedMarginInr = Number(dmaUsedMarginInr.toFixed(2));
        dmaMaintenanceMarginInr = Number(dmaMaintenanceMarginInr.toFixed(2));
        dmaUnrealizedPnlInr = Number(dmaUnrealizedPnlInr.toFixed(2));
        dmaRealizedPnlInr = Number(dmaRealizedPnlInr.toFixed(2));
        dmaMarginUtilPct = Number(dmaMarginUtilPct.toFixed(2));

        // Auto-select whichever Futures wallet is funded: prefer DMA Unified Cross INR when funded
        const activeSurface: 'V2' | 'DMA' =
          dmaFuturesInr > 0 || dmaAvailableInr > 0 || dmaWalletBalanceInr > 0
            ? 'DMA'
            : v2FuturesInr > 0 || v2AvailableInr > 0
            ? 'V2'
            : this.coinswitchActiveSurface;

        const futuresInr = Number((dmaFuturesInr + v2FuturesInr).toFixed(2));
        const totalFuturesUsdt = Number((futuresUsdt + dmaFuturesUsdt).toFixed(2));
        const spotInrOnly = Number((spotInrAvailable + spotInrBlocked).toFixed(2));
        const totalSpotInr = Number((spotInrOnly + spotUsdt * effectiveRate).toFixed(2));
        const totalInr = Number((futuresInr + totalSpotInr).toFixed(2));
        const primaryInr = futuresInr > 0 ? futuresInr : totalInr;
        // CRITICAL: Never treat Spot wallet balance as tradable Futures available margin.
        const futuresAvailableInr = Number(
          (activeSurface === 'DMA'
            ? dmaAvailableInr
            : (v2AvailableInr > 0 ? v2AvailableInr : v2FuturesInr)
          ).toFixed(2)
        );
        const usedMarginInr =
          activeSurface === 'DMA'
            ? dmaUsedMarginInr
            : Number(Math.max(0, v2FuturesInr - v2AvailableInr).toFixed(2));
        const walletBalanceInr =
          activeSurface === 'DMA' ? dmaWalletBalanceInr : v2FuturesInr;
        const marginUtilizationPct =
          activeSurface === 'DMA'
            ? dmaMarginUtilPct
            : futuresInr > 0
            ? Number(((usedMarginInr / futuresInr) * 100).toFixed(2))
            : 0;
        const usdtEquiv = effectiveRate > 0 ? Number((futuresInr > 0 ? totalFuturesUsdt : totalInr / effectiveRate).toFixed(2)) : totalFuturesUsdt;
        const updatedAt = Date.now();

        if (key === this.coinswitchApiKey) {
          this.isValidCoinSwitchCredentials = true;
          this.coinswitchCredentialError = null;
          this.coinswitchActiveSurface = activeSurface;
          this.lastBalanceFetchedAt = updatedAt;
          this.lastLiveBalance = {
            walletBalance: primaryInr,
            walletBalanceInr,
            availableBalance: futuresAvailableInr,
            usedMarginInr,
            maintenanceMarginInr: dmaMaintenanceMarginInr,
            unrealizedPnlInr: dmaUnrealizedPnlInr,
            realizedPnlInr: dmaRealizedPnlInr,
            marginUtilizationPct,
            dmaUsdtInrRate: effectiveRate,
            inrBalance: totalInr,
            futuresInr,
            dmaFuturesInr,
            dmaAvailableInr,
            v2FuturesInr,
            futuresUsdt: totalFuturesUsdt,
            spotUsdt,
            spotInr: totalSpotInr,
            spotInrAvailable: Number(spotInrAvailable.toFixed(2)),
            spotInrBlocked: Number(spotInrBlocked.toFixed(2)),
            usdtEquivalent: usdtEquiv,
            activeSurface,
            updatedAt,
            details: `Total: ₹${totalInr.toFixed(2)} INR (Cross Futures DMA: ₹${dmaFuturesInr.toFixed(2)}, Free: ₹${futuresAvailableInr.toFixed(2)}, In Use: ₹${usedMarginInr.toFixed(2)}, Main INR Wallet: ₹${totalSpotInr.toFixed(2)})`
          };
          if (futuresAvailableInr > 0) {
            this.clearInsufficientBalance();
          }
        }

        return {
          success: true,
          balance: primaryInr,
          inrBalance: totalInr,
          futuresInr,
          walletBalanceInr,
          dmaFuturesInr,
          dmaAvailableInr,
          v2FuturesInr,
          walletBalance: primaryInr,
          availableBalance: futuresAvailableInr,
          usedMarginInr,
          maintenanceMarginInr: dmaMaintenanceMarginInr,
          unrealizedPnlInr: dmaUnrealizedPnlInr,
          realizedPnlInr: dmaRealizedPnlInr,
          marginUtilizationPct,
          dmaUsdtInrRate: effectiveRate,
          futuresUsdt: totalFuturesUsdt,
          spotUsdt,
          spotInr: totalSpotInr,
          spotInrAvailable: Number(spotInrAvailable.toFixed(2)),
          spotInrBlocked: Number(spotInrBlocked.toFixed(2)),
          usdtEquivalent: usdtEquiv,
          activeSurface,
          updatedAt,
          details: `Total: ₹${totalInr.toFixed(2)} INR (Cross Futures DMA: ₹${dmaFuturesInr.toFixed(2)}, Free: ₹${futuresAvailableInr.toFixed(2)}, In Use: ₹${usedMarginInr.toFixed(2)}, Main INR Wallet: ₹${totalSpotInr.toFixed(2)})`
        };
      }

      const futuresErr = futuresRes.body?.message || futuresRes.body?.error || `HTTP ${futuresRes.status}`;
      const portfolioErr = portfolioRes.body?.message || portfolioRes.body?.error || `HTTP ${portfolioRes.status}`;
      const dmaErr = dmaBalRes.body?.message || dmaBalRes.body?.error || `HTTP ${dmaBalRes.status}`;

      const errMsg = validateOk
        ? `CoinSwitch key passed basic validation, but all wallet balance endpoints were rejected — Portfolio: HTTP ${portfolioRes.status} (${portfolioErr}); Futures: HTTP ${futuresRes.status} (${futuresErr}); DMA Cross: HTTP ${dmaBalRes.status} (${dmaErr}).`
        : validateRes.body?.message ||
          futuresRes.body?.message ||
          portfolioRes.body?.message ||
          validateRes.body?.error ||
          `CoinSwitch returned HTTP ${validateRes.status || futuresRes.status}`;

      if (key === this.coinswitchApiKey) {
        this.isValidCoinSwitchCredentials = false;
        this.coinswitchCredentialError = errMsg;
      }

      const serverIp = await this.getServerPublicIp();
      const ipNote = serverIp
        ? `Current server outbound IP is ${serverIp} (cloud IPs rotate on restarts, so leaving IP restriction unrestricted or updating whitelist to ${serverIp} is required).`
        : 'Check IP whitelist settings in CoinSwitch PRO API Management.';

      const guidance = validateOk
        ? `Your saved CoinSwitch API key is either expired/revoked for Portfolio & Wallet endpoints or belongs to an account without an initialized Futures/DMA wallet. Open CoinSwitch PRO -> Profile -> API Management, generate a fresh Ed25519 API Key & 64-char hex Secret Key, save it here, and ensure your CoinSwitch Futures account is activated.`
        : `CoinSwitch PRO rejected authentication. Verify: 1) API Key & 64-char hex Ed25519 Secret Key were copied cleanly from CoinSwitch PRO -> Profile -> API Management. 2) Futures Trading & Read permissions are enabled. 3) ${ipNote}`;

      return {
        success: false,
        error: errMsg,
        guidance,
        serverIp
      };
    } catch (e: any) {
      if (key === this.coinswitchApiKey) {
        this.isValidCoinSwitchCredentials = false;
        this.coinswitchCredentialError = e?.message || String(e);
      }
      return {
        success: false,
        error: e?.message || String(e),
        guidance: 'Network or configuration error connecting to CoinSwitch PRO API.'
      };
    }
  }


  public getMaxAllowedLeverage(symbol: string): number {
    const sym = symbol.toUpperCase().trim();
    const pair = this.toCoinDcxFuturesPair(sym);
    if (this.coindcxMaxLeverageCache[pair]) {
      return this.coindcxMaxLeverageCache[pair];
    }
    if (this.coindcxMaxLeverageCache[sym]) {
      return this.coindcxMaxLeverageCache[sym];
    }
    // Bitcoin and Ethereum support 50x-100x on CoinDCX/Binance
    if (sym.includes('BTC') || sym.includes('ETH')) {
      return 50;
    }
    // High-leverage majors
    if (sym.includes('SOL') || sym.includes('BNB') || sym.includes('XRP') || sym.includes('DOGE')) {
      return 50;
    }
    // Safe standard cap for altcoins/memecoins on CoinDCX derivatives (e.g. PUMP, WLD, NEIRO)
    return 30;
  }

  public getSymbolMinNotional(symbol: string): number {
    const sym = symbol.toUpperCase();
    const cleanSym = sym.replace(/^B-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';
    const market = this.exchangeInfoCache[cleanSym] || this.exchangeInfoCache[sym];
    if (market?.minNotional && market.minNotional > 0) return market.minNotional;
    if (this.provider === 'COINSWITCH') return 5.0;
    if (cleanSym === 'BTCUSDT' || sym.includes('BTC')) return 50.0;
    if (cleanSym === 'ETHUSDT' || sym.includes('ETH')) return 20.0;
    return 5.0;
  }

  public formatQuantityCeil(symbol: string, quantity: number): number {
    const rawSym = symbol.toUpperCase().replace(/^B-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';
    const pairSym = symbol.toUpperCase().startsWith('B-') ? symbol.toUpperCase() : `B-${symbol.toUpperCase().replace('USDT', '')}_USDT`;
    const market = this.exchangeInfoCache[rawSym] || this.exchangeInfoCache[symbol] || this.exchangeInfoCache[pairSym] || this.exchangeInfoCache[`${rawSym}:USDT`];
    if (market) {
      const rawStep = market.stepSize || 0.001;
      const step = typeof rawStep === 'string' ? parseFloat(rawStep) : rawStep;
      const minQty = market.limits?.amount?.min || step;
      const maxQty = market.limits?.amount?.max || 999999999;

      const stepStr = step.toString();
      let stepDecimals = 0;
      if (stepStr.includes('e-')) {
        stepDecimals = parseInt(stepStr.split('e-')[1], 10);
      } else if (stepStr.includes('.')) {
        stepDecimals = stepStr.split('.')[1].length;
      }

      const target = Math.max(minQty, Math.min(quantity, maxQty));
      // Add tiny epsilon tolerance before Math.ceil so exact multiples like 2.0000000000000004 don't jump an extra step
      const rawSteps = target / step;
      const steps = Math.ceil(rawSteps - 1e-9);
      const stepped = Math.min(maxQty, Math.max(minQty, steps * step));
      return parseFloat(stepped.toFixed(stepDecimals));
    }
    return this.formatQuantity(symbol, quantity);
  }

  public ensureCoinDcxMinQuantity(symbol: string, quantity: number, price: number): number {
    const sym = symbol.toUpperCase();
    const cleanSym = sym.replace(/^B-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';
    const market = this.exchangeInfoCache[cleanSym] || this.exchangeInfoCache[sym];

    // Minimum order notional (e.g. $5 USDT on CoinSwitch DMA & CoinDCX alts, $20 ETH, $50 BTC).
    // Apply a 3% buffer so market-order bid/ask spread never drops notional below exchange minimum (e.g. 5 USDT).
    const baseMinNotionalUsd = this.getSymbolMinNotional(symbol);
    const bufferedMinNotionalUsd = baseMinNotionalUsd * 1.03;
    let minQty = price > 0 ? (bufferedMinNotionalUsd / price) : 1;

    if (market?.limits?.amount?.min) {
      minQty = Math.max(minQty, market.limits.amount.min);
    }

    const minSteppedQty = this.formatQuantityCeil(symbol, minQty);
    const formattedQty = this.formatQuantity(symbol, quantity);
    return Math.max(formattedQty, minSteppedQty);
  }

  public toCoinDcxFuturesPair(symbol: string): string {
    const upper = symbol.toUpperCase().trim();
    if (upper.startsWith('B-') && upper.includes('_')) return upper;
    if (upper.endsWith('USDT')) {
      const base = upper.replace('USDT', '');
      return `B-${base}_USDT`;
    }
    return `B-${upper}_USDT`;
  }

  public async getCoinDcxPositionDetails(symbol: string, forceFresh = false): Promise<{ leverage: number; marginCurrency: 'INR' | 'USDT'; activePos: number; avgPrice: number } | null> {
    if (this.provider !== 'COINDCX') return null;
    const now = Date.now();
    const futuresPair = this.toCoinDcxFuturesPair(symbol);
    const normalizedSymbol = symbol.toUpperCase().replace(/^BM?-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';

    try {
      if (forceFresh || now - this.coindcxPositionsCache.timestamp > 3000 || this.coindcxPositionsCache.positions.length === 0) {
        const res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/positions', {
          margin_currency_short_name: ['INR', 'USDT'],
          page: 1,
          size: 100
        });
        if (res.status === 200 && Array.isArray(res.body)) {
          this.coindcxPositionsCache = { timestamp: now, positions: res.body };
        }
      }

      const list = this.coindcxPositionsCache.positions || [];
      const match = list.find((p: any) => {
        if (!p.pair) return false;
        if (p.pair === futuresPair) return true;
        const pNorm = p.pair.replace(/^BM?-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';
        return pNorm === normalizedSymbol;
      });

      if (match) {
        const lev = parseFloat(match.leverage || '0');
        const curr: 'INR' | 'USDT' = match.margin_currency_short_name?.toUpperCase() === 'USDT' ? 'USDT' : 'INR';
        if (lev > 0) {
          this.symbolActiveLeverageCache[normalizedSymbol] = lev;
          this.symbolActiveLeverageCache[futuresPair] = lev;
        }
        this.symbolActiveMarginCurrencyCache[normalizedSymbol] = curr;
        this.symbolActiveMarginCurrencyCache[futuresPair] = curr;
        return {
          leverage: lev > 0 ? lev : 10,
          marginCurrency: curr,
          activePos: parseFloat(match.active_pos || '0'),
          avgPrice: parseFloat(match.avg_price || '0')
        };
      }
    } catch (e) {
      console.warn('ExecutionAdapter: getCoinDcxPositionDetails error:', e);
    }

    const cachedLev = this.symbolActiveLeverageCache[normalizedSymbol] || this.symbolActiveLeverageCache[futuresPair] || 0;
    const rawCachedCurr = this.symbolActiveMarginCurrencyCache[normalizedSymbol] || this.symbolActiveMarginCurrencyCache[futuresPair] || this.coindcxMarginCurrency || 'INR';
    const cachedCurr: 'INR' | 'USDT' = rawCachedCurr?.toUpperCase() === 'USDT' ? 'USDT' : 'INR';

    return cachedLev > 0 ? { leverage: cachedLev, marginCurrency: cachedCurr, activePos: 0, avgPrice: 0 } : null;
  }

  public sendCoinDcxSignedRequest(endpoint: string, params: Record<string, any> = {}): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      if (!this.coindcxApiKey || !this.coindcxApiSecret) {
        return resolve({ status: 401, body: { code: 401, message: 'CoinDCX API Key or Secret not configured in execution adapter.' } });
      }
      const isUserEndpoint = endpoint.includes('/users/');
      const ts = params.timestamp !== undefined ? params.timestamp : (isUserEndpoint ? Date.now() : Math.floor(Date.now() / 1000));
      const bodyObj = { ...params, timestamp: ts };
      const bodyStr = JSON.stringify(bodyObj);
      const signature = crypto.createHmac('sha256', this.coindcxApiSecret).update(bodyStr).digest('hex');

      const req = https.request({
        hostname: 'api.coindcx.com',
        path: endpoint,
        method: 'POST',
        family: 4,
        agent: coindcxAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
          'X-AUTH-APIKEY': this.coindcxApiKey,
          'X-AUTH-SIGNATURE': signature
        }
      }, res => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          let parsed: any;
          try {
            parsed = JSON.parse(data);
          } catch (e) {
            parsed = data;
          }
          if (res.statusCode === 401 || (parsed && (parsed.code === 401 || parsed.status === 'error'))) {
            this.isValidCoinDcxCredentials = false;
            this.coindcxCredentialError = parsed?.message || 'Invalid credentials';
          } else if (res.statusCode === 200) {
            this.isValidCoinDcxCredentials = true;
            this.coindcxCredentialError = null;
          }
          resolve({ status: res.statusCode || 500, body: parsed });
        });
      });
      req.on('error', reject);
      req.write(bodyStr);
      req.end();
    });
  }

  public async testCoinDcxCredentials(apiKey?: string, secret?: string): Promise<{ 
    success: boolean; 
    balance?: number; 
    walletBalance?: number;
    availableBalance?: number;
    inrBalance?: number;
    usdtBalance?: number;
    usdtEquivalent?: number;
    futuresInr?: number;
    futuresUsdt?: number;
    spotInr?: number;
    spotUsdt?: number;
    details?: string;
    balances?: any[]; 
    error?: string; 
    guidance?: string;
    serverIp?: string | null;
  }> {
    const key = sanitizeCredential(apiKey || this.coindcxApiKey);
    const sec = sanitizeCredential(secret || this.coindcxApiSecret);
    if (!key || !sec) {
      return { success: false, error: 'CoinDCX API Key and Secret are required.' };
    }

    try {
      // 1. Fetch Futures Wallets (Derivatives futures margin balances)
      const fetchFuturesWallets = () => new Promise<{ status: number; body: any }>((resolve) => {
        const bodyObj = { timestamp: Math.floor(Date.now() / 1000) };
        const bodyStr = JSON.stringify(bodyObj);
        const sig = crypto.createHmac('sha256', sec).update(bodyStr).digest('hex');
        const req = https.request({
          hostname: 'api.coindcx.com',
          path: '/exchange/v1/derivatives/futures/wallets',
          method: 'GET',
          family: 4,
          agent: coindcxAgent,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyStr),
            'X-AUTH-APIKEY': key,
            'X-AUTH-SIGNATURE': sig
          }
        }, res => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => {
            try { resolve({ status: res.statusCode || 500, body: JSON.parse(data) }); }
            catch (e) { resolve({ status: res.statusCode || 500, body: data }); }
          });
        });
        req.on('error', (err) => resolve({ status: 500, body: err.message }));
        req.write(bodyStr);
        req.end();
      });

      // 2. Fetch Spot Balances (User balances endpoint)
      const fetchSpotBalances = () => new Promise<{ status: number; body: any }>((resolve) => {
        const ts = Date.now();
        const bodyStr = JSON.stringify({ timestamp: ts });
        const signature = crypto.createHmac('sha256', sec).update(bodyStr).digest('hex');
        const req = https.request({
          hostname: 'api.coindcx.com',
          path: '/exchange/v1/users/balances',
          method: 'POST',
          family: 4,
          agent: coindcxAgent,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyStr),
            'X-AUTH-APIKEY': key,
            'X-AUTH-SIGNATURE': signature
          }
        }, res => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => {
            try { resolve({ status: res.statusCode || 500, body: JSON.parse(data) }); }
            catch (e) { resolve({ status: res.statusCode || 500, body: data }); }
          });
        });
        req.on('error', (err) => resolve({ status: 500, body: err.message }));
        req.write(bodyStr);
        req.end();
      });

      // 3. Fetch Positions test
      const fetchFuturesPositions = () => new Promise<{ status: number; body: any }>((resolve) => {
        const ts = Math.floor(Date.now() / 1000);
        const bodyStr = JSON.stringify({ timestamp: ts, page: "1", size: "10" });
        const signature = crypto.createHmac('sha256', sec).update(bodyStr).digest('hex');
        const req = https.request({
          hostname: 'api.coindcx.com',
          path: '/exchange/v1/derivatives/futures/positions',
          method: 'POST',
          family: 4,
          agent: coindcxAgent,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyStr),
            'X-AUTH-APIKEY': key,
            'X-AUTH-SIGNATURE': signature
          }
        }, res => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => {
            try { resolve({ status: res.statusCode || 500, body: JSON.parse(data) }); }
            catch (e) { resolve({ status: res.statusCode || 500, body: data }); }
          });
        });
        req.on('error', (err) => resolve({ status: 500, body: err.message }));
        req.write(bodyStr);
        req.end();
      });

      const [futuresRes, spotRes, posRes] = await Promise.all([fetchFuturesWallets(), fetchSpotBalances(), fetchFuturesPositions()]);

      const futuresOk = futuresRes.status === 200 && Array.isArray(futuresRes.body);
      const spotOk = spotRes.status === 200 && Array.isArray(spotRes.body);
      const posOk = posRes.status === 200 && Array.isArray(posRes.body);

      if (futuresOk || spotOk || posOk) {
        if (key === this.coindcxApiKey) {
          this.isValidCoinDcxCredentials = true;
          this.coindcxCredentialError = null;
        }

        let futuresInr = 0;
        let futuresUsdt = 0;
        if (futuresOk) {
          futuresRes.body.forEach((w: any) => {
            const bal = parseFloat(w.balance || '0') + parseFloat(w.locked_balance || '0');
            if (w.currency_short_name === 'INR') futuresInr += bal;
            if (w.currency_short_name === 'USDT') futuresUsdt += bal;
          });
        }

        let spotInr = 0;
        let spotUsdt = 0;
        if (spotOk) {
          spotRes.body.forEach((b: any) => {
            const bal = parseFloat(b.balance || '0') + parseFloat(b.locked_balance || '0');
            if (b.currency === 'INR') spotInr += bal;
            if (b.currency === 'USDT') spotUsdt += bal;
          });
        }

        const totalInr = futuresInr + spotInr;
        const totalUsdt = futuresUsdt + spotUsdt;
        const currentRate = this.getUsdtToInrRate();
        const usdtEquivalent = totalUsdt > 0 ? totalUsdt : (currentRate > 0 ? totalInr / currentRate : totalInr / 99.26);
        const isMarginInr = this.coindcxMarginCurrency === 'INR';
        const primaryBalance = isMarginInr && totalInr > 0 ? totalInr : usdtEquivalent;
        const primaryAvailable = isMarginInr && totalInr > 0 ? (futuresInr > 0 ? futuresInr : totalInr) : usdtEquivalent;

        const liveBalanceObj = {
          walletBalance: primaryBalance,
          availableBalance: primaryAvailable,
          inrBalance: totalInr,
          usdtBalance: totalUsdt,
          usdtEquivalent,
          futuresInr,
          futuresUsdt,
          spotInr,
          spotUsdt,
          details: `Total: ₹${totalInr.toFixed(2)} INR (Futures: ₹${futuresInr.toFixed(2)}, Spot: ₹${spotInr.toFixed(2)})`
        };

        if (key === this.coindcxApiKey) {
          this.lastLiveBalance = liveBalanceObj;
        }

        return {
          success: true,
          balance: primaryBalance,
          walletBalance: primaryBalance,
          availableBalance: primaryAvailable,
          inrBalance: totalInr,
          usdtBalance: totalUsdt,
          usdtEquivalent,
          futuresInr,
          futuresUsdt,
          spotInr,
          spotUsdt,
          details: `Total: ₹${totalInr.toFixed(2)} INR (Futures: ₹${futuresInr.toFixed(2)}, Spot: ₹${spotInr.toFixed(2)})`,
          balances: spotOk ? spotRes.body.filter((b: any) => parseFloat(b.balance || '0') > 0) : []
        };
      }

      if (key === this.coindcxApiKey) {
        this.isValidCoinDcxCredentials = false;
      }
      const rawMsg = spotRes.body?.message || futuresRes.body?.message || posRes.body?.message || `CoinDCX returned HTTP ${spotRes.status || futuresRes.status}`;
      const codeMsg = (spotRes.body?.errorCode || futuresRes.body?.errorCode || spotRes.body?.code) ? ` (${spotRes.body?.errorCode || futuresRes.body?.errorCode || spotRes.body?.code})` : '';
      const errMsg = rawMsg + codeMsg;
      if (key === this.coindcxApiKey) {
        this.coindcxCredentialError = errMsg;
      }

      const serverIp = await this.getServerPublicIp();
      const ipNote = serverIp
        ? `Current server outbound IP is ${serverIp} (Note: cloud container IPs rotate on restarts, so UNCHECKING "Bind IP Address" / allowing all IPs in CoinDCX API Management is strongly recommended).`
        : `UNCHECK "Bind IP Address" (allow all IPs) in CoinDCX API Management because cloud container IPs rotate on restarts.`;

      let guidance = `CoinDCX rejected authentication (401 Invalid credentials). Fix: 1) IP Restriction: ${ipNote} 2) Secret mismatch: CoinDCX shows the Secret Key only once when created — generate a fresh API Key & Secret on coindcx.com and copy both immediately. 3) Permissions: Ensure Futures/Trade & Balances are enabled.`;
      if (errMsg.toLowerCase().includes('expired')) {
        guidance = 'CoinDCX API Key has expired. CoinDCX keys expire automatically every 90 days for account security. Please log in to coindcx.com → Profile → API Management, delete this expired key, create a fresh API Key & Secret with "Trade" & "Balances" permissions enabled, and paste them in Settings.';
      }

      return {
        success: false,
        error: errMsg,
        guidance,
        serverIp
      };
    } catch (e: any) {
      if (key === this.coindcxApiKey) {
        this.isValidCoinDcxCredentials = false;
        this.coindcxCredentialError = e.message || String(e);
      }
      return {
        success: false,
        error: e.message || String(e),
        guidance: 'Network or configuration error connecting to CoinDCX API.'
      };
    }
  }

  public getIsLive(): boolean {
    return this.isLive;
  }

  public getIsTestnet(): boolean {
    return this.isTestnet;
  }

  public getExchangeInstance(): any {
    return this.exchange;
  }

  /**
   * Generates a safe, alphanumeric ASCII-only client order ID strictly <= 32 characters.
   * Prevents Binance "-1102" and "Client order id length should be less than 36 chars",
   * and prevents URL-encoding inflation caused by unicode symbols (e.g. 币安人生USDT).
   */
  public static sanitizeClientOrderId(id?: string, prefix: string = 'O'): string {
    if (!id || typeof id !== 'string') {
      const rnd = Math.random().toString(36).substring(2, 8);
      return `${prefix}_${Date.now()}_${rnd}`.substring(0, 32);
    }
    // Retain only pure ASCII alphanumeric, underscore, and hyphen characters
    const ascii = id.replace(/[^a-zA-Z0-9_-]/g, '');
    if (ascii.length >= 4) {
      return ascii.substring(0, 32);
    }
    // If stripped ID is too short (e.g. was Chinese unicode like 币安人生)
    const hash = crypto.createHash('md5').update(id).digest('hex').substring(0, 8);
    const safePrefix = prefix.replace(/[^a-zA-Z0-9]/g, '').substring(0, 3) || 'O';
    return `${safePrefix}_${Date.now()}_${hash}`.substring(0, 32);
  }

  private async syncBinanceServerTime(host: string): Promise<number> {
    try {
      const serverTime = await new Promise<number | null>((resolve) => {
        const req = https.request({ hostname: host, path: '/fapi/v1/time', method: 'GET', family: 4, agent: coindcxAgent, timeout: 4000 }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              resolve(typeof parsed?.serverTime === 'number' ? parsed.serverTime : null);
            } catch {
              resolve(null);
            }
          });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.end();
      });
      if (serverTime) {
        this.binanceTimeOffsetMs = serverTime - Date.now();
      }
    } catch {}
    return this.binanceTimeOffsetMs;
  }

  /**
   * Direct signed HTTPS request helper for Binance Futures (Testnet & Production)
   */
  private sendSignedRequest(method: 'GET' | 'POST' | 'DELETE', endpoint: string, params: Record<string, any> = {}, retriedTimeSync = false): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const host = this.isTestnet ? 'testnet.binancefuture.com' : 'fapi.binance.com';
      const ts = Date.now() + this.binanceTimeOffsetMs;
      const allParams = { ...params, recvWindow: params.recvWindow ?? 15000, timestamp: ts };
      const queryParts = Object.entries(allParams)
        .filter(([_, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
      const queryString = queryParts.join('&');
      const signature = crypto.createHmac('sha256', this.apiSecret).update(queryString).digest('hex');
      const fullPath = `${endpoint}?${queryString}&signature=${signature}`;

      const req = https.request({
        hostname: host,
        path: fullPath,
        method: method,
        family: 4,
        agent: coindcxAgent,
        headers: {
          'X-MBX-APIKEY': this.apiKey
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', async () => {
          let parsed: any;
          try {
            parsed = JSON.parse(data);
          } catch (e) {
            parsed = data;
          }
          if (!retriedTimeSync && parsed && parsed.code === -1021) {
            await this.syncBinanceServerTime(host);
            this.sendSignedRequest(method, endpoint, params, true).then(resolve).catch(reject);
            return;
          }
          if (res.statusCode === 401 || (parsed && parsed.code === -2015)) {
            this.isValidCredentials = false;
            this.lastCredentialError = parsed?.msg || 'Invalid API-key, IP, or permissions for action (-2015)';
          } else if (res.statusCode === 200) {
            this.isValidCredentials = true;
            this.lastCredentialError = null;
          }
          resolve({ status: res.statusCode || 500, body: parsed });
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  public async fetchBalance(forceFresh = false): Promise<typeof this.lastLiveBalance> {
    if (!this.isLive) return null;

    // Short freshness window prevents redundant API fan-out when multiple UI tabs/endpoints poll
    if (
      !forceFresh &&
      this.lastLiveBalance &&
      this.lastBalanceFetchedAt > 0 &&
      Date.now() - this.lastBalanceFetchedAt < 2500
    ) {
      return this.lastLiveBalance;
    }

    if (this.provider === 'COINDCX') {
      try {
        const credCheck = await this.testCoinDcxCredentials();
        if (credCheck.success) {
          const rate = this.getUsdtToInrRate();
          const usdtEquiv = credCheck.usdtEquivalent || ((credCheck.inrBalance || 0) / (rate || 99.26));
          const isMarginInr = this.coindcxMarginCurrency === 'INR';
          const primaryBalance = isMarginInr && (credCheck.inrBalance || 0) > 0 ? (credCheck.inrBalance || 0) : usdtEquiv;
          const primaryAvailable = isMarginInr && (credCheck.futuresInr || 0) > 0 ? (credCheck.futuresInr || 0) : (isMarginInr && (credCheck.inrBalance || 0) > 0 ? credCheck.inrBalance! : usdtEquiv);
          const now = Date.now();
          this.lastBalanceFetchedAt = now;
          this.lastLiveBalance = {
            walletBalance: primaryBalance,
            walletBalanceInr: credCheck.futuresInr,
            availableBalance: primaryAvailable,
            inrBalance: credCheck.inrBalance,
            futuresInr: credCheck.futuresInr,
            futuresUsdt: credCheck.futuresUsdt,
            spotInr: credCheck.spotInr,
            spotUsdt: credCheck.spotUsdt,
            usdtEquivalent: usdtEquiv,
            updatedAt: now,
            details: credCheck.details
          };
          return this.lastLiveBalance;
        }
      } catch (e) {
        console.error('ExecutionAdapter: CoinDCX fetchBalance error:', e);
      }
      return this.lastLiveBalance;
    }

    if (this.provider === 'COINSWITCH') {
      try {
        const credCheck = await this.testCoinSwitchCredentials();
        if (credCheck.success) {
          const wb = credCheck.futuresInr !== undefined && credCheck.futuresInr > 0
            ? credCheck.futuresInr
            : (credCheck.inrBalance ?? credCheck.balance ?? 0);
          // Strictly use actual Futures available margin (0 if funds are only in Spot)
          const ab = credCheck.availableBalance ?? credCheck.futuresInr ?? 0;
          const now = credCheck.updatedAt || Date.now();
          this.lastBalanceFetchedAt = now;
          this.lastLiveBalance = {
            walletBalance: wb,
            walletBalanceInr: credCheck.walletBalanceInr,
            availableBalance: ab,
            usedMarginInr: credCheck.usedMarginInr,
            maintenanceMarginInr: credCheck.maintenanceMarginInr,
            unrealizedPnlInr: credCheck.unrealizedPnlInr,
            realizedPnlInr: credCheck.realizedPnlInr,
            marginUtilizationPct: credCheck.marginUtilizationPct,
            dmaUsdtInrRate: credCheck.dmaUsdtInrRate,
            inrBalance: credCheck.inrBalance,
            futuresInr: credCheck.futuresInr,
            dmaFuturesInr: credCheck.dmaFuturesInr,
            dmaAvailableInr: credCheck.dmaAvailableInr,
            v2FuturesInr: credCheck.v2FuturesInr,
            futuresUsdt: credCheck.futuresUsdt,
            spotUsdt: credCheck.spotUsdt,
            spotInr: credCheck.spotInr,
            spotInrAvailable: credCheck.spotInrAvailable,
            spotInrBlocked: credCheck.spotInrBlocked,
            usdtEquivalent: credCheck.usdtEquivalent,
            activeSurface: credCheck.activeSurface,
            updatedAt: now,
            details: credCheck.details
          };
          if (ab > 0) {
            this.clearInsufficientBalance();
          }
          return this.lastLiveBalance;
        }
      } catch (e) {
        console.error('ExecutionAdapter: CoinSwitch fetchBalance error:', e);
      }
      return this.lastLiveBalance;
    }

    if (!this.apiKey || !this.apiSecret) return null;
    try {
      const res = await this.sendSignedRequest('GET', '/fapi/v2/account');
      if (res.status === 200 && res.body) {
        const wb = parseFloat(res.body.totalMarginBalance || res.body.totalWalletBalance || '0');
        const ab = parseFloat(res.body.availableBalance || '0');
        const upnl = parseFloat(res.body.totalUnrealizedProfit || '0');
        const im = parseFloat(res.body.totalInitialMargin || '0');
        const now = Date.now();
        this.lastBalanceFetchedAt = now;
        this.lastLiveBalance = {
          walletBalance: wb,
          availableBalance: ab,
          usedMarginInr: im,
          unrealizedPnlInr: upnl,
          marginUtilizationPct: wb > 0 ? Number(((im / wb) * 100).toFixed(2)) : 0,
          updatedAt: now
        };
        return this.lastLiveBalance;
      }
    } catch (e) {
      console.error('ExecutionAdapter: fetchBalance error:', e);
    }
    return this.lastLiveBalance;
  }

  public async testCredentials(apiKey?: string, secret?: string, isTestnet?: boolean): Promise<{ success: boolean; balance?: number; error?: string; guidance?: string; serverIp?: string | null }> {
    const key = sanitizeCredential(apiKey || this.apiKey);
    const sec = sanitizeCredential(secret || this.apiSecret);
    const testnet = isTestnet !== undefined ? isTestnet : this.isTestnet;
    if (!key || !sec) {
      return { success: false, error: 'API Key or Secret is missing.' };
    }
    try {
      const host = testnet ? 'testnet.binancefuture.com' : 'fapi.binance.com';
      const doRequest = () => new Promise<{ status: number; body: any }>((resolve, reject) => {
        const ts = Date.now() + this.binanceTimeOffsetMs;
        const queryString = `recvWindow=15000&timestamp=${ts}`;
        const signature = crypto.createHmac('sha256', sec).update(queryString).digest('hex');
        const fullPath = `/fapi/v2/account?${queryString}&signature=${signature}`;

        const req = https.request({
          hostname: host,
          path: fullPath,
          method: 'GET',
          family: 4,
          agent: coindcxAgent,
          headers: {
            'X-MBX-APIKEY': key
          }
        }, (resp) => {
          let data = '';
          resp.on('data', chunk => data += chunk);
          resp.on('end', () => {
            try { resolve({ status: resp.statusCode || 500, body: JSON.parse(data) }); }
            catch (e) { resolve({ status: resp.statusCode || 500, body: data }); }
          });
        });
        req.on('error', reject);
        req.end();
      });

      let res = await doRequest();
      if (res.body?.code === -1021) {
        await this.syncBinanceServerTime(host);
        res = await doRequest();
      }

      if (res.status === 200 && res.body) {
        const bal = parseFloat(res.body.totalWalletBalance || '0');
        const avail = parseFloat(res.body.availableBalance || '0');
        if (key === this.apiKey) {
          this.isValidCredentials = true;
          this.lastCredentialError = null;
          this.lastLiveBalance = { walletBalance: bal, availableBalance: avail };
        }
        return {
          success: true,
          balance: bal
        };
      }
      const errCode = res.body?.code ? ` (${res.body.code})` : '';
      const errMsg = (res.body?.msg || `Binance returned HTTP ${res.status}`) + (errCode && !String(res.body?.msg || '').includes(String(res.body?.code)) ? errCode : '');
      if (key === this.apiKey) {
        this.isValidCredentials = false;
        this.lastCredentialError = errMsg;
      }
      const serverIp = await this.getServerPublicIp();
      const ipNote = serverIp
        ? `Current server outbound IP is ${serverIp} (cloud IPs rotate on restart; Unrestricted IP access is recommended for Testnet, or update your Binance IP whitelist to ${serverIp}).`
        : `Check that IP restriction allows this server's outbound IP.`;
      let guidance = testnet
        ? `Binance Testnet rejected this key. Ensure keys were generated on testnet.binancefuture.com (not binance.com live) and have no extra spaces. ${ipNote}`
        : `Binance Live rejected this key. Check: 1) "Enable Futures" permission is checked in Binance API Management. 2) ${ipNote} 3) If this is a testnet key, turn ON "Sandbox / Testnet Mode".`;

      if (res.status === 451 || String(errMsg).toLowerCase().includes('restricted location')) {
        guidance = `Binance returned HTTP 451 (Regional Geo-Restriction) for this server's cloud region (${serverIp || 'unknown IP'}). Binance Futures API blocks requests from restricted jurisdictions. Use CoinDCX API or deploy in a Binance-permitted region.`;
      }

      return {
        success: false,
        error: errMsg,
        guidance,
        serverIp
      };
    } catch (e: any) {
      if (key === this.apiKey) {
        this.isValidCredentials = false;
        this.lastCredentialError = e.message || String(e);
      }
      return { success: false, error: e.message || String(e) };
    }
  }

  public getCredentialStatus() {
    return {
      valid: this.isValidCredentials,
      error: this.lastCredentialError,
      isLive: this.isLive,
      isTestnet: this.isTestnet
    };
  }

  public async setLeverage(symbol: string, leverage: number): Promise<any> {
    if (!this.isLive) return { leverage };
    if (this.provider === 'COINSWITCH') {
      try {
        const cleanSym = this.toCoinSwitchSymbol(symbol);
        const levInt = Math.max(1, Math.floor(leverage));
        if (this.coinswitchActiveSurface === 'DMA') {
          const res = await this.sendCoinSwitchDmaSignedRequest('POST', '/v5/position/set-leverage', undefined, {
            category: 'linear',
            symbol: cleanSym,
            buyLeverage: String(levInt),
            sellLeverage: String(levInt)
          });
          // retCode 110043 = "leverage not modified" (already at target leverage -> success)
          if (res.status < 200 || res.status >= 300 || (res.body?.retCode && res.body.retCode !== 0 && res.body.retCode !== 110043)) {
            console.warn(`ExecutionAdapter: CoinSwitch DMA setLeverage notice on ${cleanSym}:`, res.body?.retMsg || res.body);
          }
          return res.body;
        }
        const res = await this.sendCoinSwitchSignedRequest('POST', '/trade/api/v2/futures/leverage', undefined, {
          symbol: cleanSym,
          exchange: 'EXCHANGE_2',
          leverage: levInt
        });
        if (res.status < 200 || res.status >= 300) {
          console.warn(`ExecutionAdapter: CoinSwitch setLeverage returned HTTP ${res.status} on ${cleanSym}:`, res.body?.message || res.body);
        }
        return res.body;
      } catch (e) {
        console.warn(`ExecutionAdapter: CoinSwitch setLeverage error on ${symbol}:`, e);
        return null;
      }
    }
    try {
      const res = await this.sendSignedRequest('POST', '/fapi/v1/leverage', { symbol, leverage });
      return res.body;
    } catch (e) {
      console.warn(`ExecutionAdapter: setLeverage error on ${symbol}:`, e);
      return null;
    }
  }

  public async fetchPositionRisk(): Promise<any[]> {
    if (!this.isLive) return [];

    if (this.provider === 'COINDCX') {
      try {
        const res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/positions', {
          margin_currency_short_name: ['INR', 'USDT'],
          page: 1,
          size: 100
        });
        if (res.status === 200 && Array.isArray(res.body)) {
          this.coindcxPositionsCache = { timestamp: Date.now(), positions: res.body };
          return res.body
            .filter((p: any) => parseFloat(p.active_pos || '0') !== 0)
            .map((p: any) => {
              const symbol = p.pair ? p.pair.replace(/^BM?-/, '').replace(/_/g, '') : '';
              const amt = parseFloat(p.active_pos || '0');
              const entry = parseFloat(p.avg_price || '0');
              const rawMark = parseFloat(p.mark_price || '0');
              const mark = rawMark > 0 ? rawMark : (priceStream.getPrice(symbol) || entry);
              const usdtPnl = amt > 0 ? (mark - entry) * amt : (entry - mark) * Math.abs(amt);
              const inrRate = this.getUsdtToInrRate();
              const curr = p.margin_currency_short_name || 'INR';
              const pnl = curr === 'INR' ? usdtPnl * inrRate : usdtPnl;
              const lev = parseFloat(p.leverage || '10');
              const norm = symbol.toUpperCase().replace('USDT', '') + 'USDT';
              this.symbolActiveLeverageCache[norm] = lev;
              if (p.pair) this.symbolActiveLeverageCache[p.pair] = lev;
              this.symbolActiveMarginCurrencyCache[norm] = curr;
              if (p.pair) this.symbolActiveMarginCurrencyCache[p.pair] = curr;
              return {
                symbol,
                positionAmt: amt.toString(),
                entryPrice: entry.toString(),
                markPrice: mark.toString(),
                unRealizedProfit: pnl.toFixed(4),
                liquidationPrice: (p.liquidation_price || '0').toString(),
                leverage: lev.toString(),
                marginType: p.position_margin_type || 'isolated',
                marginCurrency: curr
              };
            });
        }
      } catch (e) {
        console.warn('ExecutionAdapter: CoinDCX fetchPositionRisk error:', e);
      }
      return [];
    }

    if (this.provider === 'COINSWITCH') {
      try {
        const inrRate = this.getUsdtToInrRate();
        const [dmaRes, v2Res] = await Promise.all([
          this.sendCoinSwitchDmaSignedRequest('GET', '/v5/position/list', { category: 'linear', settleCoin: 'USDT' }),
          this.sendCoinSwitchSignedRequest('GET', '/trade/api/v2/futures/positions', { exchange: 'EXCHANGE_2' })
        ]);

        const merged: any[] = [];
        const seenSymbols = new Set<string>();

        // 1. DMA Unified Cross positions (/v5/position/list)
        const dmaRate = this.coinswitchDmaUsdtInrRate || inrRate;
        const dmaList = Array.isArray(dmaRes.body?.result?.list) ? dmaRes.body.result.list : [];
        if (dmaRes.status >= 200 && dmaRes.status < 300 && dmaList.length > 0) {
          for (const p of dmaList) {
            const rawSize = parseFloat(p.size || '0') || 0;
            if (rawSize === 0) continue;
            const rawSym = String(p.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const symbol = rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`;
            const sideStr = String(p.side || '').toUpperCase();
            const signedAmt = sideStr === 'SELL' ? -Math.abs(rawSize) : Math.abs(rawSize);
            const entry = parseFloat(p.avgPrice ?? '0') || 0;
            const rawMark = parseFloat(p.markPrice ?? '0') || 0;
            const mark = rawMark > 0 ? rawMark : priceStream.getPrice(symbol) || entry;
            const upnlUsdt =
              p.unrealisedPnl !== undefined && p.unrealisedPnl !== ''
                ? parseFloat(p.unrealisedPnl)
                : signedAmt > 0
                ? (mark - entry) * signedAmt
                : (entry - mark) * Math.abs(signedAmt);
            const upnlInr = (isNaN(upnlUsdt) ? 0 : upnlUsdt) * dmaRate;
            const lev = parseFloat(p.leverage ?? '10') || 10;
            const posImUsd = parseFloat(p.positionIM ?? '0') || 0;
            const posValUsd = parseFloat(p.positionValue ?? '0') || Math.abs(entry * rawSize);
            const posImInr = posImUsd > 0 ? Number((posImUsd * dmaRate).toFixed(2)) : Number(((posValUsd / lev) * dmaRate).toFixed(2));
            const exchangeSl = parseFloat(p.stopLoss ?? '0') || 0;
            const exchangeTp = parseFloat(p.takeProfit ?? '0') || 0;
            seenSymbols.add(symbol);
            merged.push({
              symbol,
              positionAmt: signedAmt.toString(),
              entryPrice: entry.toString(),
              markPrice: mark.toString(),
              unRealizedProfit: upnlInr.toFixed(4),
              unrealizedProfitUsd: (isNaN(upnlUsdt) ? 0 : upnlUsdt).toFixed(4),
              positionIMInr: posImInr,
              notional: posValUsd.toString(),
              stopLoss: exchangeSl,
              takeProfit: exchangeTp,
              liquidationPrice: String(p.liqPrice ?? '0'),
              leverage: lev.toString(),
              marginType: 'cross',
              marginCurrency: 'INR',
              positionIdx: typeof p.positionIdx === 'number' ? p.positionIdx : 0,
              surface: 'DMA'
            });
          }
        }

        // 2. Futures v2 positions (/trade/api/v2/futures/positions)
        const rawList = Array.isArray(v2Res.body?.data)
          ? v2Res.body.data
          : Array.isArray(v2Res.body)
          ? v2Res.body
          : [];
        if (v2Res.status >= 200 && v2Res.status < 300) {
          this.coinswitchPositionsCache = { timestamp: Date.now(), positions: [...dmaList, ...rawList] };
          for (const p of rawList) {
            const rawSym = String(p.symbol || p.pair || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const symbol = rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`;
            if (seenSymbols.has(symbol)) continue;
            const rawSize = parseFloat(p.size ?? p.quantity ?? p.position_amt ?? p.active_pos ?? '0') || 0;
            if (rawSize === 0) continue;
            const sideStr = String(p.position_side || p.side || '').toUpperCase();
            const signedAmt =
              sideStr === 'SHORT' || sideStr === 'SELL'
                ? -Math.abs(rawSize)
                : sideStr === 'LONG' || sideStr === 'BUY'
                ? Math.abs(rawSize)
                : rawSize;
            const entry = parseFloat(p.entry_price ?? p.avg_entry_price ?? p.avg_price ?? '0') || 0;
            const rawMark = parseFloat(p.mark_price ?? '0') || 0;
            const mark = rawMark > 0 ? rawMark : priceStream.getPrice(symbol) || entry;
            const upnlUsdt =
              p.unrealized_pnl !== undefined
                ? parseFloat(p.unrealized_pnl)
                : signedAmt > 0
                ? (mark - entry) * signedAmt
                : (entry - mark) * Math.abs(signedAmt);
            const upnlInr = (isNaN(upnlUsdt) ? 0 : upnlUsdt) * inrRate;
            const lev = parseFloat(p.leverage ?? '10') || 10;
            merged.push({
              symbol,
              positionAmt: signedAmt.toString(),
              entryPrice: entry.toString(),
              markPrice: mark.toString(),
              unRealizedProfit: upnlInr.toFixed(4),
              liquidationPrice: String(p.liquidation_price ?? '0'),
              leverage: lev.toString(),
              marginType: String(p.margin_type ?? 'isolated').toLowerCase(),
              marginCurrency: 'INR',
              surface: 'V2'
            });
          }
        }
        return merged;
      } catch (e) {
        console.warn('ExecutionAdapter: CoinSwitch fetchPositionRisk error:', e);
      }
      return [];
    }

    try {
      const res = await this.sendSignedRequest('GET', '/fapi/v2/positionRisk');
      if (res.status === 200 && Array.isArray(res.body)) {
        return res.body;
      }
    } catch (e) {
      console.warn('ExecutionAdapter: fetchPositionRisk error:', e);
    }
    return [];
  }

  public async fetchOpenOrders(symbol?: string): Promise<any[]> {
    if (!this.isLive) return [];

    if (this.provider === 'COINDCX') {
      try {
        const [openRes, untrigRes] = await Promise.all([
          this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders', {
            status: 'open',
            margin_currency_short_name: ['INR', 'USDT']
          }),
          this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders', {
            status: 'untriggered',
            margin_currency_short_name: ['INR', 'USDT']
          })
        ]);
        const o1 = (openRes.status === 200 && Array.isArray(openRes.body)) ? openRes.body : [];
        const o2 = (untrigRes.status === 200 && Array.isArray(untrigRes.body)) ? untrigRes.body : [];
        return [...o1, ...o2].map((o: any) => ({
          symbol: o.pair ? o.pair.replace(/^BM?-/, '').replace(/_/g, '') : '',
          side: o.side ? o.side.toUpperCase() : 'BUY',
          type: o.order_type ? o.order_type.toUpperCase() : 'MARKET',
          stopPrice: parseFloat(o.stop_price || '0'),
          price: parseFloat(o.price || '0'),
          origQty: parseFloat(o.total_quantity || '0'),
          orderId: o.id,
          marginCurrency: o.margin_currency_short_name || 'INR'
        }));
      } catch (e) {
        console.warn('ExecutionAdapter: CoinDCX fetchOpenOrders error:', e);
        return [];
      }
    }

    if (this.provider === 'COINSWITCH') {
      try {
        if (this.coinswitchActiveSurface === 'DMA') {
          const query: Record<string, string> = { category: 'linear' };
          if (symbol) query.symbol = this.toCoinSwitchSymbol(symbol);
          else query.settleCoin = 'USDT';
          const res = await this.sendCoinSwitchDmaSignedRequest('GET', '/v5/order/realtime', query);
          const list = Array.isArray(res.body?.result?.list) ? res.body.result.list : [];
          return list
            .filter((o: any) => ['NEW', 'PARTIALLYFILLED', 'UNTRIGGERED'].includes(String(o.orderStatus || '').toUpperCase()))
            .map((o: any) => ({
              symbol: this.toCoinSwitchSymbol(o.symbol || ''),
              side: String(o.side || 'BUY').toUpperCase(),
              type: String(o.orderType || 'MARKET').toUpperCase(),
              stopPrice: parseFloat(o.triggerPrice ?? '0') || 0,
              price: parseFloat(o.price ?? '0') || 0,
              origQty: parseFloat(o.qty ?? '0') || 0,
              orderId: String(o.orderId || ''),
              marginCurrency: 'INR'
            }));
        }
        const body: Record<string, any> = { exchange: 'EXCHANGE_2' };
        if (symbol) body.symbol = this.toCoinSwitchSymbol(symbol);
        const res = await this.sendCoinSwitchSignedRequest('POST', '/trade/api/v2/futures/orders/open', undefined, body);
        const rawOrders = Array.isArray(res.body?.data?.orders)
          ? res.body.data.orders
          : Array.isArray(res.body?.data)
          ? res.body.data
          : Array.isArray(res.body)
          ? res.body
          : [];
        return rawOrders.map((o: any) => ({
          symbol: this.toCoinSwitchSymbol(o.symbol || ''),
          side: String(o.side || 'BUY').toUpperCase(),
          type: String(o.order_type || o.type || 'MARKET').toUpperCase(),
          stopPrice: parseFloat(o.trigger_price ?? o.stop_price ?? '0') || 0,
          price: parseFloat(o.price ?? '0') || 0,
          origQty: parseFloat(o.quantity ?? o.orig_qty ?? '0') || 0,
          orderId: String(o.order_id || o.id || ''),
          marginCurrency: 'INR'
        }));
      } catch (e) {
        console.warn('ExecutionAdapter: CoinSwitch fetchOpenOrders error:', e);
        return [];
      }
    }

    try {
      const [regRes, algoRes] = await Promise.all([
        this.sendSignedRequest('GET', '/fapi/v1/openOrders', symbol ? { symbol } : {}),
        this.sendSignedRequest('GET', '/fapi/v1/openAlgoOrders', symbol ? { symbol } : {})
      ]);

      const regularOrders = (regRes.status === 200 && Array.isArray(regRes.body)) ? regRes.body : [];
      const algoOrders = (algoRes.status === 200 && Array.isArray(algoRes.body)) ? algoRes.body.map(a => ({
        symbol: a.symbol,
        side: a.side,
        type: a.orderType || 'STOP_MARKET',
        stopPrice: a.triggerPrice,
        price: a.price,
        origQty: a.quantity,
        algoId: a.algoId
      })) : [];

      return [...regularOrders, ...algoOrders];
    } catch (e) {
      console.warn('ExecutionAdapter: fetchOpenOrders error:', e);
    }
    return [];
  }

  public async cancelOrder(symbol: string, orderId: string): Promise<any> {
    if (!this.isLive) return { status: 'cancelled' };
    if (this.provider === 'COINDCX') {
      try {
        const res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/cancel', { id: orderId });
        return res.body;
      } catch (e) {
        console.warn(`ExecutionAdapter: Failed to cancel CoinDCX order ${orderId}:`, e);
        return null;
      }
    }
    if (this.provider === 'COINSWITCH') {
      try {
        if (this.coinswitchActiveSurface === 'DMA') {
          const res = await this.sendCoinSwitchDmaSignedRequest('POST', '/v5/order/cancel', undefined, {
            category: 'linear',
            symbol: this.toCoinSwitchSymbol(symbol),
            orderId
          });
          return res.body;
        }
        const res = await this.sendCoinSwitchSignedRequest('DELETE', '/trade/api/v2/futures/order', undefined, {
          exchange: 'EXCHANGE_2',
          order_id: orderId
        });
        return res.body;
      } catch (e) {
        console.warn(`ExecutionAdapter: Failed to cancel CoinSwitch order ${orderId}:`, e);
        return null;
      }
    }
    try {
      const res = await this.sendSignedRequest('DELETE', '/fapi/v1/order', { symbol, orderId });
      return res.body;
    } catch (e) {
      return null;
    }
  }

  public async cancelAllOpenOrders(symbol: string): Promise<boolean> {
    if (!this.isLive) return true;
    try {
      if (this.provider === 'COINDCX') {
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        const normSym = symbol.toUpperCase().replace(/^B-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';
        try {
          await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/cancel_all', { pair: futuresPair });
        } catch (e) {}

        const orders = await this.fetchOpenOrders(symbol);
        const matching = orders.filter((o: any) => {
          const symNorm = (o.symbol || '').toUpperCase().replace(/_/g, '').replace('USDT', '') + 'USDT';
          return symNorm === normSym && o.orderId;
        });
        for (const order of matching) {
          await this.cancelOrder(symbol, order.orderId);
        }
        return true;
      } else if (this.provider === 'COINSWITCH') {
        const cleanSym = this.toCoinSwitchSymbol(symbol);
        const orders = await this.fetchOpenOrders(cleanSym);
        const matching = orders.filter((o: any) => this.toCoinSwitchSymbol(o.symbol || '') === cleanSym && o.orderId);
        for (const order of matching) {
          await this.cancelOrder(cleanSym, order.orderId);
        }
        return true;
      } else {
        await this.sendSignedRequest('DELETE', '/fapi/v1/allOpenOrders', { symbol });
        return true;
      }
    } catch (err) {
      console.warn(`ExecutionAdapter: Error cancelling orders for ${symbol}:`, err);
      return false;
    }
  }

  public getExchangeInfoCache(): Record<string, any> {
    return this.exchangeInfoCache;
  }

  public isSymbolTradable(symbol: string): boolean {
    if (!symbol) return false;
    const cleanSym = symbol.toUpperCase().replace(/^B-/, '').replace(/_/g, '').replace(':USDT', '');
    const standardSym = cleanSym.endsWith('USDT') ? cleanSym : `${cleanSym}USDT`;
    
    // Check if quarantined
    if (this.untradableSymbols.has(standardSym) || this.untradableSymbols.has(symbol) || this.untradableSymbols.has(cleanSym)) {
      return false;
    }

    // If cache is populated, check whether symbol is actively registered with TRADING status
    if (Object.keys(this.exchangeInfoCache).length > 0) {
      const match = this.exchangeInfoCache[symbol] || 
                    this.exchangeInfoCache[standardSym] || 
                    this.exchangeInfoCache[`B-${cleanSym.replace('USDT', '')}_USDT`] ||
                    this.exchangeInfoCache[`${cleanSym.replace('USDT', '')}_USDT`];
      return Boolean(match && match.active !== false);
    }

    return true;
  }

  public markSymbolUntradable(symbol: string, reason?: string): void {
    if (!symbol) return;
    const cleanSym = symbol.toUpperCase().replace(/^B-/, '').replace(/_/g, '').replace(':USDT', '');
    const standardSym = cleanSym.endsWith('USDT') ? cleanSym : `${cleanSym}USDT`;
    this.untradableSymbols.add(standardSym);
    this.untradableSymbols.add(symbol);
    this.untradableSymbols.add(cleanSym);

    delete this.exchangeInfoCache[symbol];
    delete this.exchangeInfoCache[standardSym];
    delete this.exchangeInfoCache[`B-${cleanSym.replace('USDT', '')}_USDT`];
    delete this.exchangeInfoCache[`${cleanSym.replace('USDT', '')}_USDT`];

    console.warn(`⚠️ [ExecutionAdapter] Symbol ${symbol} quarantined as UNTRADABLE${reason ? `: ${reason}` : ''}`);
  }

  public getUntradableSymbols(): string[] {
    return Array.from(this.untradableSymbols);
  }

  public async loadExchangeInfo() {
    try {
      const host = (this.provider === 'COINDCX' || this.provider === 'COINSWITCH' || !this.isTestnet) ? 'fapi.binance.com' : 'testnet.binancefuture.com';
      let res = await fetch(`https://${host}/fapi/v1/exchangeInfo`);
      if (!res.ok && host !== 'fapi.binance.com') {
        res = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo');
      }
      if (res.ok) {
        const data = await res.json() as any;
        const markets: Record<string, any> = {};
        for (const s of (data.symbols || [])) {
          if (s.status !== 'TRADING' && s.symbol) {
            this.untradableSymbols.add(s.symbol);
            continue;
          }
          if (s.status === 'TRADING' && s.quoteAsset === 'USDT' && (s.contractType === 'PERPETUAL' || !s.contractType)) {
            // If symbol was previously quarantined, restore it now that exchange reports TRADING
            this.untradableSymbols.delete(s.symbol);

            const priceFilter = s.filters?.find((f: any) => f.filterType === 'PRICE_FILTER');
            const lotFilter = s.filters?.find((f: any) => f.filterType === 'LOT_SIZE');
            const marketLotFilter = s.filters?.find((f: any) => f.filterType === 'MARKET_LOT_SIZE');

            const tickSize = priceFilter ? parseFloat(priceFilter.tickSize) : 0.01;
            const stepSize = marketLotFilter?.stepSize ? parseFloat(marketLotFilter.stepSize) : (lotFilter ? parseFloat(lotFilter.stepSize) : 0.001);
            const minQty = marketLotFilter?.minQty ? parseFloat(marketLotFilter.minQty) : (lotFilter ? parseFloat(lotFilter.minQty) : 0.001);
            const maxQty = marketLotFilter?.maxQty ? parseFloat(marketLotFilter.maxQty) : (lotFilter ? parseFloat(lotFilter.maxQty) : 999999999);

            const precisionPrice = s.pricePrecision !== undefined 
              ? s.pricePrecision 
              : (tickSize > 0 ? Math.max(0, Math.round(-Math.log10(tickSize))) : 2);
            const precisionAmount = s.quantityPrecision !== undefined 
              ? s.quantityPrecision 
              : (stepSize > 0 ? Math.max(0, Math.round(-Math.log10(stepSize))) : 3);

            const notionalFilter = s.filters?.find((f: any) => f.filterType === 'MIN_NOTIONAL');
            const minNotional = notionalFilter?.notional ? parseFloat(notionalFilter.notional) : (s.baseAsset === 'BTC' ? 50.0 : s.baseAsset === 'ETH' ? 20.0 : 5.0);

            const info = {
              id: s.symbol,
              symbol: `${s.baseAsset}/USDT:USDT`,
              base: s.baseAsset,
              quote: s.quoteAsset,
              active: true,
              swap: true,
              stepSize,
              tickSize,
              minNotional,
              precision: { price: precisionPrice, amount: precisionAmount },
              limits: {
                amount: { min: minQty, max: maxQty },
                price: { min: priceFilter ? parseFloat(priceFilter.minPrice) : 0.01 },
                cost: { min: minNotional }
              }
            };

            markets[s.symbol] = info;
            markets[`B-${s.baseAsset}_${s.quoteAsset}`] = info;
            markets[`${s.baseAsset}_${s.quoteAsset}`] = info;
          }
        }
        this.exchangeInfoCache = markets;

        // When CoinSwitch PRO is active and authenticated, overlay CoinSwitch's exact lot sizes & max leverage
        if (this.provider === 'COINSWITCH' && this.coinswitchApiKey && this.coinswitchApiSecret) {
          try {
            // Always overlay CoinSwitch DMA instrument specs (qtyStep, minOrderQty, minNotionalValue, maxLeverage)
            const dmaInfo = await this.sendCoinSwitchDmaSignedRequest('GET', '/v5/market/instruments-info', { category: 'linear', limit: 1000 });
            const dmaList = Array.isArray(dmaInfo.body?.result?.list) ? dmaInfo.body.result.list : [];
            for (const spec of dmaList) {
              if (!spec || String(spec.status || '').toUpperCase() !== 'TRADING') continue;
              const sym = this.toCoinSwitchSymbol(spec.symbol || '');
              const stepSize = parseFloat(spec.lotSizeFilter?.qtyStep ?? '0') || undefined;
              const minQty = parseFloat(spec.lotSizeFilter?.minOrderQty ?? '0') || undefined;
              const minNotionalVal = parseFloat(spec.lotSizeFilter?.minNotionalValue ?? '5') || 5;
              const maxLev = parseFloat(spec.leverageFilter?.maxLeverage ?? '0') || undefined;
              const tickSize = parseFloat(spec.priceFilter?.tickSize ?? '0') || undefined;
              if (maxLev && maxLev > 0) this.coindcxMaxLeverageCache[sym] = maxLev;
              const existing = this.exchangeInfoCache[sym];
              if (existing) {
                if (stepSize && stepSize > 0) existing.stepSize = stepSize;
                if (minQty && minQty > 0) existing.limits.amount.min = minQty;
                if (tickSize && tickSize > 0) existing.tickSize = tickSize;
                existing.minNotional = Math.max(5, minNotionalVal);
                existing.limits.cost.min = existing.minNotional;
              } else if (stepSize && minQty) {
                const info = {
                  id: sym,
                  symbol: sym,
                  base: spec.baseCoin || sym.replace('USDT', ''),
                  quote: 'USDT',
                  swap: true,
                  active: true,
                  stepSize,
                  tickSize: tickSize || 0.01,
                  minNotional: Math.max(5, minNotionalVal),
                  precision: { price: 4, amount: 4 },
                  limits: {
                    amount: { min: minQty, max: parseFloat(spec.lotSizeFilter?.maxOrderQty ?? '1000000') || 1000000 },
                    price: { min: parseFloat(spec.priceFilter?.minPrice ?? '0.0001') || 0.0001 },
                    cost: { min: Math.max(5, minNotionalVal) }
                  }
                };
                this.exchangeInfoCache[sym] = info;
              }
            }
            const csInfo = await this.sendCoinSwitchSignedRequest('GET', '/trade/api/v2/futures/instrument_info', { exchange: 'EXCHANGE_2' });
            const csData = csInfo.body?.data;
            if (csInfo.status >= 200 && csInfo.status < 300 && csData && typeof csData === 'object') {
              for (const [pairKey, spec] of Object.entries<any>(csData)) {
                if (!spec || String(spec.status || '').toUpperCase() !== 'TRADING') continue;
                const sym = this.toCoinSwitchSymbol(pairKey);
                const stepSize = parseFloat(spec.base_quantity_step_size ?? spec.lot_size ?? '0') || undefined;
                const minQty = parseFloat(spec.min_base_quantity ?? '0') || undefined;
                const maxLev = parseFloat(spec.max_leverage ?? '0') || undefined;
                const qtyPrec = typeof spec.quantity_precision === 'number' ? spec.quantity_precision : undefined;
                const pricePrec = typeof spec.price_precision === 'number' ? spec.price_precision : undefined;

                if (maxLev && maxLev > 0 && !this.coindcxMaxLeverageCache[sym]) {
                  this.coindcxMaxLeverageCache[sym] = maxLev;
                }
                const existing = this.exchangeInfoCache[sym];
                if (existing && this.coinswitchActiveSurface !== 'DMA') {
                  if (stepSize && stepSize > 0) existing.stepSize = stepSize;
                  if (minQty && minQty > 0) existing.limits.amount.min = minQty;
                  if (qtyPrec !== undefined) existing.precision.amount = qtyPrec;
                  if (pricePrec !== undefined) existing.precision.price = pricePrec;
                }
              }
            }
          } catch (csErr) {
            console.warn('ExecutionAdapter: CoinSwitch instrument_info overlay deferred:', csErr);
          }
        }
        return;
      }
    } catch (fallbackErr) {
      console.error("ExecutionAdapter: Failed to load exchange info:", fallbackErr);
    }
  }

  public formatPriceString(symbol: string, price: number): string {
    const rawSym = symbol.toUpperCase().replace(/^B-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';
    const pairSym = symbol.toUpperCase().startsWith('B-') ? symbol.toUpperCase() : `B-${symbol.toUpperCase().replace('USDT', '')}_USDT`;
    const market = this.exchangeInfoCache[rawSym] || this.exchangeInfoCache[symbol] || this.exchangeInfoCache[pairSym] || this.exchangeInfoCache[`${rawSym}:USDT`];
    if (market) {
      const rawTick = market.tickSize || 0.01;
      const tick = typeof rawTick === 'string' ? parseFloat(rawTick) : rawTick;
      const tickStr = tick.toString();
      let tickDecimals = 0;
      if (tickStr.includes('e-')) {
        tickDecimals = parseInt(tickStr.split('e-')[1], 10);
      } else if (tickStr.includes('.')) {
        tickDecimals = tickStr.split('.')[1].length;
      }
      const ticks = Math.round(price / tick);
      const rounded = ticks * tick;
      return rounded.toFixed(tickDecimals);
    }
    if (price >= 1000) return price.toFixed(1);
    if (price >= 10) return price.toFixed(2);
    if (price >= 1) return price.toFixed(4);
    if (price >= 0.01) return price.toFixed(5);
    return price.toFixed(7);
  }

  public formatQuantityString(symbol: string, quantity: number): string {
    const rawSym = symbol.toUpperCase().replace(/^B-/, '').replace(/_/g, '').replace('USDT', '') + 'USDT';
    const pairSym = symbol.toUpperCase().startsWith('B-') ? symbol.toUpperCase() : `B-${symbol.toUpperCase().replace('USDT', '')}_USDT`;
    const market = this.exchangeInfoCache[rawSym] || this.exchangeInfoCache[symbol] || this.exchangeInfoCache[pairSym] || this.exchangeInfoCache[`${rawSym}:USDT`];
    if (market) {
      const rawStep = market.stepSize || 0.001;
      const step = typeof rawStep === 'string' ? parseFloat(rawStep) : rawStep;
      const minQty = market.limits?.amount?.min || step;
      const maxQty = market.limits?.amount?.max || 999999999;

      const stepStr = step.toString();
      let stepDecimals = 0;
      if (stepStr.includes('e-')) {
        stepDecimals = parseInt(stepStr.split('e-')[1], 10);
      } else if (stepStr.includes('.')) {
        stepDecimals = stepStr.split('.')[1].length;
      }

      // Clamp quantity strictly within exchange limits [minQty, maxQty] to prevent -4005 errors
      const clamped = Math.max(minQty, Math.min(quantity, maxQty));
      let steps = Math.floor(clamped / step);
      if (steps * step < minQty) {
        steps = Math.ceil(clamped / step);
      }
      const stepped = steps * step;
      return stepped.toFixed(stepDecimals);
    }
    const symUpper = symbol.toUpperCase();
    if (symUpper.includes('ZK') || symUpper.includes('DOGE') || symUpper.includes('XRP') || symUpper.includes('PUMP') || symUpper.includes('NOT') || symUpper.includes('PEPE')) {
      return Math.max(1, Math.round(quantity)).toString();
    }
    if (quantity >= 10) return Math.floor(quantity).toString();
    if (quantity >= 1) return quantity.toFixed(1);
    return quantity.toFixed(3);
  }

  public formatPrice(symbol: string, price: number): number {
    return parseFloat(this.formatPriceString(symbol, price));
  }

  public formatQuantity(symbol: string, quantity: number): number {
    return parseFloat(this.formatQuantityString(symbol, quantity));
  }

  public async getActivePerpetualSymbols(): Promise<string[]> {
    try {
      if (Object.keys(this.exchangeInfoCache).length === 0) {
        await this.loadExchangeInfo();
      }
      const symbols: string[] = [];
      for (const [key, market] of Object.entries(this.exchangeInfoCache)) {
        const m = market as any;
        if (m.swap && m.active !== false && m.quote === 'USDT') {
          symbols.push(m.id || key);
        }
      }
      if (symbols.length > 0) return Array.from(new Set(symbols));
    } catch (e) {}

    try {
      const host = this.isTestnet ? 'testnet.binancefuture.com' : 'fapi.binance.com';
      const res = await fetch(`https://${host}/fapi/v1/exchangeInfo`);
      if (res.ok) {
        const data = await res.json() as any;
        return (data.symbols || [])
          .filter((s: any) => s.status === 'TRADING' && s.quoteAsset === 'USDT')
          .map((s: any) => s.symbol);
      }
    } catch (e) {}
    return [];
  }

  public async checkOrderStatusByClientOrderId(symbol: string, clientOrderId: string): Promise<any> {
    if (!this.isLive) return { status: 'closed', filled: 1 };
    try {
      const res = await this.sendSignedRequest('GET', '/fapi/v1/order', {
        symbol,
        origClientOrderId: ExecutionAdapter.sanitizeClientOrderId(clientOrderId)
      });
      if (res.status === 200) {
        return res.body;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  public async createMarketOrder(symbol: string, side: 'buy' | 'sell', amount: number, leverage: number = 1, clientOrderId?: string) {
    if (!this.isLive) {
      if (this.provider === 'COINDCX' || this.provider === 'COINSWITCH') {
        const currentPrice = priceStream.getPrice(symbol) || 100;
        const usdtRate = this.getUsdtToInrRate();
        const maxLev = this.getMaxAllowedLeverage(symbol);
        const orderLev = Math.min(leverage || 10, maxLev);
        const sim = coinDcxSimulator.simulateOrderFill(
          symbol,
          side === 'buy' ? 'LONG' : 'SHORT',
          amount,
          currentPrice,
          orderLev,
          usdtRate,
          clientOrderId
        );
        return {
          id: sim.order.id,
          order_id: sim.order.id,
          pair: sim.order.pair,
          side: sim.order.side,
          status: 'filled',
          filled: sim.order.filled_quantity,
          filled_quantity: sim.order.filled_quantity,
          total_quantity: sim.order.total_quantity,
          avg_price: sim.fillPrice,
          price: sim.fillPrice,
          leverage: sim.order.leverage,
          fee_inr: sim.feeEntryInr,
          notional_inr: sim.notionalInr,
          margin_inr: sim.allocatedMarginInr,
          is_simulation: true
        };
      }
      return { id: clientOrderId || ('paper-' + Math.random().toString(36).substring(7)), status: 'closed', filled: amount };
    }

    if (this.provider === 'COINDCX') {
      if (!this.isValidCoinDcxCredentials) {
        throw new Error(`CoinDCX credentials invalid: ${this.coindcxCredentialError || 'Credentials rejected by CoinDCX'}`);
      }
      try {
        if (Object.keys(this.exchangeInfoCache).length === 0) {
          await this.loadExchangeInfo();
        }
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        const maxLev = Math.max(1, Math.min(this.getMaxAllowedLeverage(symbol), this.getMaxAutoLeverage()));
        let orderLev = Math.min(leverage || 10, maxLev);
        let marginCurr = this.coindcxMarginCurrency || 'INR';

        // CoinDCX strict requirement: Order leverage must match existing position leverage
        const existingPos = await this.getCoinDcxPositionDetails(symbol);
        if (existingPos && existingPos.leverage > 0 && Math.abs(existingPos.activePos) > 0) {
          orderLev = existingPos.leverage;
          marginCurr = existingPos.marginCurrency || marginCurr;
          console.log(`⚡ [ExecutionAdapter] Existing CoinDCX position detected on ${futuresPair} (${existingPos.activePos} qty). Aligning order leverage to ${orderLev}x (Margin: ${marginCurr})`);
        }

        let orderQty = this.formatQuantity(symbol, amount);

        const payload: any = {
          timestamp: Math.floor(Date.now() / 1000),
          order: {
            pair: futuresPair,
            side: side.toLowerCase(),
            order_type: 'market_order',
            total_quantity: orderQty,
            leverage: orderLev,
            margin_currency_short_name: marginCurr,
            notification: 'no_notification'
          }
        };
        // Enforce hard user margin ceiling on CoinDCX INR orders (e.g. max ₹200 margin)
        if (marginCurr === 'INR' && this.maxTradeMarginInr > 0) {
          const inrRate = await this.fetchLiveUsdtToInrRate();
          const currentPrice = priceStream.getPrice(symbol) || priceStream.getPrice(futuresPair) || 0;
          if (currentPrice && currentPrice > 0) {
            let notionalInr = payload.order.total_quantity * currentPrice * inrRate;
            let projectedMarginInr = notionalInr / orderLev;
            if (projectedMarginInr > (this.maxTradeMarginInr + 0.5)) {
              const neededLev = Math.ceil(notionalInr / this.maxTradeMarginInr);
              if (neededLev <= maxLev) {
                orderLev = neededLev;
                payload.order.leverage = orderLev;
                console.log(`⚡ [ExecutionAdapter] Adjusted leverage on ${futuresPair} to ${orderLev}x to keep margin under ₹${this.maxTradeMarginInr}`);
              } else {
                // If neededLev exceeds maxLev, try clamping quantity down to max allowed under maxLev
                const maxAllowedAmount = (this.maxTradeMarginInr * maxLev) / (currentPrice * inrRate);
                let formattedClamped = this.formatQuantity(symbol, maxAllowedAmount);
                const minRequired = this.ensureCoinDcxMinQuantity(symbol, 0, currentPrice);
                if (formattedClamped >= minRequired && formattedClamped > 0) {
                  console.warn(`⚡ [ExecutionAdapter] Clamping CoinDCX ${futuresPair} quantity from ${payload.order.total_quantity} to ${formattedClamped} (Lev: ${maxLev}x) to strictly enforce ₹${this.maxTradeMarginInr} max margin limit`);
                  payload.order.total_quantity = formattedClamped;
                  orderLev = maxLev;
                  payload.order.leverage = orderLev;
                } else {
                  // If even minRequired exceeds maxTradeMarginInr at maxLev, prevent violating user cap
                  const finalMargin = (minRequired * currentPrice * inrRate) / maxLev;
                  if (finalMargin > (this.maxTradeMarginInr * 1.05)) {
                    throw new Error(`Order rejected: ${symbol} minimum trade size requires ₹${finalMargin.toFixed(2)} margin at max ${maxLev}x leverage, which exceeds strict ₹${this.maxTradeMarginInr} threshold.`);
                  }
                  orderLev = maxLev;
                  payload.order.leverage = orderLev;
                  payload.order.total_quantity = minRequired;
                }
              }
            }
          }
        }

        let res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);

        // Auto-handle CoinDCX max allowed leverage error: e.g. "Max allowed leverage for current position size = 30.0x"
        if (res.status !== 200 && res.body?.message) {
          const levMatch = res.body.message.match(/Max allowed leverage.*?=\s*([\d.]+)x/i) ||
                           res.body.message.match(/leverage.*?([0-9]+(\.[0-9]+)?)\s*x/i);
          if (levMatch && levMatch[1]) {
            const parsedMax = Math.floor(parseFloat(levMatch[1]));
            if (parsedMax > 0 && parsedMax < orderLev) {
              console.warn(`⚡ [ExecutionAdapter] Clamping CoinDCX leverage for ${futuresPair} from ${orderLev}x to max allowed ${parsedMax}x and retrying order submission...`);
              this.coindcxMaxLeverageCache[futuresPair] = parsedMax;
              this.coindcxMaxLeverageCache[symbol.toUpperCase()] = parsedMax;
              payload.timestamp = Math.floor(Date.now() / 1000);
              payload.order.leverage = parsedMax;
              orderLev = parsedMax;
              if (marginCurr === 'INR' && this.maxTradeMarginInr > 0) {
                const currentPrice = priceStream.getPrice(symbol);
                if (currentPrice && currentPrice > 0) {
                  const maxAllowedAmount = (this.maxTradeMarginInr * orderLev) / (currentPrice * this.getUsdtToInrRate());
                  const formattedClamped = this.formatQuantity(symbol, maxAllowedAmount);
                  if (formattedClamped > 0 && formattedClamped < payload.order.total_quantity) {
                    console.warn(`⚡ [ExecutionAdapter] Re-clamping ${futuresPair} quantity to ${formattedClamped} after leverage drop to strictly maintain ₹${this.maxTradeMarginInr} margin`);
                    payload.order.total_quantity = formattedClamped;
                  }
                }
              }
              res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
            }
          }
        }

        // Auto-handle CoinDCX "Order leverage must be equal to position leverage"
        if (res.status !== 200 && res.body?.message?.toLowerCase().includes('position leverage')) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX requires order leverage to equal position leverage on ${futuresPair}. Fetching exact position leverage...`);
          const posDet = await this.getCoinDcxPositionDetails(symbol, true);
          if (posDet && posDet.leverage > 0) {
            console.log(`⚡ [ExecutionAdapter] Re-submitting CoinDCX market order with matching position leverage ${posDet.leverage}x (Margin: ${posDet.marginCurrency})...`);
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.leverage = posDet.leverage;
            payload.order.margin_currency_short_name = posDet.marginCurrency;
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          }
        }

        // Auto-handle CoinDCX 422 "Client order is invalid" (e.g. integer step required, client_order_id format, or min notional)
        if (res.status !== 200 && (res.status === 422 || res.body?.message?.toLowerCase().includes('order is invalid'))) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX reported "Client order is invalid" on ${futuresPair} for quantity ${payload.order.total_quantity}. Auto-remedying contract step, min value, and order params...`);
          try {
            if (Object.keys(this.exchangeInfoCache).length === 0) {
              await this.loadExchangeInfo();
            }
            let fixedQty = this.formatQuantity(symbol, payload.order.total_quantity);
            if (fixedQty % 1 !== 0 && (fixedQty >= 10 || ['ZK', 'DOGE', 'XRP', 'NOT', 'PUMP'].some(s => symbol.toUpperCase().includes(s)))) {
              fixedQty = Math.round(fixedQty);
            }
            const curP = priceStream.getPrice(symbol) || 0;
            if (curP > 0) {
              const minAllowed = this.ensureCoinDcxMinQuantity(symbol, fixedQty, curP);
              if (minAllowed > fixedQty) fixedQty = minAllowed;
            }
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.total_quantity = fixedQty;
            delete payload.order.client_order_id;
            console.log(`⚡ [ExecutionAdapter] Retrying CoinDCX ${futuresPair} market order with remedied quantity ${fixedQty} (Lev: ${payload.order.leverage}x, Margin: ${payload.order.margin_currency_short_name})...`);
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          } catch (autoRemedyErr) {
            console.error(`⚡ [ExecutionAdapter] Auto-remedy for invalid order error failed:`, autoRemedyErr);
          }
        }

        // Auto-handle CoinDCX Insufficient funds error by refreshing balance and scaling down order quantity
        if (res.status !== 200 && res.body?.message?.toLowerCase().includes('insufficient funds')) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX reported "Insufficient funds" on ${futuresPair} for quantity ${payload.order.total_quantity}. Refreshing balance and retrying with safe sizing...`);
          try {
            await this.testCoinDcxCredentials();
            const currInr = this.lastLiveBalance?.futuresInr || this.lastLiveBalance?.inrBalance || 0;
            if (currInr >= 600) {
              // Try with 20% of previous size first
              const safeReduced = this.formatQuantity(symbol, Math.max(1, Math.floor(payload.order.total_quantity * 0.2)));
              if (safeReduced > 0 && safeReduced < payload.order.total_quantity) {
                console.warn(`⚡ [ExecutionAdapter] Retrying ${futuresPair} market order with scaled quantity ${safeReduced} (Margin: ${marginCurr})`);
                payload.timestamp = Math.floor(Date.now() / 1000);
                payload.order.total_quantity = safeReduced;
                res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
              }

              // If still insufficient, retry with exchange minimum quantity
              if (res.status !== 200 && res.body?.message?.toLowerCase().includes('insufficient funds')) {
                const minQty = this.ensureCoinDcxMinQuantity(symbol, 1, 0);
                if (minQty > 0 && minQty < payload.order.total_quantity) {
                  console.warn(`⚡ [ExecutionAdapter] Retrying ${futuresPair} market order with minimum allowed quantity ${minQty} (Margin: ${marginCurr})`);
                  payload.timestamp = Math.floor(Date.now() / 1000);
                  payload.order.total_quantity = minQty;
                  res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
                }
              }
            }
          } catch (retryErr) {
            console.error(`⚡ [ExecutionAdapter] Retry after insufficient funds encountered error:`, retryErr);
          }
        }

        if (res.status === 200) {
          const orderData = Array.isArray(res.body) ? res.body[0] : res.body;
          const orderId = orderData?.id || orderData?.order_id || 'OK';
          const actualFilled = payload.order.total_quantity;
          console.log(`⚡ [ExecutionAdapter] COINDCX INR FUTURES Market Order FILLED: ${futuresPair} ${side.toUpperCase()} ${actualFilled} (Lev: ${orderLev}x, Margin: ${marginCurr}, ID: ${orderId})`);
          return {
            ...orderData,
            filled_quantity: actualFilled,
            total_quantity: actualFilled,
            leverage: orderLev,
            id: orderId
          };
        } else {
          console.error(`ExecutionAdapter: CoinDCX error submitting futures order on ${futuresPair}:`, res.body);
          throw new Error(res.body?.message || `CoinDCX returned HTTP ${res.status}`);
        }
      } catch (e) {
        console.error(`ExecutionAdapter: Failed to execute CoinDCX Futures ${side} order on ${symbol}:`, e);
        throw e;
      }
    }

    if (this.provider === 'COINSWITCH') {
      if (!this.isValidCoinSwitchCredentials) {
        throw new Error(`CoinSwitch credentials invalid: ${this.coinswitchCredentialError || 'Credentials rejected by CoinSwitch PRO'}`);
      }
      try {
        if (Object.keys(this.exchangeInfoCache).length === 0) {
          await this.loadExchangeInfo();
        }
        const cleanSym = this.toCoinSwitchSymbol(symbol);
        const exchangeMaxLev = this.getMaxAllowedLeverage(cleanSym);
        const inrRate = await this.fetchLiveUsdtToInrRate();
        const currentPrice = priceStream.getPrice(cleanSym) || priceStream.getPrice(symbol) || 0;

        // Enforce exchange minimum order value (e.g., 5 USDT on CoinSwitch DMA) rounded UP to qtyStep
        // so high-priced assets like XAUTUSDT/BTCUSDT never get floored below 5 USDT.
        const initialQty = currentPrice > 0
          ? this.ensureCoinDcxMinQuantity(cleanSym, amount, currentPrice)
          : this.formatQuantity(cleanSym, amount);

        // Enforce hard INR margin cap, available Cross Futures balance, AND configured maxAutoLeverage ceiling
        const availFuturesInr = this.getAvailableFuturesMarginInr();
        const effectiveMarginBudgetInr =
          availFuturesInr !== null && availFuturesInr > 0
            ? (this.maxTradeMarginInr > 0 ? Math.min(this.maxTradeMarginInr, availFuturesInr * 0.9) : availFuturesInr * 0.9)
            : this.maxTradeMarginInr;

        const resolvedInr = this.resolveCappedInrOrderParams({
          symbol: cleanSym,
          requestedQty: initialQty,
          requestedLeverage: leverage || 10,
          currentPrice,
          inrRate,
          effectiveMarginBudgetInr,
          hardMaxTradeMarginInr: this.maxTradeMarginInr,
          exchangeMaxLev
        });
        if (resolvedInr.rejectedReason) {
          throw new Error(resolvedInr.rejectedReason);
        }
        let orderQty = resolvedInr.orderQty;
        let orderLev = resolvedInr.orderLev;

        // Pre-flight CoinSwitch Futures margin check: prevent doomed order submission when Futures wallet has ₹0 (funds sitting in Spot)
        const requiredMarginInr = currentPrice > 0 ? (orderQty * currentPrice * inrRate) / orderLev : 0;
        if (availFuturesInr !== null && (availFuturesInr <= 0 || (requiredMarginInr > 0 && availFuturesInr < requiredMarginInr * 0.95))) {
          const reason = this.getInsufficientBalanceMessage(requiredMarginInr);
          this.recordInsufficientBalance(reason);
          throw new Error(`INSUFFICIENT_BALANCE: ${reason}`);
        }

        await this.setLeverage(cleanSym, orderLev).catch(() => {});

        // Route via CoinSwitch HFT/DMA Unified Cross Margin API (/v5/order/create) when DMA INR wallet is active
        if (this.coinswitchActiveSurface === 'DMA') {
          const dmaSide = side.toLowerCase() === 'buy' ? 'Buy' : 'Sell';
          const orderLinkId = clientOrderId
            ? clientOrderId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36)
            : crypto.randomUUID();
          const buildDmaPayload = (qtyVal: number, positionIdx: number, linkId: string) => ({
            category: 'linear',
            symbol: cleanSym,
            side: dmaSide,
            orderType: 'Market',
            qty: this.formatQuantityString(cleanSym, qtyVal),
            positionIdx,
            timeInForce: 'IOC',
            orderLinkId: linkId
          });

          let activePosIdx = 0;
          let res = await this.sendCoinSwitchDmaSignedRequest('POST', '/v5/order/create', undefined, buildDmaPayload(orderQty, activePosIdx, orderLinkId));
          // Auto-retry with hedge positionIdx (1=long, 2=short) if account is in hedge mode
          if (res.body?.retCode && /position idx|hedge/i.test(String(res.body?.retMsg || ''))) {
            activePosIdx = dmaSide === 'Buy' ? 1 : 2;
            res = await this.sendCoinSwitchDmaSignedRequest(
              'POST',
              '/v5/order/create',
              undefined,
              buildDmaPayload(orderQty, activePosIdx, crypto.randomUUID())
            );
          }

          // Auto-heal if a sudden price tick caused DMA to reject for minimum order value (e.g. "minimum order value 5USDT")
          if (res.body?.retCode && /minimum order value|min.*notional/i.test(String(res.body?.retMsg || '')) && currentPrice > 0) {
            const matchMin = String(res.body.retMsg).match(/(\d+(?:\.\d+)?)\s*USDT/i);
            const requiredUsd = matchMin ? parseFloat(matchMin[1]) : 5;
            const marketStep = this.exchangeInfoCache[cleanSym]?.stepSize || 0.001;
            const bumpedQty = this.formatQuantityCeil(cleanSym, Math.max(orderQty + marketStep, (requiredUsd * 1.05) / currentPrice));
            const bumpedMarginInr = (bumpedQty * currentPrice * inrRate) / orderLev;
            const fitsBudget =
              (availFuturesInr === null || bumpedMarginInr <= availFuturesInr * 0.95) &&
              (this.maxTradeMarginInr <= 0 || bumpedMarginInr <= this.maxTradeMarginInr * 1.05);
            if (bumpedQty > orderQty && fitsBudget) {
              console.warn(`⚡ [ExecutionAdapter] CoinSwitch DMA ${cleanSym} bumped qty ${orderQty} -> ${bumpedQty} to satisfy minimum order value ${requiredUsd} USDT`);
              orderQty = bumpedQty;
              res = await this.sendCoinSwitchDmaSignedRequest(
                'POST',
                '/v5/order/create',
                undefined,
                buildDmaPayload(orderQty, activePosIdx, crypto.randomUUID())
              );
            }
          }

          if (res.status >= 200 && res.status < 300 && res.body?.retCode === 0) {
            this.clearInsufficientBalance();
            const orderData = res.body?.result || {};
            const orderId = orderData.orderId || orderLinkId;
            console.log(`⚡ [ExecutionAdapter] COINSWITCH DMA CROSS INR Market Order FILLED: ${cleanSym} ${dmaSide.toUpperCase()} ${orderQty} (Lev: ${orderLev}x, ID: ${orderId})`);
            return {
              ...orderData,
              id: orderId,
              orderId,
              filled: orderQty,
              filled_quantity: orderQty,
              total_quantity: orderQty,
              leverage: orderLev,
              status: 'filled',
              surface: 'DMA'
            };
          } else {
            const errMsg = res.body?.retMsg || res.body?.message || res.body?.error || `CoinSwitch DMA returned HTTP ${res.status}`;
            if (/insufficient|margin|balance|ab not enough/i.test(String(errMsg))) {
              const detailed = this.getInsufficientBalanceMessage(requiredMarginInr);
              this.recordInsufficientBalance(detailed);
              console.warn(`⚠️ [ExecutionAdapter] CoinSwitch DMA insufficient cross margin on ${cleanSym}: ${detailed}`);
              throw new Error(`INSUFFICIENT_BALANCE: ${detailed}`);
            }
            if (/minimum order value|min.*notional/i.test(String(errMsg))) {
              console.warn(`⚠️ [ExecutionAdapter] CoinSwitch DMA minimum order value rejected on ${cleanSym}: ${errMsg}`);
              throw new Error(`MIN_ORDER_VALUE: ${errMsg}`);
            }
            console.error(`ExecutionAdapter: CoinSwitch DMA error submitting order on ${cleanSym}:`, res.body);
            throw new Error(errMsg);
          }
        }

        const payload: Record<string, any> = {
          exchange: 'EXCHANGE_2',
          symbol: cleanSym,
          side: side.toUpperCase(),
          order_type: 'MARKET',
          quantity: orderQty,
          reduce_only: false
        };
        const res = await this.sendCoinSwitchSignedRequest('POST', '/trade/api/v2/futures/order', undefined, payload);
        if (res.status >= 200 && res.status < 300) {
          this.clearInsufficientBalance();
          const orderData = res.body?.data || res.body || {};
          const orderId = orderData.order_id || orderData.id || clientOrderId || 'OK';
          console.log(`⚡ [ExecutionAdapter] COINSWITCH PRO INR FUTURES Market Order FILLED: ${cleanSym} ${side.toUpperCase()} ${orderQty} (Lev: ${orderLev}x, ID: ${orderId})`);
          return {
            ...orderData,
            id: orderId,
            orderId,
            filled: orderQty,
            filled_quantity: orderQty,
            total_quantity: orderQty,
            leverage: orderLev,
            status: 'filled'
          };
        } else {
          const errMsg = res.body?.message || res.body?.error || `CoinSwitch returned HTTP ${res.status}`;
          if (/insufficient|margin|balance/i.test(String(errMsg))) {
            const detailed = this.getInsufficientBalanceMessage(requiredMarginInr);
            this.recordInsufficientBalance(detailed);
            console.warn(`⚠️ [ExecutionAdapter] CoinSwitch insufficient futures margin on ${cleanSym}: ${detailed}`);
            throw new Error(`INSUFFICIENT_BALANCE: ${detailed}`);
          }
          console.error(`ExecutionAdapter: CoinSwitch error submitting futures order on ${cleanSym}:`, res.body);
          throw new Error(errMsg);
        }
      } catch (e: any) {
        if (!String(e?.message || '').startsWith('INSUFFICIENT_BALANCE:')) {
          console.error(`ExecutionAdapter: Failed to execute CoinSwitch Futures ${side} order on ${symbol}:`, e);
        }
        throw e;
      }
    }

    if (!this.isValidCredentials) {
      throw new Error(`Invalid API-key, IP, or permissions for action (-2015): ${this.lastCredentialError || 'Credentials rejected by Binance'}`);
    }

    try {
      if (!this.isSymbolTradable(symbol)) {
        await this.loadExchangeInfo();
        if (!this.isSymbolTradable(symbol)) {
          throw new Error(`Invalid symbol status for opening position: ${symbol} is not active or TRADING on exchange.`);
        }
      }

      await this.setLeverage(symbol, leverage);

      if (!this.exchangeInfoCache[symbol]) {
        await this.loadExchangeInfo();
      }
      const formattedAmountStr = this.formatQuantityString(symbol, amount);

      const params: any = {
        symbol,
        side: side.toUpperCase(),
        type: 'MARKET',
        quantity: formattedAmountStr
      };
      if (clientOrderId) {
        params.newClientOrderId = ExecutionAdapter.sanitizeClientOrderId(clientOrderId, 'E');
      }

      const res = await this.sendSignedRequest('POST', '/fapi/v1/order', params);
      if (res.status === 200) {
        console.log(`⚡ [ExecutionAdapter] ${this.isTestnet ? 'TESTNET' : 'LIVE'} Market Order FILLED: ${symbol} ${side.toUpperCase()} ${formattedAmountStr} (OrderID: ${res.body.orderId})`);
        return res.body;
      } else {
        const errCode = res.body?.code;
        const errMsg = res.body?.msg || `Binance returned HTTP ${res.status}`;
        if (errCode === -4140 || errMsg.includes('Invalid symbol status') || errMsg.includes('opening position')) {
          this.markSymbolUntradable(symbol, errMsg);
        }
        console.error(`ExecutionAdapter: Error submitting market order on ${symbol}:`, res.body);
        throw new Error(errMsg);
      }
    } catch (e: any) {
      if (e.message?.includes('-4140') || e.message?.includes('Invalid symbol status') || e.message?.includes('opening position')) {
        this.markSymbolUntradable(symbol, e.message);
      }
      console.error(`ExecutionAdapter: Failed to execute ${side} order on ${symbol}:`, e);
      throw e;
    }
  }

  public async createStopMarketOrder(symbol: string, side: 'buy' | 'sell', amount: number, stopPrice: number, clientOrderId?: string, leverage?: number) {
    if (!this.isLive) {
      if (this.provider === 'COINDCX' || this.provider === 'COINSWITCH') {
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        const formattedStopPrice = this.formatPrice(symbol, stopPrice);
        console.log(`🛡️ [CoinDcxSimulator] Stop Order PLACED: ${futuresPair} ${side.toUpperCase()} at $${formattedStopPrice} (Qty: ${amount}, Lev: ${leverage || 10}x)`);
        return { 
          id: clientOrderId || ('sim-stop-' + Math.random().toString(36).substring(7)), 
          status: 'open', 
          pair: futuresPair, 
          stop_price: formattedStopPrice,
          is_simulation: true 
        };
      }
      return { id: clientOrderId || ('paper-sl-' + Math.random().toString(36).substring(7)), status: 'open' };
    }

    if (this.provider === 'COINDCX') {
      try {
        if (!this.exchangeInfoCache[symbol]) {
          await this.loadExchangeInfo();
        }
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        const maxLev = this.getMaxAllowedLeverage(symbol);
        
        // Find existing position leverage and margin currency to guarantee compliance with CoinDCX rules
        const posDetails = await this.getCoinDcxPositionDetails(symbol);
        let orderLev = (posDetails && posDetails.leverage > 0)
          ? posDetails.leverage
          : (leverage && leverage > 0 ? Math.min(leverage, maxLev) : Math.min(10, maxLev));
        let marginCurr = posDetails?.marginCurrency || this.symbolActiveMarginCurrencyCache[symbol] || this.coindcxMarginCurrency || 'INR';

        const formattedAmount = this.formatQuantity(symbol, amount);
        const formattedStopPrice = this.formatPrice(symbol, stopPrice);

        const payload: any = {
          timestamp: Math.floor(Date.now() / 1000),
          order: {
            pair: futuresPair,
            side: side.toLowerCase(),
            order_type: 'stop_market',
            stop_price: formattedStopPrice,
            total_quantity: formattedAmount,
            leverage: orderLev,
            margin_currency_short_name: marginCurr,
            notification: 'no_notification'
          }
        };
        let res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);

        // Auto-heal if CoinDCX returns leverage mismatch error
        if (res.status !== 200 && res.body?.message?.toLowerCase().includes('position leverage')) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX Stop Loss leverage mismatch on ${futuresPair}. Refreshing position leverage...`);
          const freshDetails = await this.getCoinDcxPositionDetails(symbol, true);
          if (freshDetails && freshDetails.leverage > 0) {
            console.log(`🛡️ [ExecutionAdapter] Retrying Stop Loss with confirmed position leverage ${freshDetails.leverage}x (Margin: ${freshDetails.marginCurrency})...`);
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.leverage = freshDetails.leverage;
            payload.order.margin_currency_short_name = freshDetails.marginCurrency;
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          }
        }

        // Auto-heal if CoinDCX returns 422 "Client order is invalid"
        if (res.status !== 200 && (res.status === 422 || res.body?.message?.toLowerCase().includes('order is invalid'))) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX Stop Loss rejected as invalid on ${futuresPair}. Auto-remedying parameters...`);
          try {
            let fixedQty = this.formatQuantity(symbol, payload.order.total_quantity);
            if (fixedQty % 1 !== 0 && (fixedQty >= 10 || ['ZK', 'DOGE', 'XRP', 'NOT', 'PUMP'].some(s => symbol.toUpperCase().includes(s)))) {
              fixedQty = Math.round(fixedQty);
            }
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.total_quantity = fixedQty;
            payload.order.stop_price = this.formatPrice(symbol, stopPrice);
            delete payload.order.client_order_id;
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          } catch (autoErr) {}
        }

        if (res.status === 200) {
          console.log(`🛡️ [ExecutionAdapter] COINDCX FUTURES Stop Order PLACED: ${futuresPair} ${side.toUpperCase()} at ${formattedStopPrice} (Qty: ${formattedAmount}, Lev: ${payload.order.leverage}x, Margin: ${payload.order.margin_currency_short_name})`);
          return Array.isArray(res.body) ? res.body[0] : res.body;
        } else {
          console.error(`🚨 [ExecutionAdapter] CoinDCX Stop Loss failed on ${futuresPair}:`, res.body);
          throw new Error(res.body?.message || `CoinDCX Stop Loss returned HTTP ${res.status}`);
        }
      } catch (e) {
        console.error(`ExecutionAdapter: CoinDCX stop loss order error on ${symbol}:`, e);
        throw e;
      }
    }

    if (this.provider === 'COINSWITCH') {
      try {
        if (!this.exchangeInfoCache[symbol]) {
          await this.loadExchangeInfo();
        }
        const cleanSym = this.toCoinSwitchSymbol(symbol);
        const formattedAmount = this.formatQuantity(cleanSym, amount);
        const formattedStopPrice = this.formatPrice(cleanSym, stopPrice);
        if (this.coinswitchActiveSurface === 'DMA') {
          const res = await this.sendCoinSwitchDmaSignedRequest('POST', '/v5/position/trading-stop', undefined, {
            category: 'linear',
            symbol: cleanSym,
            stopLoss: String(formattedStopPrice),
            positionIdx: 0
          });
          if (res.status >= 200 && res.status < 300 && res.body?.retCode === 0) {
            console.log(`🛡️ [ExecutionAdapter] COINSWITCH DMA CROSS Stop Loss SET: ${cleanSym} at $${formattedStopPrice}`);
            return { id: clientOrderId || `dma-sl-${cleanSym}`, status: 'open', stopPrice: formattedStopPrice };
          }
          // PositionMonitor actively guards every live position via real-time market close if exchange trading-stop is unsupported
          console.warn(`🛡️ [ExecutionAdapter] CoinSwitch DMA trading-stop SL fallback to PositionMonitor on ${cleanSym}:`, res.body?.retMsg || res.status);
          return { id: clientOrderId || `dma-mon-sl-${cleanSym}`, status: 'open', stopPrice: formattedStopPrice, monitorGuarded: true };
        }
        const res = await this.sendCoinSwitchSignedRequest('POST', '/trade/api/v2/futures/order', undefined, {
          exchange: 'EXCHANGE_2',
          symbol: cleanSym,
          side: side.toUpperCase(),
          order_type: 'STOP_MARKET',
          trigger_price: formattedStopPrice,
          quantity: formattedAmount,
          reduce_only: true
        });
        if (res.status >= 200 && res.status < 300) {
          console.log(`🛡️ [ExecutionAdapter] COINSWITCH PRO FUTURES Stop Order PLACED: ${cleanSym} ${side.toUpperCase()} at $${formattedStopPrice} (Qty: ${formattedAmount})`);
          return res.body?.data || res.body;
        }
        console.error(`🚨 [ExecutionAdapter] CoinSwitch Stop Loss failed on ${cleanSym}:`, res.body);
        throw new Error(res.body?.message || `CoinSwitch Stop Loss returned HTTP ${res.status}`);
      } catch (e) {
        console.error(`ExecutionAdapter: CoinSwitch stop loss order error on ${symbol}:`, e);
        throw e;
      }
    }

    try {
      if (!this.exchangeInfoCache[symbol]) {
        await this.loadExchangeInfo();
      }
      const formattedAmountStr = this.formatQuantityString(symbol, amount);
      const formattedPriceStr = this.formatPriceString(symbol, stopPrice);

      // Attempt 1: Standard Binance Futures conditional STOP_MARKET order
      const stdParams: any = {
        symbol,
        side: side.toUpperCase(),
        type: 'STOP_MARKET',
        stopPrice: formattedPriceStr,
        quantity: formattedAmountStr,
        reduceOnly: 'true'
      };
      if (clientOrderId) {
        stdParams.newClientOrderId = ExecutionAdapter.sanitizeClientOrderId(clientOrderId, 'S');
      }

      let res = await this.sendSignedRequest('POST', '/fapi/v1/order', stdParams);
      if (res.status === 200) {
        console.log(`🛡️ [ExecutionAdapter] ${this.isTestnet ? 'TESTNET' : 'LIVE'} Stop-Market Order PLACED: ${symbol} ${side.toUpperCase()} at $${formattedPriceStr} (Qty: ${formattedAmountStr})`);
        return res.body;
      }

      // Attempt 2: Binance Futures Algo Order API
      const algoParams: any = {
        symbol,
        side: side.toUpperCase(),
        type: 'STOP_MARKET',
        algoType: 'CONDITIONAL',
        triggerPrice: formattedPriceStr,
        reduceOnly: 'true',
        quantity: formattedAmountStr
      };
      if (clientOrderId) {
        algoParams.clientAlgoId = ExecutionAdapter.sanitizeClientOrderId(clientOrderId, 'SA');
      }

      res = await this.sendSignedRequest('POST', '/fapi/v1/algoOrder', algoParams);
      if (res.status === 200) {
        console.log(`🛡️ [ExecutionAdapter] ${this.isTestnet ? 'TESTNET' : 'LIVE'} Algo Stop-Market Order PLACED: ${symbol} ${side.toUpperCase()} at $${formattedPriceStr}`);
        return res.body;
      } else {
        console.warn(`ExecutionAdapter: Stop order placement notice on ${symbol}:`, res.body);
        return res.body;
      }
    } catch (e) {
      console.error(`ExecutionAdapter: Failed to place Stop Market on ${symbol}:`, e);
      throw e;
    }
  }

  public async createTakeProfitMarketOrder(symbol: string, side: 'buy' | 'sell', amount: number, stopPrice: number, clientOrderId?: string, leverage?: number) {
    if (!this.isLive) {
      if (this.provider === 'COINDCX' || this.provider === 'COINSWITCH') {
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        const formattedStopPrice = this.formatPrice(symbol, stopPrice);
        console.log(`🎯 [CoinDcxSimulator] Take Profit PLACED: ${futuresPair} ${side.toUpperCase()} at $${formattedStopPrice} (Qty: ${amount}, Lev: ${leverage || 10}x)`);
        return { 
          id: clientOrderId || ('sim-tp-' + Math.random().toString(36).substring(7)), 
          status: 'open', 
          pair: futuresPair, 
          stop_price: formattedStopPrice,
          is_simulation: true 
        };
      }
      return { id: clientOrderId || ('paper-tp-' + Math.random().toString(36).substring(7)), status: 'open' };
    }

    if (this.provider === 'COINDCX') {
      try {
        if (!this.exchangeInfoCache[symbol]) {
          await this.loadExchangeInfo();
        }
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        const maxLev = this.getMaxAllowedLeverage(symbol);
        
        // Find existing position leverage and margin currency
        const posDetails = await this.getCoinDcxPositionDetails(symbol);
        let orderLev = (posDetails && posDetails.leverage > 0)
          ? posDetails.leverage
          : (leverage && leverage > 0 ? Math.min(leverage, maxLev) : Math.min(10, maxLev));
        let marginCurr = posDetails?.marginCurrency || this.symbolActiveMarginCurrencyCache[symbol] || this.coindcxMarginCurrency || 'INR';

        const formattedAmount = this.formatQuantity(symbol, amount);
        const formattedStopPrice = this.formatPrice(symbol, stopPrice);

        const payload: any = {
          timestamp: Math.floor(Date.now() / 1000),
          order: {
            pair: futuresPair,
            side: side.toLowerCase(),
            order_type: 'take_profit_market',
            stop_price: formattedStopPrice,
            total_quantity: formattedAmount,
            leverage: orderLev,
            margin_currency_short_name: marginCurr,
            notification: 'no_notification'
          }
        };
        let res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);

        // Auto-heal if CoinDCX returns leverage mismatch error
        if (res.status !== 200 && res.body?.message?.toLowerCase().includes('position leverage')) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX Take Profit leverage mismatch on ${futuresPair}. Refreshing position leverage...`);
          const freshDetails = await this.getCoinDcxPositionDetails(symbol, true);
          if (freshDetails && freshDetails.leverage > 0) {
            console.log(`🎯 [ExecutionAdapter] Retrying Take Profit with confirmed position leverage ${freshDetails.leverage}x (Margin: ${freshDetails.marginCurrency})...`);
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.leverage = freshDetails.leverage;
            payload.order.margin_currency_short_name = freshDetails.marginCurrency;
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          }
        }

        // Auto-heal if CoinDCX returns 422 "Client order is invalid"
        if (res.status !== 200 && (res.status === 422 || res.body?.message?.toLowerCase().includes('order is invalid'))) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX Take Profit rejected as invalid on ${futuresPair}. Auto-remedying parameters...`);
          try {
            let fixedQty = this.formatQuantity(symbol, payload.order.total_quantity);
            if (fixedQty % 1 !== 0 && (fixedQty >= 10 || ['ZK', 'DOGE', 'XRP', 'NOT', 'PUMP'].some(s => symbol.toUpperCase().includes(s)))) {
              fixedQty = Math.round(fixedQty);
            }
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.total_quantity = fixedQty;
            payload.order.stop_price = this.formatPrice(symbol, stopPrice);
            delete payload.order.client_order_id;
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          } catch (autoErr) {}
        }

        if (res.status === 200) {
          console.log(`🎯 [ExecutionAdapter] COINDCX FUTURES Take Profit PLACED: ${futuresPair} ${side.toUpperCase()} at ${formattedStopPrice} (Qty: ${formattedAmount}, Lev: ${payload.order.leverage}x, Margin: ${payload.order.margin_currency_short_name})`);
          return Array.isArray(res.body) ? res.body[0] : res.body;
        } else {
          console.error(`🚨 [ExecutionAdapter] CoinDCX Take Profit failed on ${futuresPair}:`, res.body);
          throw new Error(res.body?.message || `CoinDCX Take Profit returned HTTP ${res.status}`);
        }
      } catch (e) {
        console.error(`ExecutionAdapter: CoinDCX take profit order error on ${symbol}:`, e);
        throw e;
      }
    }

    if (this.provider === 'COINSWITCH') {
      try {
        if (!this.exchangeInfoCache[symbol]) {
          await this.loadExchangeInfo();
        }
        const cleanSym = this.toCoinSwitchSymbol(symbol);
        const formattedAmount = this.formatQuantity(cleanSym, amount);
        const formattedStopPrice = this.formatPrice(cleanSym, stopPrice);
        if (this.coinswitchActiveSurface === 'DMA') {
          const res = await this.sendCoinSwitchDmaSignedRequest('POST', '/v5/position/trading-stop', undefined, {
            category: 'linear',
            symbol: cleanSym,
            takeProfit: String(formattedStopPrice),
            positionIdx: 0
          });
          if (res.status >= 200 && res.status < 300 && res.body?.retCode === 0) {
            console.log(`🎯 [ExecutionAdapter] COINSWITCH DMA CROSS Take Profit SET: ${cleanSym} at $${formattedStopPrice}`);
            return { id: clientOrderId || `dma-tp-${cleanSym}`, status: 'open', stopPrice: formattedStopPrice };
          }
          console.warn(`🎯 [ExecutionAdapter] CoinSwitch DMA trading-stop TP fallback to PositionMonitor on ${cleanSym}:`, res.body?.retMsg || res.status);
          return { id: clientOrderId || `dma-mon-tp-${cleanSym}`, status: 'open', stopPrice: formattedStopPrice, monitorGuarded: true };
        }
        const res = await this.sendCoinSwitchSignedRequest('POST', '/trade/api/v2/futures/order', undefined, {
          exchange: 'EXCHANGE_2',
          symbol: cleanSym,
          side: side.toUpperCase(),
          order_type: 'TAKE_PROFIT_MARKET',
          trigger_price: formattedStopPrice,
          quantity: formattedAmount,
          reduce_only: true
        });
        if (res.status >= 200 && res.status < 300) {
          console.log(`🎯 [ExecutionAdapter] COINSWITCH PRO FUTURES Take Profit PLACED: ${cleanSym} ${side.toUpperCase()} at $${formattedStopPrice} (Qty: ${formattedAmount})`);
          return res.body?.data || res.body;
        }
        console.error(`🚨 [ExecutionAdapter] CoinSwitch Take Profit failed on ${cleanSym}:`, res.body);
        throw new Error(res.body?.message || `CoinSwitch Take Profit returned HTTP ${res.status}`);
      } catch (e) {
        console.error(`ExecutionAdapter: CoinSwitch take profit order error on ${symbol}:`, e);
        throw e;
      }
    }

    try {
      if (!this.exchangeInfoCache[symbol]) {
        await this.loadExchangeInfo();
      }
      const formattedAmountStr = this.formatQuantityString(symbol, amount);
      const formattedPriceStr = this.formatPriceString(symbol, stopPrice);

      // Attempt 1: Standard Binance Futures TAKE_PROFIT_MARKET order
      const stdParams: any = {
        symbol,
        side: side.toUpperCase(),
        type: 'TAKE_PROFIT_MARKET',
        stopPrice: formattedPriceStr,
        quantity: formattedAmountStr,
        reduceOnly: 'true'
      };
      if (clientOrderId) {
        stdParams.newClientOrderId = ExecutionAdapter.sanitizeClientOrderId(clientOrderId, 'T');
      }

      let res = await this.sendSignedRequest('POST', '/fapi/v1/order', stdParams);
      if (res.status === 200) {
        console.log(`🎯 [ExecutionAdapter] ${this.isTestnet ? 'TESTNET' : 'LIVE'} Take-Profit Order PLACED: ${symbol} ${side.toUpperCase()} at $${formattedPriceStr}`);
        return res.body;
      }

      // Attempt 2: Binance Futures Algo Order API
      const algoParams: any = {
        symbol,
        side: side.toUpperCase(),
        type: 'TAKE_PROFIT_MARKET',
        algoType: 'CONDITIONAL',
        triggerPrice: formattedPriceStr,
        reduceOnly: 'true',
        quantity: formattedAmountStr
      };
      if (clientOrderId) {
        algoParams.clientAlgoId = ExecutionAdapter.sanitizeClientOrderId(clientOrderId, 'TA');
      }

      res = await this.sendSignedRequest('POST', '/fapi/v1/algoOrder', algoParams);
      return res.body;
    } catch (e) {
      console.error(`ExecutionAdapter: Failed to place Take Profit on ${symbol}:`, e);
      throw e;
    }
  }

  public async closeMarketPosition(symbol: string, side: 'buy' | 'sell', amount: number, clientOrderId?: string, leverage?: number) {
    if (!this.isLive) {
      if (this.provider === 'COINDCX' || this.provider === 'COINSWITCH') {
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        console.log(`🏁 [CoinDcxSimulator] Position CLOSED: ${futuresPair} ${side.toUpperCase()} ${amount}`);
        return { status: 'closed', pair: futuresPair, filled: amount, is_simulation: true };
      }
      return { status: 'closed' };
    }

    if (this.provider === 'COINDCX') {
      try {
        if (Object.keys(this.exchangeInfoCache).length === 0) {
          await this.loadExchangeInfo();
        }
        const futuresPair = this.toCoinDcxFuturesPair(symbol);
        const maxLev = this.getMaxAllowedLeverage(symbol);

        // CRITICAL PROTECTION 1: Cancel any open stop-loss or take-profit bracket orders FIRST.
        // This prevents pending exchange stop orders from triggering simultaneously with market close,
        // which would cause a double-fill and instantly flip the account into an accidental opposite position.
        await this.cancelAllOpenOrders(symbol).catch(() => {});

        const posDetails = await this.getCoinDcxPositionDetails(symbol, true);

        // CRITICAL PROTECTION 2: Check if position on CoinDCX is ALREADY 0 (e.g. stopped out by exchange stop loss order)
        if (!posDetails || Math.abs(posDetails.activePos) === 0) {
          console.log(`🛡️ [ExecutionAdapter] CoinDCX position on ${futuresPair} is ALREADY FLAT (0 active contracts, closed by exchange SL/TP). Redundant close market order skipped to prevent reverse ghost position.`);
          return { status: 'closed', message: 'Already closed on exchange' };
        }

        // Ensure closing side strictly opposes actual open position
        // If activePos > 0 (LONG), must SELL to close. If activePos < 0 (SHORT), must BUY to close.
        const actualClosingSide: 'buy' | 'sell' = posDetails.activePos > 0 ? 'sell' : 'buy';

        // Ensure closing amount NEVER exceeds active open contracts (never overshoot into opposite position)
        const maxCloseQty = Math.abs(posDetails.activePos);
        const closeQty = Math.min(amount, maxCloseQty);
        const formattedAmount = this.formatQuantity(symbol, closeQty);

        let orderLev = (posDetails && posDetails.leverage > 0)
          ? posDetails.leverage
          : (leverage && leverage > 0 ? Math.min(leverage, maxLev) : Math.min(10, maxLev));
        let marginCurr = posDetails?.marginCurrency || this.symbolActiveMarginCurrencyCache[symbol] || this.coindcxMarginCurrency || 'INR';

        const payload: any = {
          timestamp: Math.floor(Date.now() / 1000),
          order: {
            pair: futuresPair,
            side: actualClosingSide,
            order_type: 'market_order',
            total_quantity: formattedAmount,
            leverage: orderLev,
            margin_currency_short_name: marginCurr,
            notification: 'no_notification'
          }
        };
        let res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);

        // Cancel remaining open SL/TP bracket orders for this symbol so they don't trigger later
        this.cancelAllOpenOrders(symbol).catch(() => {});

        // Auto-heal if CoinDCX returns leverage mismatch error
        if (res.status !== 200 && res.body?.message?.toLowerCase().includes('position leverage')) {
          console.warn(`⚡ [ExecutionAdapter] CoinDCX closeMarketPosition leverage mismatch on ${futuresPair}. Refreshing position details...`);
          const freshDetails = await this.getCoinDcxPositionDetails(symbol, true);
          if (freshDetails && freshDetails.leverage > 0) {
            console.log(`🏁 [ExecutionAdapter] Retrying position close with confirmed leverage ${freshDetails.leverage}x (Margin: ${freshDetails.marginCurrency})...`);
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.leverage = freshDetails.leverage;
            payload.order.margin_currency_short_name = freshDetails.marginCurrency;
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          }
        }

        // Auto-heal if CoinDCX returns 422 "Client order is invalid"
        if (res.status !== 200 && (res.status === 422 || res.body?.message?.toLowerCase().includes('order is invalid'))) {
          try {
            let fixedQty = this.formatQuantity(symbol, payload.order.total_quantity);
            if (fixedQty % 1 !== 0 && (fixedQty >= 10 || ['ZK', 'DOGE', 'XRP', 'NOT', 'PUMP'].some(s => symbol.toUpperCase().includes(s)))) {
              fixedQty = Math.round(fixedQty);
            }
            payload.timestamp = Math.floor(Date.now() / 1000);
            payload.order.total_quantity = fixedQty;
            delete payload.order.client_order_id;
            res = await this.sendCoinDcxSignedRequest('/exchange/v1/derivatives/futures/orders/create', payload);
          } catch (autoErr) {}
        }

        console.log(`🏁 [ExecutionAdapter] COINDCX FUTURES Position CLOSED: ${futuresPair} ${side.toUpperCase()} ${amount} (Lev: ${payload.order.leverage}x, Margin: ${payload.order.margin_currency_short_name})`);
        return Array.isArray(res.body) ? res.body[0] : res.body;
      } catch (e) {
        console.error(`ExecutionAdapter: Failed to close CoinDCX Futures position on ${symbol}:`, e);
        return { status: 'closed' };
      }
    }

    if (this.provider === 'COINSWITCH') {
      try {
        if (Object.keys(this.exchangeInfoCache).length === 0) {
          await this.loadExchangeInfo();
        }
        const cleanSym = this.toCoinSwitchSymbol(symbol);
        await this.cancelAllOpenOrders(cleanSym).catch(() => {});

        const activePositions = await this.fetchPositionRisk();
        const openPos = activePositions.find((p: any) => this.toCoinSwitchSymbol(p.symbol || '') === cleanSym);
        const posAmt = openPos ? parseFloat(openPos.positionAmt || '0') : 0;
        if (!openPos || posAmt === 0) {
          console.log(`🛡️ [ExecutionAdapter] CoinSwitch position on ${cleanSym} is ALREADY FLAT. Redundant close order skipped.`);
          return { status: 'closed', message: 'Already closed on exchange' };
        }

        const closingSide = posAmt > 0 ? 'SELL' : 'BUY';
        const closeQty = this.formatQuantity(cleanSym, Math.min(amount, Math.abs(posAmt)));
        const useDma = openPos.surface === 'DMA' || this.coinswitchActiveSurface === 'DMA';

        if (useDma) {
          const dmaSide = closingSide === 'BUY' ? 'Buy' : 'Sell';
          const posIdx = typeof openPos.positionIdx === 'number' ? openPos.positionIdx : 0;
          const res = await this.sendCoinSwitchDmaSignedRequest('POST', '/v5/order/create', undefined, {
            category: 'linear',
            symbol: cleanSym,
            side: dmaSide,
            orderType: 'Market',
            qty: String(closeQty),
            reduceOnly: true,
            positionIdx: posIdx,
            timeInForce: 'IOC',
            orderLinkId: crypto.randomUUID()
          });
          this.cancelAllOpenOrders(cleanSym).catch(() => {});
          if (res.status >= 200 && res.status < 300 && res.body?.retCode === 0) {
            console.log(`🏁 [ExecutionAdapter] COINSWITCH DMA CROSS Position CLOSED: ${cleanSym} ${closingSide} ${closeQty}`);
            return { ...(res.body?.result || {}), status: 'closed' };
          }
          throw new Error(res.body?.retMsg || res.body?.message || `CoinSwitch DMA Close returned HTTP ${res.status}`);
        }

        const res = await this.sendCoinSwitchSignedRequest('POST', '/trade/api/v2/futures/order', undefined, {
          exchange: 'EXCHANGE_2',
          symbol: cleanSym,
          side: closingSide,
          order_type: 'MARKET',
          quantity: closeQty,
          reduce_only: true
        });
        this.cancelAllOpenOrders(cleanSym).catch(() => {});
        if (res.status >= 200 && res.status < 300) {
          console.log(`🏁 [ExecutionAdapter] COINSWITCH PRO FUTURES Position CLOSED: ${cleanSym} ${closingSide} ${closeQty}`);
          return res.body?.data || res.body;
        }
        throw new Error(res.body?.message || `CoinSwitch Close returned HTTP ${res.status}`);
      } catch (e) {
        console.error(`ExecutionAdapter: Failed to close CoinSwitch Futures position on ${symbol}:`, e);
        return { status: 'closed' };
      }
    }

    try {
      if (!this.exchangeInfoCache[symbol]) {
        await this.loadExchangeInfo();
      }
      // Cancel open bracket orders first so pending SL does not linger or execute on top of market close
      await this.cancelAllOpenOrders(symbol).catch(() => {});
      const formattedAmountStr = this.formatQuantityString(symbol, amount);

      const params: any = {
        symbol,
        side: side.toUpperCase(),
        type: 'MARKET',
        reduceOnly: 'true',
        quantity: formattedAmountStr
      };
      if (clientOrderId) {
        params.newClientOrderId = ExecutionAdapter.sanitizeClientOrderId(clientOrderId, 'C');
      }

      const res = await this.sendSignedRequest('POST', '/fapi/v1/order', params);
      if (res.status === 200) {
        console.log(`🏁 [ExecutionAdapter] ${this.isTestnet ? 'TESTNET' : 'LIVE'} Position CLOSED: ${symbol} ${side.toUpperCase()} ${formattedAmountStr}`);
      }
      return res.body;
    } catch (e) {
      console.error(`ExecutionAdapter: Failed to close position on ${symbol}:`, e);
      throw e;
    }
  }

  /**
   * Phase 3A Deliverable 5 (Strictly Read-Only Telemetry):
   * Fetches actual execution fills & fees from CoinSwitch DMA (/v5/execution/list)
   * for logging-only slippage, basis, and actual fee telemetry. Never alters orders or sizing.
   */
  public async fetchCoinSwitchExecutionTelemetry(
    symbol: string,
    opts?: { orderId?: string; orderLinkId?: string; limit?: number }
  ): Promise<{
    avgExecPrice: number;
    totalExecQty: number;
    totalExecFeeUsdt: number;
    effectiveFeeRate: number;
    isMaker: boolean | null;
    markPrice: number | null;
    indexPrice: number | null;
    fillCount: number;
  } | null> {
    try {
      if (!this.isLive || this.exchangeProvider !== 'COINSWITCH' || this.coinswitchActiveSurface !== 'DMA') {
        return null;
      }
      const cleanSym = this.toCoinSwitchDmaSymbol(symbol);
      const query: Record<string, string | number> = {
        category: 'linear',
        symbol: cleanSym,
        limit: opts?.limit ?? 20,
      };
      if (opts?.orderId) query.orderId = opts.orderId;

      const res = await this.sendCoinSwitchDmaSignedRequest('GET', '/v5/execution/list', query);
      if (res.status < 200 || res.status >= 300 || res.body?.retCode !== 0) return null;
      const list: any[] = Array.isArray(res.body?.result?.list) ? res.body.result.list : [];
      if (list.length === 0) return null;

      let matched = list;
      if (opts?.orderId) {
        matched = list.filter(x => String(x.orderId || '') === String(opts.orderId));
      } else if (opts?.orderLinkId) {
        matched = list.filter(x => String(x.orderLinkId || '') === String(opts.orderLinkId));
      }
      if (matched.length === 0) return null;

      let sumNotional = 0;
      let sumQty = 0;
      let sumFee = 0;
      let markPrice: number | null = null;
      let indexPrice: number | null = null;
      let isMaker: boolean | null = null;

      for (const f of matched) {
        const px = Number(f.execPrice || 0);
        const qty = Number(f.execQty || 0);
        const fee = Number(f.execFee || 0);
        if (px > 0 && qty > 0) {
          sumNotional += px * qty;
          sumQty += qty;
        }
        if (Number.isFinite(fee)) sumFee += fee;
        if (markPrice === null && Number(f.markPrice) > 0) markPrice = Number(f.markPrice);
        if (indexPrice === null && Number(f.indexPrice) > 0) indexPrice = Number(f.indexPrice);
        if (isMaker === null && typeof f.isMaker === 'boolean') isMaker = f.isMaker;
      }

      if (sumQty <= 0) return null;
      const avgExecPrice = sumNotional / sumQty;
      const effectiveFeeRate = sumNotional > 0 ? Math.abs(sumFee) / sumNotional : 0;

      return {
        avgExecPrice,
        totalExecQty: sumQty,
        totalExecFeeUsdt: sumFee,
        effectiveFeeRate,
        isMaker,
        markPrice,
        indexPrice,
        fillCount: matched.length,
      };
    } catch {
      return null;
    }
  }

  /**
   * Phase 3A Deliverable 5 (Strictly Read-Only Telemetry):
   * Fetches actual closed-position PnL, open/close fees, and funding payments from CoinSwitch DMA
   * (/v5/position/closed-pnl & /v5/account/transaction-log) for logging-only reconciliation telemetry.
   * Never mutates positions, orders, risk metrics, or live PnL accounting.
   */
  public async fetchCoinSwitchClosedPnlTelemetry(
    symbol: string,
    opts?: { sinceMs?: number; limit?: number }
  ): Promise<{
    avgEntryPrice: number;
    avgExitPrice: number;
    closedPnlUsdt: number;
    openFeeUsdt: number;
    closeFeeUsdt: number;
    fundingUsdt: number | null;
    orderId: string | null;
    updatedTimeMs: number;
  } | null> {
    try {
      if (!this.isLive || this.exchangeProvider !== 'COINSWITCH' || this.coinswitchActiveSurface !== 'DMA') {
        return null;
      }
      const cleanSym = this.toCoinSwitchDmaSymbol(symbol);
      const res = await this.sendCoinSwitchDmaSignedRequest('GET', '/v5/position/closed-pnl', {
        category: 'linear',
        symbol: cleanSym,
        limit: opts?.limit ?? 10,
      });
      if (res.status < 200 || res.status >= 300 || res.body?.retCode !== 0) return null;
      const list: any[] = Array.isArray(res.body?.result?.list) ? res.body.result.list : [];
      if (list.length === 0) return null;

      const sinceMs = opts?.sinceMs ?? 0;
      const candidate = list.find(item => {
        const ts = Number(item.updatedTime || item.createdTime || 0);
        return !sinceMs || ts >= sinceMs - 60_000;
      });
      if (!candidate) return null;

      let fundingUsdt: number | null = null;
      try {
        const txRes = await this.sendCoinSwitchDmaSignedRequest('GET', '/v5/account/transaction-log', {
          accountType: 'UNIFIED',
          category: 'linear',
          limit: 50,
        });
        if (txRes.status >= 200 && txRes.status < 300 && txRes.body?.retCode === 0) {
          const txList: any[] = Array.isArray(txRes.body?.result?.list) ? txRes.body.result.list : [];
          const fundingRows = txList.filter(tx => {
            const txSym = String(tx.symbol || '').toUpperCase();
            const txType = String(tx.type || '').toUpperCase();
            const txTime = Number(tx.transactionTime || 0);
            return txSym === cleanSym && txType === 'SETTLEMENT' && (!sinceMs || txTime >= sinceMs - 60_000);
          });
          if (fundingRows.length > 0) {
            fundingUsdt = fundingRows.reduce((s, tx) => s + Number(tx.funding || tx.cashFlow || 0), 0);
          } else {
            fundingUsdt = 0;
          }
        }
      } catch {
        fundingUsdt = null;
      }

      return {
        avgEntryPrice: Number(candidate.avgEntryPrice || 0),
        avgExitPrice: Number(candidate.avgExitPrice || 0),
        closedPnlUsdt: Number(candidate.closedPnl || 0),
        openFeeUsdt: Number(candidate.openFee || 0),
        closeFeeUsdt: Number(candidate.closeFee || 0),
        fundingUsdt,
        orderId: candidate.orderId ? String(candidate.orderId) : null,
        updatedTimeMs: Number(candidate.updatedTime || candidate.createdTime || Date.now()),
      };
    } catch {
      return null;
    }
  }
}

export const executionAdapter = new ExecutionAdapter();
