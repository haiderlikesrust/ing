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
  platformToken: { mint: string; symbol: string; launchId: string | null } | null;
  demo: boolean;
  pq: { challenge: PqKey; ledger: PqKey; guardian: PqKey; vaultKem: { alg: string; fingerprint: string } };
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
  creatorFeeBps: number;
  decimals: number;
  status: 'pending' | 'live' | 'paused';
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
