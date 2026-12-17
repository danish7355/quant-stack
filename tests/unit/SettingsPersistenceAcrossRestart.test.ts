import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  AutoTrader,
  buildFirestoreSettingsPayload,
  CREDENTIAL_FIELDS,
} from '../../server/services/AutoTrader.js';

describe('Settings & API Key Persistence Across Server Restarts', () => {
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ['COINSWITCH_API_KEY', 'COINSWITCH_API_SECRET', 'BINANCE_API_KEY', 'BINANCE_API_SECRET']) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(originalEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  describe('buildFirestoreSettingsPayload', () => {
    it('strips empty and whitespace-only credential fields so Firestore merge never erases saved API keys', () => {
      const payload = buildFirestoreSettingsPayload({
        exchangeProvider: 'COINSWITCH',
        tradingMode: 'PAPER',
        timeframe: '15m',
        leverage: 5,
        autoTradeEnabled: false,
        deletedStrategies: [],
        coinswitchApiKey: '',
        coinswitchApiSecret: '   ',
        binanceApiKey: '',
        binanceApiSecret: '',
        coindcxApiKey: '',
        coindcxApiSecret: '',
        telegramBotToken: '',
        telegramChatId: '  ',
        githubPat: '',
        undefinedField: undefined,
      });

      expect(payload.exchangeProvider).toBe('COINSWITCH');
      expect(payload.tradingMode).toBe('PAPER');
      expect(payload.timeframe).toBe('15m');
      expect(payload.leverage).toBe(5);
      expect(payload.autoTradeEnabled).toBe(false);
      expect(payload.deletedStrategies).toEqual([]);
      expect('undefinedField' in payload).toBe(false);

      for (const credKey of CREDENTIAL_FIELDS) {
        expect(credKey in payload).toBe(false);
      }
    });

    it('preserves non-empty credential fields when persisting to Firestore', () => {
      const payload = buildFirestoreSettingsPayload({
        exchangeProvider: 'COINSWITCH',
        coinswitchApiKey: 'test-cs-key-1234',
        coinswitchApiSecret: 'test-cs-secret-5678',
        binanceApiKey: '',
      });

      expect(payload.coinswitchApiKey).toBe('test-cs-key-1234');
      expect(payload.coinswitchApiSecret).toBe('test-cs-secret-5678');
      expect('binanceApiKey' in payload).toBe(false);
    });

    it('allows empty credential strings only for explicitly cleared keys', () => {
      const payload = buildFirestoreSettingsPayload(
        {
          coinswitchApiKey: '',
          coinswitchApiSecret: '',
          binanceApiKey: '',
        },
        new Set(['coinswitchApiKey', 'coinswitchApiSecret'])
      );

      expect(payload.coinswitchApiKey).toBe('');
      expect(payload.coinswitchApiSecret).toBe('');
      expect('binanceApiKey' in payload).toBe(false);
    });
  });

  describe('AutoTrader settings & credential lifecycle', () => {
    it('preserves saved API keys when subsequent settings updates send blank credential strings', async () => {
      const trader = new AutoTrader();
      await trader.waitUntilSettingsLoaded();

      await trader.saveSettings({
        exchangeProvider: 'COINSWITCH',
        tradingMode: 'PAPER',
        timeframe: '5m',
        coinswitchApiKey: 'sample-cs-pub-key',
        coinswitchApiSecret: 'sample-cs-priv-key',
        telegramBotToken: 'sample-tg-token',
        __immediateSave: true,
      } as any);

      // Simulate a subsequent UI save where credential inputs are empty strings
      const updated = await trader.saveSettings({
        leverage: 10,
        coinswitchApiKey: '',
        coinswitchApiSecret: '   ',
        telegramBotToken: '',
      });

      expect(updated.exchangeProvider).toBe('COINSWITCH');
      expect(updated.timeframe).toBe('5m');
      expect(updated.leverage).toBe(10);
      expect(updated.coinswitchApiKey).toBe('sample-cs-pub-key');
      expect(updated.coinswitchApiSecret).toBe('sample-cs-priv-key');
      expect(updated.telegramBotToken).toBe('sample-tg-token');
      expect('__immediateSave' in updated).toBe(false);
      expect('forceClearCredentials' in updated).toBe(false);
      trader.stopLoop();
    });

    it('clears only the target provider credentials on clearProviderCredentials and downgrades LIVE to PAPER', async () => {
      const trader = new AutoTrader();
      await trader.waitUntilSettingsLoaded();

      await trader.saveSettings({
        exchangeProvider: 'COINSWITCH',
        tradingMode: 'LIVE',
        coinswitchApiKey: 'sample-cs-key',
        coinswitchApiSecret: 'sample-cs-secret',
        binanceApiKey: 'sample-bn-key',
        binanceApiSecret: 'sample-bn-secret',
      });

      const afterClear = await trader.clearProviderCredentials('COINSWITCH');

      expect(afterClear.coinswitchApiKey).toBe('');
      expect(afterClear.coinswitchApiSecret).toBe('');
      expect(afterClear.tradingMode).toBe('PAPER');
      expect(afterClear.binanceApiKey).toBe('sample-bn-key');
      expect(afterClear.binanceApiSecret).toBe('sample-bn-secret');
      trader.stopLoop();
    });

    it('hydrates unset credentials from environment variables without overwriting stored values', async () => {
      process.env.COINSWITCH_API_KEY = 'env-cs-key';
      process.env.COINSWITCH_API_SECRET = 'env-cs-secret';

      const trader = new AutoTrader();
      await trader.waitUntilSettingsLoaded();

      const emptyTarget: Record<string, any> = { coinswitchApiKey: '', coinswitchApiSecret: '' };
      (trader as any).applyEnvCredentialFallbacks(emptyTarget);
      expect(emptyTarget.coinswitchApiKey).toBe('env-cs-key');
      expect(emptyTarget.coinswitchApiSecret).toBe('env-cs-secret');

      // Explicit saved value must take precedence over env fallback
      const existingTarget: Record<string, any> = { coinswitchApiKey: 'user-saved-cs-key', coinswitchApiSecret: '' };
      (trader as any).applyEnvCredentialFallbacks(existingTarget);
      expect(existingTarget.coinswitchApiKey).toBe('user-saved-cs-key');
      expect(existingTarget.coinswitchApiSecret).toBe('env-cs-secret');
      trader.stopLoop();
    });
  });
});
