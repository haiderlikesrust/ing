import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const env = (k: string, d?: string) => process.env[k] ?? d;

export const config = {
  root,
  serverUrl: env('SERVER_URL', 'http://localhost:8787')!.replace(/\/$/, ''),
  rpcUrl: env('RPC_URL', 'https://api.mainnet-beta.solana.com')!,
  secretsDir: resolve(root, env('SECRETS_DIR', 'secrets')!),
  publicKeysPath: resolve(root, 'config/public-keys.json'),
  quoteMint: env('QUOTE_MINT', '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh')!,
  creatorFeeBps: Number(env('CREATOR_FEE_BPS', '100')),
  /** 1 = build and simulate every transaction, send nothing, change nothing on the server. */
  dryRun: env('DRY_RUN', '1') !== '0',
  /** How often the full round runs: confirming launches, buybacks, vault reports, rotation. */
  intervalSeconds: Number(env('KEEPER_INTERVAL_SECONDS', '300')),
  /** How often miners' payouts are checked and sent in between. Rounds close every minute. */
  payoutSeconds: Math.max(5, Number(env('PAYOUT_INTERVAL_SECONDS', '15'))),
  /** Smallest buyback on a WBTC pair, in WBTC base units (1000 = 0.00001 WBTC). */
  minBuybackQuote: BigInt(env('MIN_BUYBACK_QUOTE', '1000')!),
  /** Smallest buyback on a SOL pair, in lamports (5000000 = 0.005 SOL). */
  minBuybackLamports: BigInt(env('MIN_BUYBACK_LAMPORTS', '5000000')!),
  slippage: Number(env('BUYBACK_SLIPPAGE', '3')),
  /** Guardian refuses to co-sign any single release larger than this share of the vault. */
  maxReleaseBps: BigInt(env('MAX_RELEASE_BPS', '500')!),
  rotateHours: Number(env('VAULT_ROTATE_HOURS', '24')),
  priorityMicroLamports: Number(env('PRIORITY_MICROLAMPORTS', '50000')),
  /** Fee wallets need a little SOL for token-account rent during buys. On a SOL pair this much is never spent on buybacks. */
  feeWalletMinLamports: Number(env('FEE_WALLET_MIN_LAMPORTS', '5000000')),
  feeWalletTopUpLamports: Number(env('FEE_WALLET_TOPUP_LAMPORTS', '10000000')),
  /**
   * A launch whose create tx never lands is dropped after this long. A signed transaction can only
   * land for a minute or two (until its blockhash expires), so a quarter of an hour is ample.
   */
  pendingTimeoutHours: Number(env('PENDING_TIMEOUT_HOURS', '0.25')),
};
