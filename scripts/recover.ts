// Emergency access to every wallet Ingot has made: fee wallets, vaults (current and retired) and the
// gas wallet. Run it on your own machine, never on the server.
//
//   npm run recover -- list [--balances]      every wallet, by coin
//   npm run recover -- backup                 save all sealed keys to secrets/recovery-bundle.json
//   npm run recover -- export <address> --yes print one wallet's private key (imports into Phantom)
//   npm run recover -- export --all --yes --out keys.json
//
// It needs what `npm run keygen` made (secrets/vault-kem.json, secrets/guardian.json) and
// VAULT_PASSPHRASE. Sealed keys are read from, in this order: the server (--server URL or
// RECOVERY_SERVER), secrets/recovery-bundle.json, a copy of the keeper's files in secrets/, and a
// copy of the database (--db file). Any one of them is enough.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { b64, bytesToHex, randomBytes, sha3Hex, sign, unseal, utf8ToBytes, type SealedBox, type SigningKey } from '../packages/pq/src/index.ts';
import { unwrapWithPassphrase } from '../packages/pq/src/passphrase.ts';

const root = resolve(import.meta.dirname, '..');
const secretsDir = resolve(root, process.env.SECRETS_DIR ?? 'secrets');
const bundlePath = resolve(secretsDir, 'recovery-bundle.json');

interface Wallet {
  role: 'fee' | 'vault' | 'gas';
  address: string;
  launchId: string | null;
  symbol: string | null;
  name: string | null;
  mint: string | null;
  current: boolean;
  at: number;
  sealed: SealedBox;
}

// ------------------------------------------------------------------ arguments

const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const positional = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !['--server', '--db', '--out'].includes(all[i - 1]));

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// ------------------------------------------------------------------ where sealed keys come from

