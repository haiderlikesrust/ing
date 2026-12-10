// The assets a coin can be paired with on pump.fun, shared by the server, the keeper and the site.
//
// WBTC is admitted through pump.fun's quote control, which lets a coin set its own creator fee: 1%.
// SOL is pump.fun's native pair. There the program ignores a requested rate and pays the creator
// pump.fun's own schedule rate, so a SOL coin's buyback fee is whatever pump.fun currently charges.

export type PairKey = 'wbtc' | 'sol';

/** Wrapped SOL. A SOL curve stores the zero key (1111…) as its quote; every SDK call takes this mint for SOL. */
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const DEFAULT_WBTC_MINT = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh';

export interface Quote {
  key: PairKey;
  mint: string;
  symbol: string;
  decimals: number;
}

export const isSolMint = (mint: string | null | undefined) => mint === SOL_MINT || mint === '11111111111111111111111111111111';

/** What a launch's stored quote mint means. Anything that is not SOL is the WBTC pair. */
export function quoteOf(mint: string | null | undefined): Quote {
  return isSolMint(mint)
    ? { key: 'sol', mint: SOL_MINT, symbol: 'SOL', decimals: 9 }
    : { key: 'wbtc', mint: mint || DEFAULT_WBTC_MINT, symbol: 'WBTC', decimals: 8 };
}

/** "1%", "0.3%", "0.05%" */
export const feePercent = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;
