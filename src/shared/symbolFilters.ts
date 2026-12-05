/**
 * Shared Symbol Universe Filters
 * Excludes stablecoins, wrapped pegs, tokenized metals/commodities, and tokenized equities/ETFs
 * whose sub-0.5% ATR causes fee-drag rejection storms (LIVE_FEE_DRAG_HIGH) and poor crypto futures edge.
 */

const STABLE_AND_WRAPPED_BASES = new Set([
  'USDC', 'FDUSD', 'TUSD', 'BUSD', 'USDP', 'DAI', 'EUR', 'AEUR', 'SUSD',
  'USTC', 'USDE', 'PYUSD', 'RLUSD', 'USD1', 'USD', 'USDT',
  'WBTC', 'WETH', 'WBETH', 'STETH', 'WSTETH', 'CBETH', 'BETH'
]);

const NON_CRYPTO_METALS_AND_EQUITIES_BASES = new Set([
  // Precious metals & commodities
  'XAG', 'XAU', 'XAUT', 'PAXG', 'SLV', 'GLD', 'USO', 'WTI', 'BRENT', 'PALL', 'PPLT',
  // Tokenized equities & leveraged ETFs
  'GOOGL', 'GOOG', 'AMZN', 'AAPL', 'TSLA', 'NVDA', 'MSFT', 'META', 'MSTR',
  'COIN', 'SOXS', 'SOXL', 'CRCL', 'HOOD', 'PLTR', 'SPY', 'QQQ', 'IWM', 'DIA',
  'NFLX', 'AMD', 'INTC', 'ORCL', 'IBM', 'JPM', 'BA', 'DIS', 'UBER', 'ARM',
  'AVGO', 'SMCI', 'GME', 'AMC', 'NVDL', 'TQQQ', 'SQQQ', 'TSLL', 'MSTU', 'MSTX',
  'BABA', 'TSM', 'SHOP', 'SQ', 'PYPL', 'V', 'MA', 'WMT', 'COST', 'KO', 'PEP'
]);

export function extractBaseAsset(symbol: string): string {
  if (!symbol) return '';
  const clean = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.endsWith('USDT') && clean.length > 4) return clean.slice(0, -4);
  if (clean.endsWith('USDC') && clean.length > 4) return clean.slice(0, -4);
  if (clean.endsWith('INR') && clean.length > 3) return clean.slice(0, -3);
  return clean;
}

export function isNonCryptoAsset(symbol: string): boolean {
  const base = extractBaseAsset(symbol);
  if (!base) return false;
  return NON_CRYPTO_METALS_AND_EQUITIES_BASES.has(base);
}

export function isStableOrWrappedAsset(symbol: string): boolean {
  if (!symbol) return false;
  const clean = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const base = extractBaseAsset(clean);
  if (STABLE_AND_WRAPPED_BASES.has(base) || STABLE_AND_WRAPPED_BASES.has(clean)) {
    return true;
  }
  if (clean.includes('STETH') || clean.includes('WBTC') || clean.includes('WETH') || clean.includes('WBETH')) {
    return true;
  }
  return false;
}

/**
 * Returns true if the symbol should be excluded from the crypto futures scan universe
 * (tokenized metals, stocks, ETFs, stablecoins, or wrapped pegs).
 */
export function isExcludedFromCryptoUniverse(symbol: string, excludeStables = true): boolean {
  if (isNonCryptoAsset(symbol)) return true;
  if (excludeStables && isStableOrWrappedAsset(symbol)) return true;
  return false;
}