async function fromServer(url: string): Promise<Wallet[]> {
  const g = readJson(resolve(secretsDir, 'guardian.json')).guardian;
  const guardian: SigningKey = { alg: g.alg, publicKey: b64.dec(g.publicKey), secretKey: b64.dec(g.secretKey) };
  const path = '/api/keeper/recovery';
  const auth = sign(guardian, 'keeper-request', { method: 'GET', path, bodyHash: sha3Hex(''), ts: Date.now(), nonce: bytesToHex(randomBytes(16)) });
  const res = await fetch(url.replace(/\/$/, '') + path, {
    headers: { 'x-ingot-auth': b64.enc(utf8ToBytes(JSON.stringify(auth))) },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  return (await res.json()).wallets;
}

function fromBundle(): Wallet[] {
  return existsSync(bundlePath) ? readJson(bundlePath).wallets : [];
}

/** A copy of the keeper's own files: secrets/gas-wallet.sealed.json and secrets/vaults/<launch>.json. */
function fromKeeperFiles(): Wallet[] {
  const out: Wallet[] = [];
  const blank = { symbol: null, name: null, mint: null };
  const gasPath = resolve(secretsDir, 'gas-wallet.sealed.json');
  if (existsSync(gasPath)) {
    const g = readJson(gasPath);
    out.push({ role: 'gas', address: g.address, launchId: null, ...blank, current: true, at: 0, sealed: g.sealed });
  }
  const vaultsDir = resolve(secretsDir, 'vaults');
  if (existsSync(vaultsDir)) {
    for (const file of readdirSync(vaultsDir).filter((f) => f.endsWith('.json'))) {
      const launchId = file.replace(/\.json$/, '');
      const v = readJson(resolve(vaultsDir, file));
      if (v.current) out.push({ role: 'vault', address: v.current.address, launchId, ...blank, current: true, at: v.current.createdAt, sealed: v.current.sealed });
      for (const r of v.retired ?? []) out.push({ role: 'vault', address: r.address, launchId, ...blank, current: false, at: r.createdAt, sealed: r.sealed });
    }
  }
  return out;
}

/** A copy of the server's database file. */
function fromDatabase(file: string): Wallet[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const launches = db.prepare('SELECT * FROM launches').all() as any[];
    const byId = new Map(launches.map((l) => [l.id, l]));
    const coin = (id: string | null) => {
      const l = id ? byId.get(id) : null;
      return { launchId: id, symbol: l?.symbol ?? null, name: l?.name ?? null, mint: l?.mint ?? null };
    };
    const out: Wallet[] = launches
      .filter((l) => l.fee_wallet && l.fee_wallet_sealed)
      .map((l) => ({ role: 'fee' as const, address: l.fee_wallet, ...coin(l.id), current: true, at: l.created_at, sealed: JSON.parse(l.fee_wallet_sealed) }));
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sealed_keys'").get();
    if (hasTable) {
      for (const k of db.prepare('SELECT * FROM sealed_keys ORDER BY at').all() as any[]) {
        out.push({ role: k.role, address: k.address, ...coin(k.launch_id), current: k.role === 'gas' || byId.get(k.launch_id)?.vault_address === k.address, at: k.at, sealed: JSON.parse(k.sealed) });
      }
    }
    return out;
  } finally {
    db.close();
  }
}

async function gather(): Promise<Wallet[]> {
  const found = new Map<string, Wallet>();
  const add = (source: string, wallets: Wallet[]) => {
    let fresh = 0;
    for (const w of wallets) {
      const had = found.get(w.address);
      if (!had) fresh++;
      // Earlier sources know the coin's name and whether the vault is the current one; keep what they said.
      found.set(w.address, had ? { ...w, ...had, symbol: had.symbol ?? w.symbol, name: had.name ?? w.name, mint: had.mint ?? w.mint } : w);
    }
    console.error(`  ${source}: ${wallets.length} sealed keys${fresh < wallets.length ? ` (${fresh} new)` : ''}`);
  };

  console.error('Reading sealed keys');
  const server = option('server') ?? process.env.RECOVERY_SERVER;
  if (server && !flag('offline')) {
    try {
      add(`server ${server}`, await fromServer(server));
    } catch (e: any) {
      console.error(`  server ${server}: not available (${e.message})`);
    }
  }
  add('recovery bundle', fromBundle());
  add('keeper files in secrets/', fromKeeperFiles());
  const dbFile = option('db');
  if (dbFile) add(`database ${dbFile}`, fromDatabase(resolve(dbFile)));

  const all = [...found.values()];
  if (!all.length) fail('\nNo sealed keys found. Pass --server https://your-site, or put a recovery bundle or a copy of the keeper volume in secrets/.');
  const order = { gas: 0, fee: 1, vault: 2 };
  return all.sort((a, b) => (a.launchId ?? '').localeCompare(b.launchId ?? '') || order[a.role] - order[b.role] || b.at - a.at);
}

// ------------------------------------------------------------------ opening a sealed key

function unlockVaultKey(): Uint8Array {
  const passphrase = process.env.VAULT_PASSPHRASE;
  if (!passphrase) fail('VAULT_PASSPHRASE is not set. Put it in .env or set it for this command.');
  const path = resolve(secretsDir, 'vault-kem.json');
  if (!existsSync(path)) fail(`Missing ${path}. This is the vault key that npm run keygen made; restore it from your backup.`);
  try {
    return unwrapWithPassphrase(readJson(path).secretKey, passphrase);
  } catch {
    fail('The passphrase does not open secrets/vault-kem.json.');
  }
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

/** The wallet's private key in the form Phantom and Solflare import. Throws if the box holds a different wallet. */
function open(kemSecret: Uint8Array, w: Wallet): string {
  const secret = unseal(kemSecret, w.sealed);
  try {
    const address = Keypair.fromSecretKey(secret).publicKey.toBase58();
    if (address !== w.address) throw new Error(`the sealed key is for ${address}, not ${w.address}`);
    return base58(secret);
  } finally {
    secret.fill(0);
  }
}

// ------------------------------------------------------------------ commands

const label = (w: Wallet) => (w.role === 'gas' ? 'gas wallet (all coins)' : `${w.symbol ?? w.launchId ?? 'unknown coin'} · ${w.role === 'fee' ? 'fee wallet' : w.current ? 'vault' : 'retired vault'}`);

async function balances(connection: Connection, w: Wallet): Promise<string> {
  const owner = new PublicKey(w.address);
  const parts = [`${(await connection.getBalance(owner)) / 1e9} SOL`];
  for (const programId of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
    const { value } = await connection.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(programId) });
    for (const acc of value) {
      const info = acc.account.data.parsed.info;
      if (info.tokenAmount.amount !== '0') parts.push(`${info.tokenAmount.uiAmountString} of ${info.mint === w.mint ? (w.symbol ?? 'the coin') : info.mint}`);
    }
  }
  return parts.join(', ');
}

