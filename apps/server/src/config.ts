import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { b64, type SigningKey } from '../../../packages/pq/src/index.ts';

const root = resolve(import.meta.dirname, '../../..');
const env = (k: string, d?: string) => process.env[k] ?? d;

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
  /** 1% creator fee on every trade, routed to buybacks. */
  creatorFeeBps: Number(env('CREATOR_FEE_BPS', '100')),
  epochSeconds: Number(env('EPOCH_SECONDS', '3600')),
  emissionBps: Number(env('EMISSION_BPS', '200')), // 2% of free vault balance per epoch
  /** Seconds a browser keeps one challenge before asking for a new one. */
  challengeTtl: 300,
  /** Aim for one share every ~8 s per miner; difficulty is per challenge. */
  targetShareSeconds: 8,
  minBits: 14,
  maxBits: 44,
  startBits: 16,
  maxChallengesPerIpPerMinute: 30,
  demo: env('DEMO', '0') === '1',
  trustProxy: env('TRUST_PROXY', '0') === '1',
};

interface KeyFile {
  [name: string]: { alg: SigningKey['alg']; publicKey: string; secretKey: string };
}

function loadKey(file: string, name: string): SigningKey {
  if (!existsSync(file)) throw new Error(`Missing ${file}. Run: npm run keygen`);
  const k = (JSON.parse(readFileSync(file, 'utf8')) as KeyFile)[name];
  if (!k) throw new Error(`Key "${name}" not found in ${file}`);
  return { alg: k.alg, publicKey: b64.dec(k.publicKey), secretKey: b64.dec(k.secretKey) };
}

export function loadOracleKeys() {
  const file = resolve(config.secretsDir, 'oracle.json');
  return {
    /** Fast key for high-volume mining challenges. */
    challenge: loadKey(file, 'challenge'),
    /** Strongest parameter set for the ledger and vault release approvals. */
    ledger: loadKey(file, 'ledger'),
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
