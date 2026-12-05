import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { ExecutionAdapter } from '../../server/services/ExecutionAdapter.js';

describe('CoinSwitch PRO Futures Execution & Ed25519 Signing', () => {
  let adapter: ExecutionAdapter;

  beforeEach(() => {
    adapter = new ExecutionAdapter();
  });

  it('produces a cryptographically valid Ed25519 signature for a 64-char hex seed key', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pkcs8Der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
    // Last 32 bytes of Ed25519 PKCS#8 DER are the raw 32-byte seed
    const rawSeedHex = pkcs8Der.subarray(pkcs8Der.length - 32).toString('hex');
    expect(rawSeedHex).toHaveLength(64);

    const epoch = '1730000000000';
    const pathWithQuery = '/trade/api/v2/futures/positions?exchange=EXCHANGE_2';
    const { signature, epoch: returnedEpoch } = adapter.signCoinSwitchRequest(
      'GET',
      pathWithQuery,
      rawSeedHex,
      epoch
    );

    expect(returnedEpoch).toBe(epoch);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);

    const expectedMessage = `GET${pathWithQuery}${epoch}`;
    const verified = crypto.verify(
      null,
      Buffer.from(expectedMessage, 'utf8'),
      publicKey,
      Buffer.from(signature, 'hex')
    );
    expect(verified).toBe(true);
  });

  it('supports 128-char hex (seed+pubkey) keys and unquotes URL-encoded query strings per CoinSwitch v2 spec', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pkcs8Der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
    const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
    const seedHex = pkcs8Der.subarray(pkcs8Der.length - 32).toString('hex');
    const pubHex = spkiDer.subarray(spkiDer.length - 32).toString('hex');
    const combined128Hex = seedHex + pubHex;
    expect(combined128Hex).toHaveLength(128);

    const epoch = '1730000001234';
    const encodedPath = '/trade/api/v2/futures/orders/open?exchange=EXCHANGE_2&symbol=BTC%2FUSDT';
    const { signature } = adapter.signCoinSwitchRequest('GET', encodedPath, combined128Hex, epoch);

    const decodedMessage = `GET/trade/api/v2/futures/orders/open?exchange=EXCHANGE_2&symbol=BTC/USDT${epoch}`;
    const verified = crypto.verify(
      null,
      Buffer.from(decodedMessage, 'utf8'),
      publicKey,
      Buffer.from(signature, 'hex')
    );
    expect(verified).toBe(true);
  });

  it('rejects malformed non-hex CoinSwitch secret keys without echoing the secret', () => {
    const bogusSecret = 'NOT_A_VALID_HEX_SECRET_VALUE_12345';
    expect(() =>
      adapter.signCoinSwitchRequest('GET', '/trade/api/v2/validate/keys', bogusSecret, '1730000000000')
    ).toThrow(/Invalid CoinSwitch Secret Key format/);

    try {
      adapter.signCoinSwitchRequest('GET', '/trade/api/v2/validate/keys', bogusSecret, '1730000000000');
    } catch (err: any) {
      expect(String(err.message)).not.toContain(bogusSecret);
    }
  });

  it('normalizes symbols cleanly for CoinSwitch PRO futures', () => {
    expect(adapter.toCoinSwitchSymbol('B-BTC_USDT')).toBe('BTCUSDT');
    expect(adapter.toCoinSwitchSymbol('eth_usdt')).toBe('ETHUSDT');
    expect(adapter.toCoinSwitchSymbol('SOL/USDT:USDT')).toBe('SOLUSDT');
    expect(adapter.toCoinSwitchSymbol('XRP')).toBe('XRPUSDT');
  });

  it('supports ₹ INR Paper Mode order simulation and credential clearing under COINSWITCH provider', async () => {
    adapter.setExchangeProvider('COINSWITCH');
    adapter.setCoinSwitchMode(false, 'sample_pub_key', 'a'.repeat(64));

    expect(adapter.getExchangeProvider()).toBe('COINSWITCH');
    expect(adapter.getIsLive()).toBe(false);
    expect(adapter.isInrProvider()).toBe(true);
    expect(adapter.isInrMarginActive()).toBe(true);

    const openOrder = await adapter.createMarketOrder('BTCUSDT', 'buy', 0.01, 10, 'cs-paper-1', 65000);
    expect(openOrder.status).toBe('filled');
    expect(openOrder.is_simulation).toBe(true);
    expect(openOrder.filled).toBeGreaterThan(0);
    expect(openOrder.margin_inr).toBeGreaterThan(0);

    const closeOrder = await adapter.closeMarketPosition('BTCUSDT', 'sell', openOrder.filled);
    expect(closeOrder.status).toBe('closed');
    expect(closeOrder.is_simulation).toBe(true);

    adapter.clearCredentials('COINSWITCH');
    expect(adapter.getIsLive()).toBe(false);
    expect(adapter.isValidCoinSwitchCredentials).toBe(true);
    expect(adapter.coinswitchCredentialError).toBeNull();
  });

  it('blocks live CoinSwitch futures orders cleanly when Futures wallet is ₹0 and funds are only in Spot', async () => {
    adapter.setExchangeProvider('COINSWITCH');
    adapter.setCoinSwitchMode(false, 'sample_pub_key', 'a'.repeat(64));
    // Simulate live mode with ₹0 in Futures and ₹2,000.33 in Spot
    (adapter as any).isLive = true;
    adapter.setLastLiveBalanceForTest({
      walletBalance: 2000.33,
      availableBalance: 0,
      inrBalance: 2000.33,
      futuresInr: 0,
      futuresUsdt: 0,
      spotInr: 2000.33,
      spotInrAvailable: 2000.33,
      spotInrBlocked: 0,
      spotUsdt: 0,
      usdtEquivalent: 19.02
    });

    expect(adapter.getAvailableFuturesMarginInr()).toBe(0);
    await expect(
      adapter.createMarketOrder('SUIUSDT', 'sell', 10, 5, 'cs-live-zero-fut')
    ).rejects.toThrow(/INSUFFICIENT_BALANCE:.*Futures Wallet has ₹0\.00.*Transfer INR → Cross Futures/);
    expect(adapter.lastInsufficientBalanceReason).toContain('Transfer INR → Cross Futures');
  });

  it('auto-detects CoinSwitch DMA Unified Cross INR balance and executes transfers and v5 market orders', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const pkcs8Der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
    const rawSeedHex = pkcs8Der.subarray(pkcs8Der.length - 32).toString('hex');

    adapter.setExchangeProvider('COINSWITCH');
    adapter.setCoinSwitchMode(false, 'sample_pub_key', rawSeedHex);
    (adapter as any).isLive = true;

    const calls: Array<{ host: string; method: string; endpoint: string; body?: any }> = [];
    (adapter as any).sendCoinSwitchSignedRequest = async (
      method: string,
      endpoint: string,
      _query?: any,
      body?: any,
      _k?: string,
      _s?: string,
      host: string = 'coinswitch.co'
    ) => {
      calls.push({ host, method, endpoint, body });
      if (endpoint === '/trade/api/v2/validate/keys') return { status: 200, body: { message: 'Valid' } };
      if (endpoint === '/trade/api/v2/futures/wallet_balance') {
        return { status: 200, body: { data: { base_asset_balances: [{ base_asset: 'USDT', balances: { total_balance: '0', total_available_balance: '0' } }] } } };
      }
      if (endpoint === '/trade/api/v2/user/portfolio') {
        return { status: 200, body: { data: [{ currency: 'INR', main_balance: '100.13', blocked_balance_order: '1969' }] } };
      }
      if (endpoint === '/dma/api/v1/account/wallet-balance') {
        return {
          status: 200,
          body: {
            data: {
              usdt_inr_rate: '94',
              balance_detail: {
                list: [{ totalEquityInr: '1500.50', totalAvailableBalanceInr: '1500.50', totalWalletBalanceInr: '1500.50' }]
              }
            }
          }
        };
      }
      if (endpoint === '/dma/api/v1/funds/transfer') {
        return {
          status: 200,
          body: { retCode: 0, retMsg: 'OK', result: { amount: body.amount, direction: body.direction, txn_id: 'txn-123', client_txn_id: body.client_txn_id } }
        };
      }
      if (endpoint === '/v5/position/set-leverage') {
        return { status: 200, body: { retCode: 0, retMsg: 'OK', result: {} } };
      }
      if (endpoint === '/v5/order/create') {
        // First call simulates hedge mode rejection -> triggers automatic retry with positionIdx: 2 for Sell
        if (body.positionIdx === 0) {
          return { status: 200, body: { retCode: 10001, retMsg: 'position idx not match position mode' } };
        }
        return { status: 200, body: { retCode: 0, retMsg: 'OK', result: { orderId: 'dma-ord-999' } } };
      }
      return { status: 200, body: {} };
    };

    const transferRes = await adapter.transferCoinSwitchDmaFunds('IN', 1500.5, 'INR');
    expect(transferRes.success).toBe(true);
    expect(transferRes.txnId).toBe('txn-123');
    expect(adapter.getCoinSwitchActiveSurface()).toBe('DMA');
    expect(adapter.getAvailableFuturesMarginInr()).toBe(1500.5);
    expect(adapter.getLastLiveBalance()?.spotInrAvailable).toBe(100.13);
    expect(adapter.getLastLiveBalance()?.spotInrBlocked).toBe(1969);

    const orderRes = await adapter.createMarketOrder('SUIUSDT', 'sell', 10, 5, 'cs-dma-test-1');
    expect(orderRes.orderId).toBe('dma-ord-999');
    expect(orderRes.surface).toBe('DMA');
    const createCalls = calls.filter(c => c.endpoint === '/v5/order/create');
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0].body.positionIdx).toBe(0);
    expect(createCalls[1].body.positionIdx).toBe(2);
  });

  it('rounds high-priced symbols like XAUTUSDT UP to qtyStep so notional strictly exceeds CoinSwitch DMA 5 USDT minimum', () => {
    adapter.setExchangeProvider('COINSWITCH');
    (adapter as any).exchangeInfoCache['XAUTUSDT'] = {
      id: 'XAUTUSDT',
      symbol: 'XAUTUSDT',
      stepSize: 0.001,
      tickSize: 0.1,
      minNotional: 5,
      limits: { amount: { min: 0.001, max: 525 }, price: { min: 0.1 }, cost: { min: 5 } }
    };

    // At $3,300/XAUT, 0.001 XAUT is only $3.30 (< $5 USDT). Must round UP to 0.002 ($6.60 >= $5 USDT).
    const safeQty = adapter.ensureCoinDcxMinQuantity('XAUTUSDT', 0.001, 3300);
    expect(safeQty).toBe(0.002);
    expect(safeQty * 3300).toBeGreaterThanOrEqual(5);

    // At $4,600/XAUT, 0.001 XAUT is $4.60 (< $5 USDT). Must also round UP to 0.002 ($9.20).
    expect(adapter.ensureCoinDcxMinQuantity('XAUTUSDT', 0.001, 4600)).toBe(0.002);
  });

  it('parses full real-time CoinSwitch DMA Cross Futures money metrics for live monitoring UI', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const pkcs8Der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
    const rawSeedHex = pkcs8Der.subarray(pkcs8Der.length - 32).toString('hex');

    adapter.setExchangeProvider('COINSWITCH');
    adapter.setCoinSwitchMode(false, 'sample_pub_key', rawSeedHex);
    (adapter as any).isLive = true;

    (adapter as any).sendCoinSwitchSignedRequest = async (_method: string, endpoint: string) => {
      if (endpoint === '/trade/api/v2/validate/keys') return { status: 200, body: { message: 'Valid' } };
      if (endpoint === '/trade/api/v2/futures/wallet_balance') {
        return { status: 200, body: { data: { base_asset_balances: [] } } };
      }
      if (endpoint === '/trade/api/v2/user/portfolio') {
        return {
          status: 200,
          body: { data: [{ currency: 'INR', main_balance: '0.14', blocked_balance_order: '1969.00' }] }
        };
      }
      if (endpoint === '/dma/api/v1/account/wallet-balance') {
        return {
          status: 200,
          body: {
            data: {
              usdt_inr_rate: '94',
              balance_detail: {
                list: [
                  {
                    totalEquity: '1.0667',
                    totalEquityInr: '100.27',
                    totalWalletBalance: '1.0483',
                    totalWalletBalanceInr: '98.54',
                    totalAvailableBalance: '0.4649',
                    totalAvailableBalanceInr: '43.70',
                    totalInitialMargin: '0.6018',
                    totalInitialMarginInr: '56.57',
                    totalMaintenanceMargin: '0.032',
                    totalMaintenanceMarginInr: '3.01',
                    totalPerpUPL: '0.0184',
                    accountIMRate: '0.5642',
                    coin: [
                      {
                        coin: 'USDT',
                        unrealisedPnl: '0.0184',
                        unrealisedPnlInr: '1.73',
                        cumRealisedPnl: '-0.0154',
                        cumRealisedPnlInr: '-1.45'
                      }
                    ]
                  }
                ]
              }
            }
          }
        };
      }
      return { status: 200, body: {} };
    };

    const live = await adapter.fetchBalance(true);
    expect(live).not.toBeNull();
    expect(live?.futuresInr).toBe(100.27);
    expect(live?.walletBalanceInr).toBe(98.54);
    expect(live?.availableBalance).toBe(43.7);
    expect(live?.usedMarginInr).toBe(56.57);
    expect(live?.maintenanceMarginInr).toBe(3.01);
    expect(live?.unrealizedPnlInr).toBe(1.73);
    expect(live?.realizedPnlInr).toBe(-1.45);
    expect(live?.marginUtilizationPct).toBe(56.42);
    expect(live?.dmaUsdtInrRate).toBe(94);
    expect(live?.spotInrAvailable).toBe(0.14);
    expect(live?.spotInrBlocked).toBe(1969);
    expect(live?.activeSurface).toBe('DMA');
    expect(adapter.getUsdtToInrRate()).toBe(94);
  });

  it('surfaces explicit wallet rejection error instead of bogus ₹0.00 when validate/keys passes but all balance endpoints fail', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const pkcs8Der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
    const rawSeedHex = pkcs8Der.subarray(pkcs8Der.length - 32).toString('hex');

    adapter.setExchangeProvider('COINSWITCH');
    adapter.setCoinSwitchMode(false, 'sample_pub_key', rawSeedHex);

    (adapter as any).sendCoinSwitchSignedRequest = async (_method: string, endpoint: string) => {
      if (endpoint === '/trade/api/v2/validate/keys') return { status: 200, body: { message: 'Valid Access' } };
      if (endpoint === '/trade/api/v2/futures/wallet_balance') return { status: 401, body: { message: 'Invalid access' } };
      if (endpoint === '/trade/api/v2/user/portfolio') {
        return { status: 401, body: { message: 'Api Key and Secret Keys are not Valid or Expired. Please generate new Keys' } };
      }
      if (endpoint === '/dma/api/v1/account/wallet-balance') {
        return { status: 404, body: { message: 'user not found or subaccount not allocated' } };
      }
      return { status: 404, body: {} };
    };

    const res = await adapter.testCoinSwitchCredentials('sample_pub_key', rawSeedHex);
    expect(res.success).toBe(false);
    expect(res.error).toContain('Portfolio: HTTP 401');
    expect(res.error).toContain('Futures: HTTP 401');
    expect(res.error).toContain('DMA Cross: HTTP 404');
    expect(res.guidance).toContain('generate a fresh Ed25519 API Key');
  });
});

