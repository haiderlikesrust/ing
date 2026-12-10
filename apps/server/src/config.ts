import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { b64, type SigningKey } from '../../../packages/pq/src/index.ts';
import type { PairKey } from '../../../packages/coin/src/quotes.ts';
import { looksLikeBitcoinAddress } from '../../../packages/coin/src/btc.ts';

const root = resolve(import.meta.dirname, '../../..');
const env = (k: string, d?: string) => process.env[k] ?? d;

/** The platform's own coin, shown across the site. Unset means the site shows no platform token. */
function platformToken(): { mint: string; symbol: string } | null {
  const mint = env('PLATFORM_TOKEN_MINT', '')!.trim();
  if (!mint) return null;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
    console.warn('[config] PLATFORM_TOKEN_MINT is not a Solana address; no platform token will be shown');
    return null;
  }
  const symbol = env('PLATFORM_TOKEN_SYMBOL', 'INGOT')!.trim().replace(/^\$/, '').slice(0, 12) || 'INGOT';
  return { mint, symbol };
}

/** Which pairs creators may pick, in the order the form shows them. PAIRS=wbtc turns SOL off. */
function pairs(): PairKey[] {
  const wanted = env('PAIRS', 'sol,wbtc')!.toLowerCase().split(',').map((s) => s.trim());
  const known = wanted.filter((p): p is PairKey => p === 'sol' || p === 'wbtc');
  return known.length ? [...new Set(known)] : ['wbtc'];
}

/** How a Bitcoin block reward would be shared, in percent: the finder, that coin's miners in the same round, Ingot. */
function prizeSplit(): { finder: number; miners: number; platform: number } {
  const [finder, miners, platform] = env('BTC_PRIZE_SPLIT', '50,40,10')!.split(',').map((n) => Number(n.trim()));
  if ([finder, miners, platform].every((n) => Number.isFinite(n) && n >= 0) && finder + miners + platform === 100) return { finder, miners, platform };
  console.warn('[config] BTC_PRIZE_SPLIT must be three percentages adding up to 100; using 50,40,10');
  return { finder: 50, miners: 40, platform: 10 };
}

/** The Bitcoin lottery ticket: off until a payout address is set. */
function bitcoin() {
  const address = env('BTC_PAYOUT_ADDRESS', '')!.trim();
  if (address && !looksLikeBitcoinAddress(address)) {
    console.warn('[config] BTC_PAYOUT_ADDRESS is not a mainnet Bitcoin address; the Bitcoin ticket stays off');
    return { address: '', pool: '', worker: '', prize: prizeSplit() };
  }
  return { address, pool: env('BTC_POOL', 'public-pool.io:21496')!.trim(), worker: env('BTC_WORKER', 'ingot')!.trim().replace(/[^\w-]/g, ''), prize: prizeSplit() };
}

