export async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

export interface PqKey { alg: string; publicKey: string; fingerprint: string }
export interface Meta {
  brand: string;
  quote: { mint: string; symbol: string };
  creatorFeeBps: number;
  /** For coins launched now: seconds per payout round, and the share of the vault each round pays (basis points). */
  epochSeconds: number;
  emissionBps: number;
  platformToken: { mint: string; symbol: string; launchId: string | null } | null;
  demo: boolean;
  pq: { challenge: PqKey; ledger: PqKey; guardian: PqKey; vaultKem: { alg: string; fingerprint: string } };
}

/** The Bitcoin ticket, from /api/bitcoin. */
export interface Bitcoin {
  enabled: boolean;
  connected: boolean;
  height: number | null;
  previousBlock: string | null;
  needBits: number | null;
  difficulty: number | null;
  networkHashrate: number | null;
  rewardBtc: number | null;
  prize: { finder: number; miners: number; platform: number };
  closest: { address: string; bits: number; hash: string; height: number; launchId: string; at: number }[];
  blocksFound: number;
}

let metaPromise: Promise<Meta> | null = null;
export const getMeta = () => (metaPromise ??= api<Meta>('/api/meta'));

export interface Launch {
  id: string;
  mint: string | null;
  name: string;
  symbol: string;
  description: string;
  imageUrl: string;
  website: string;
  /** X (Twitter) handle without the @ */
  twitter: string;
  quoteMint: string;
  /** The asset the coin is paired with on pump.fun. */
  quote: { key: 'wbtc' | 'sol'; mint: string; symbol: string; decimals: number };
  /** The creator fee that feeds buybacks. On a SOL pair this is pump.fun's own current rate. */
  creatorFeeBps: number;
  /** 'ingot': fixed at launch. 'pump': set by pump.fun, which can change it. */
  feeSetBy: 'ingot' | 'pump';
  decimals: number;
  status: 'pending' | 'live' | 'paused' | 'failed';
  epoch: number;
  epochSeconds: number;
  epochEndsAt: number;
  emissionBps: number;
  vault: { address: string | null; balance: string; reportedAt: number | null };
  mining: { miners: number; active: number; epochWork: number; hashrate: number };
  buybacks: { count: number; quoteIn: string; tokensOut: string };
  distributed: string;
  createdAt: number;
}

export interface LaunchDetail extends Launch {
  leaderboard: { address: string; units: number; shares: number }[];
  epochs: { epoch: number; closed_at: number; total_work: number; reward: string; merkle_root: string; miners: number }[];
  recentBuybacks: { quote_in: string; tokens_out: string; tx: string; at: number }[];
}