async function list() {
  const wallets = await gather();
  const kemSecret = process.env.VAULT_PASSPHRASE && existsSync(resolve(secretsDir, 'vault-kem.json')) ? unlockVaultKey() : null;
  const connection = flag('balances') ? new Connection(process.env.RPC_URL ?? 'https://api.mainnet-beta.solana.com', 'confirmed') : null;
  console.log('');
  let unopened = 0;
  for (const w of wallets) {
    let status = 'not checked';
    if (kemSecret) {
      try {
        open(kemSecret, w);
        status = 'opens';
      } catch (e: any) {
        status = `DOES NOT OPEN (${e.message})`;
        unopened++;
      }
    }
    let line = `${label(w).padEnd(34)} ${w.address}  ${status}`;
    if (connection) {
      try {
        line += `  ${await balances(connection, w)}`;
      } catch (e: any) {
        line += `  balance unavailable (${e.message})`;
      }
    }
    console.log(line);
  }
  kemSecret?.fill(0);
  console.log(`\n${wallets.length} wallets.` + (kemSecret ? (unopened ? ` ${unopened} do not open with this vault key.` : ' Every one opens with your vault key.') : ' Set VAULT_PASSPHRASE to check that each one opens.'));
  if (unopened) process.exit(1);
}

async function backup() {
  const wallets = await gather();
  mkdirSync(secretsDir, { recursive: true });
  writeFileSync(bundlePath, JSON.stringify({ savedAt: new Date().toISOString(), wallets }, null, 2), { mode: 0o600 });
  console.log(`\nSaved ${wallets.length} sealed keys to ${bundlePath}`);
  console.log('Keep it with secrets/vault-kem.json and your passphrase. Together they open every wallet, with no server needed.');
}

async function exportKeys() {
  const all = flag('all');
  const address = positional[0];
  if (!all && !address) fail('Say which wallet: npm run recover -- export <address> --yes   (or --all)');
  if (!flag('yes'))
    fail('This prints private keys. Anyone who sees one can empty that wallet.\nRun it on your own machine, with nobody watching the screen, and add --yes to go ahead.');
  const wallets = await gather();
  const chosen = all ? wallets : wallets.filter((w) => w.address === address);
  if (!chosen.length) fail(`\nNo sealed key for ${address}. Run: npm run recover -- list`);
  const kemSecret = unlockVaultKey();
  const rows: { wallet: string; address: string; privateKey: string }[] = [];
  let failed = 0;
  for (const w of chosen) {
    try {
      rows.push({ wallet: label(w), address: w.address, privateKey: open(kemSecret, w) });
    } catch (e: any) {
      failed++;
      console.error(`${label(w)} ${w.address}: cannot open (${e.message})`);
    }
  }
  kemSecret.fill(0);
  const out = option('out');
  if (out) {
    writeFileSync(resolve(out), JSON.stringify(rows, null, 2), { mode: 0o600 });
    console.log(`\nWrote ${rows.length} private keys to ${resolve(out)}. Delete the file once the funds are moved.`);
  } else {
    console.log('');
    for (const r of rows) console.log(`${r.wallet}\n  address      ${r.address}\n  private key  ${r.privateKey}\n`);
    console.log('In Phantom: Add / Connect Wallet → Import Private Key, then paste the key.');
  }
  if (failed) process.exit(1);
}

const commands: Record<string, () => Promise<void>> = { list, backup, export: exportKeys };
if (!command || !commands[command]) {
  fail(
    [
      'Emergency access to every Ingot wallet.',
      '',
      '  npm run recover -- list [--balances]        every wallet, and whether your vault key opens it',
      '  npm run recover -- backup                   save all sealed keys to secrets/recovery-bundle.json',
      '  npm run recover -- export <address> --yes   print one private key (imports into Phantom)',
      '  npm run recover -- export --all --yes --out keys.json',
      '',
      'Options: --server https://your-site   --db path/to/ingot.db   --offline',
    ].join('\n'),
  );
}
await commands[command]();