export const config = {
  root,
  port: Number(env('PORT', '8787')),
  dbPath: resolve(root, env('DB_PATH', 'data/ingot.db')!),
  secretsDir: resolve(root, env('SECRETS_DIR', 'secrets')!),
  publicKeysPath: resolve(root, 'config/public-keys.json'),
  webDist: resolve(root, 'apps/web/dist'),
  rpcUrl: env('RPC_URL', 'https://api.mainnet-beta.solana.com')!,
  /** Public origin of this deployment; coin metadata URIs point here. */
  publicUrl: env('PUBLIC_URL', 'http://localhost:8787')!.replace(/\/$/, ''),
  /** Wrapped BTC (Portal) on Solana — the quote asset every launch is paired against. */
  quoteMint: env('QUOTE_MINT', '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh')!,
  quoteSymbol: 'WBTC',
  pairs: pairs(),
  platformToken: platformToken(),
  /** 1% creator fee on every trade of a WBTC-paired coin, routed to buybacks. SOL pairs get pump.fun's own rate. */
  creatorFeeBps: Number(env('CREATOR_FEE_BPS', '100')),
  /** A payout round. Each minute a share of the vault is split between that minute's miners. */
  epochSeconds: Math.max(15, Number(env('EPOCH_SECONDS', '60'))),
  emissionBps: Number(env('EMISSION_BPS', '200')), // 2% of the vault's free balance per round
  /** Seconds a browser keeps one challenge before asking for a new one. */
  challengeTtl: 300,
  /** Aim for one share every ~8 s per miner; difficulty is per challenge. */
  targetShareSeconds: 8,
  minBits: 14,
  maxBits: 44,
  startBits: 16,
  maxChallengesPerIpPerMinute: 30,
  /** Jupiter's swap API, for a first buy on a WBTC pair paid in SOL. A key is optional (it only lifts the rate limit). */
  jupiterUrl: env('JUPITER_URL', 'https://api.jup.ag/swap/v2')!.replace(/\/$/, ''),
  jupiterApiKey: env('JUPITER_API_KEY', '')!.trim(),
  swapSlippageBps: Math.min(1000, Math.max(10, Number(env('SWAP_SLIPPAGE_BPS', '100')))),
  /** Address lookup tables that shorten the launch transaction enough for create + a WBTC first buy to fit. */
  lookupTables: env('LOOKUP_TABLES', 'EE4aX7ixSRDsLkqHafgV6NqDXRXuojVH1FQQUTEeADRS,FfPLBDxBmXsjBpWTs5xCYuM1nPHeqJELvhX378yc6bHV')!.split(',').map((s) => s.trim()).filter(Boolean),
  bitcoin: bitcoin(),
  /**
   * Launches left out of the public list and the site's totals, by id or mint. They keep working:
   * their page still opens by its link, and buybacks, mining and payouts carry on.
   */
  hiddenLaunches: new Set(env('HIDDEN_LAUNCHES', 'ingot-pxpa,ingot-andk')!.split(',').map((s) => s.trim()).filter(Boolean)),
  demo: env('DEMO', '0') === '1',
  trustProxy: env('TRUST_PROXY', '0') === '1',
};

interface KeyFile {
  [name: string]: { alg: SigningKey['alg']; publicKey: string; secretKey: string };
}

/** A key file, or the same JSON base64-encoded in an environment variable (how a container gets it). */
function readKeyFile(file: string, envName: string): KeyFile {
  const inline = process.env[envName];
  if (inline) {
    try {
      return JSON.parse(Buffer.from(inline, 'base64').toString('utf8'));
    } catch {
      throw new Error(`${envName} is not base64-encoded JSON`);
    }
  }
  if (!existsSync(file)) throw new Error(`Missing ${file} (and ${envName} is not set). Run: npm run keygen`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function loadKey(file: string, envName: string, name: string): SigningKey {
  const k = readKeyFile(file, envName)[name];
  if (!k) throw new Error(`Key "${name}" not found in ${file}`);
  return { alg: k.alg, publicKey: b64.dec(k.publicKey), secretKey: b64.dec(k.secretKey) };
}

export function loadOracleKeys() {
  const file = resolve(config.secretsDir, 'oracle.json');
  return {
    /** Fast key for high-volume mining challenges. */
    challenge: loadKey(file, 'ORACLE_KEYS_B64', 'challenge'),
    /** Strongest parameter set for the ledger and vault release approvals. */
    ledger: loadKey(file, 'ORACLE_KEYS_B64', 'ledger'),
  };
}

export interface PublicKeys {
  challenge: { alg: string; publicKey: string; fingerprint: string };
  ledger: { alg: string; publicKey: string; fingerprint: string };
  guardian: { alg: string; publicKey: string; fingerprint: string };
  vaultKem: { alg: string; publicKey: string; fingerprint: string };
}

export function loadPublicKeys(): PublicKeys {
  if (!existsSync(config.publicKeysPath)) throw new Error(`Missing ${config.publicKeysPath}. Run: npm run keygen`);
  return JSON.parse(readFileSync(config.publicKeysPath, 'utf8'));
}
