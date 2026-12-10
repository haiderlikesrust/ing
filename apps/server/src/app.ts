// Everything that touches the database: routes, mining, epochs, the ledger. index.ts loads this module
// only once this process owns the database (coordinator.ts), so two versions never write at the same time.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { b64, bytesToHex, canonical, merkleVerify, randomBytes, sha3Hex, sign, verify, type Signed } from '../../../packages/pq/src/index.ts';
import { config, loadOracleKeys, loadPublicKeys } from './config.ts';
import { openDb } from './db.ts';
import { createLedger, verifyChain } from './ledger.ts';
import { createMining, MiningError } from './mining.ts';
import { allocationLeaf, createEpochs, type ReleasePayload } from './epochs.ts';
import { createKeeperAuth } from './keeperAuth.ts';
import { launchTerms, lookupTableWanted, lookupTables, ownLookupTable, prepareLaunch, pumpState, setOwnLookupTable, solCreatorFeeBps } from './pump.ts';
import { createBitcoinFeed } from './bitcoin.ts';
import { balances, prepareSwap, swapQuote, transactionStatus, SwapError, MIN_SWAP_LAMPORTS } from './jupiter.ts';
import { feePercent, quoteOf, type PairKey } from '../../../packages/coin/src/quotes.ts';
import { createImages, MAX_IMAGE_BYTES, parseImage } from './images.ts';
import { normalizeTwitter, normalizeWebsite, twitterUrl } from '../../../packages/coin/src/links.ts';

const keys = loadOracleKeys();
const pub = loadPublicKeys();
const guardianPk = b64.dec(pub.guardian.publicKey);
const db = openDb(config.dbPath);
const ledger = createLedger(db, keys.ledger);
const bitcoinFeed = createBitcoinFeed(config.bitcoin);
const mining = createMining(db, keys.challenge, {
  feed: bitcoinFeed,
  // A share met Bitcoin's own target. Record who found it, signed, before anything else can happen.
  onBlock: (b) => {
    console.log(`[bitcoin] BLOCK ${b.height} FOUND by ${b.address} on ${b.launchId}: ${b.hash} · pool ${b.accepted ? 'accepted' : 'DID NOT accept'} it`);
    ledger.append('bitcoin.block', { ...b, payoutAddress: config.bitcoin.address, pool: config.bitcoin.pool, prize: config.bitcoin.prize });
  },
});
const epochs = createEpochs(db, keys.ledger, ledger);
const keeperOk = createKeeperAuth(db, guardianPk);
const images = createImages(db);

// ------------------------------------------------------------------ helpers

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A handler returns this to answer with a file instead of JSON. */
class Binary {
  bytes: Uint8Array;
  headers: Record<string, string>;
  constructor(bytes: Uint8Array, headers: Record<string, string>) {
    this.bytes = bytes;
    this.headers = headers;
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  if (body instanceof Binary) {
    res.writeHead(status, { ...body.headers, 'content-length': String(body.bytes.length) });
    res.end(body.bytes);
    return;
  }
  const text = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function json<T = any>(text: string): T {
  try {
    return text ? JSON.parse(text) : ({} as T);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function clientIp(req: IncomingMessage) {
  if (config.trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string') return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** A sliding-window cap per IP for routes that call out to other services. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (ip: string) => {
    const now = Date.now();
    if (hits.size > 5000) hits.clear();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return false;
    hits.set(ip, [...recent, now]);
    return true;
  };
}
const allowQuote = limiter(20, 60_000);
const allowSwap = limiter(6, 600_000);
const allowLookup = limiter(60, 60_000);

/** Each prepare makes a fee wallet and a database row, so cap it per IP. */
const prepares = new Map<string, number[]>();
function allowPrepare(ip: string, max = 5, windowMs = 3600_000) {
  const now = Date.now();
  const recent = (prepares.get(ip) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) return false;
  prepares.set(ip, [...recent, now]);
  return true;
}

// ------------------------------------------------------------------ queries

const q = {
  // public list: hide launches whose create transaction was never sent
  // 'failed' is a launch whose create transaction never landed: no coin exists, so it is not listed
  launches: db.prepare("SELECT * FROM launches WHERE status != 'failed' AND (status != 'pending' OR create_tx IS NOT NULL) ORDER BY created_at DESC"),
  allLaunches: db.prepare('SELECT * FROM launches ORDER BY created_at DESC'),
  launch: db.prepare('SELECT * FROM launches WHERE id = ?'),
  launchByMint: db.prepare('SELECT * FROM launches WHERE mint = ?'),
  epochWork: db.prepare('SELECT COUNT(*) AS miners, COALESCE(SUM(units),0) AS units FROM work WHERE launch_id = ? AND epoch = ?'),
  activeMiners: db.prepare('SELECT COUNT(DISTINCT address) AS n FROM work WHERE launch_id = ? AND last_at > ?'),
  recentWork: db.prepare('SELECT COALESCE(SUM(units),0) AS units FROM work WHERE launch_id = ? AND epoch = ? AND last_at > ?'),
  topMiners: db.prepare('SELECT address, units, shares FROM work WHERE launch_id = ? AND epoch = ? ORDER BY units DESC LIMIT 10'),
  epochsFor: db.prepare('SELECT * FROM epochs WHERE launch_id = ? ORDER BY epoch DESC LIMIT 12'),
  buybacksFor: db.prepare('SELECT * FROM buybacks WHERE launch_id = ? ORDER BY at DESC LIMIT 12'),
  buybackTotals: db.prepare(
    'SELECT COUNT(*) AS n, COALESCE(SUM(CAST(quote_in AS INTEGER)),0) AS quote_in, COALESCE(SUM(CAST(tokens_out AS INTEGER)),0) AS tokens_out FROM buybacks WHERE launch_id = ?',
  ),
  // epochs.reward is what each round allocated; summing rounds is far cheaper than summing every miner's row
  distributed: db.prepare('SELECT COALESCE(SUM(CAST(reward AS INTEGER)),0) AS n FROM epochs WHERE launch_id = ?'),
  minerAllocs: db.prepare(
    'SELECT a.*, l.symbol, l.name, l.decimals FROM allocations a JOIN launches l ON l.id = a.launch_id WHERE a.address = ? ORDER BY a.epoch DESC LIMIT 200',
  ),
  minerWork: db.prepare(
    'SELECT w.launch_id, w.epoch, w.units, w.shares, l.symbol, l.epoch AS current_epoch FROM work w JOIN launches l ON l.id = w.launch_id WHERE w.address = ? AND w.epoch = l.epoch',
  ),
  insertLaunch: db.prepare(`
    INSERT INTO launches (id, mint, name, symbol, description, image_url, quote_mint, creator_fee_bps, decimals, status,
                          epoch_seconds, emission_bps, epoch, epoch_started, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`),
  releases: db.prepare("SELECT * FROM releases WHERE status IN ('proposed','approved') ORDER BY epoch ASC LIMIT 20"),
  release: db.prepare('SELECT * FROM releases WHERE id = ?'),
  allocsFor: db.prepare('SELECT address, amount, leaf_index, paid_tx FROM allocations WHERE launch_id = ? AND epoch = ? ORDER BY leaf_index'),
};

/** A coin's pair and the creator fee that feeds its buybacks. On SOL the rate is pump.fun's, read live. */
function pairView(l: any) {
  const quote = quoteOf(l.quote_mint);
  const feeSetBy = quote.key === 'sol' ? ('pump' as const) : ('ingot' as const);
  return { quote, feeSetBy, creatorFeeBps: feeSetBy === 'pump' ? (solCreatorFeeBps() ?? l.creator_fee_bps) : l.creator_fee_bps };
}

function launchView(l: any) {
  const now = Date.now();
  const pair = pairView(l);
  const ew = q.epochWork.get(l.id, l.epoch) as { miners: number; units: number };
  const recent = (q.recentWork.get(l.id, l.epoch, now - 60_000) as { units: number }).units;
  const bt = q.buybackTotals.get(l.id) as { n: number; quote_in: number; tokens_out: number };
  return {
    id: l.id,
    mint: l.mint,
    name: l.name,
    symbol: l.symbol,
    description: l.description,
    imageUrl: l.image_url,
    website: l.website,
    twitter: l.twitter,
    quoteMint: pair.quote.mint,
    quote: pair.quote,
    creatorFeeBps: pair.creatorFeeBps,
    feeSetBy: pair.feeSetBy,
    decimals: l.decimals,
    status: l.status,
    epoch: l.epoch,
    epochSeconds: l.epoch_seconds,
    epochEndsAt: l.epoch_started + l.epoch_seconds * 1000,
    emissionBps: l.emission_bps,
    vault: { address: l.vault_address, balance: l.vault_balance, reportedAt: l.vault_reported },
    mining: {
      miners: ew.miners,
      active: (q.activeMiners.get(l.id, now - 120_000) as { n: number }).n,
      epochWork: ew.units,
      // rough network hashrate: the work credited in the last minute
      hashrate: recent / 60,
    },
    buybacks: { count: bt.n, quoteIn: String(bt.quote_in), tokensOut: String(bt.tokens_out) },
    distributed: String((q.distributed.get(l.id) as { n: number }).n),
    createdAt: l.created_at,
  };
}

// ------------------------------------------------------------------ routes

type Handler = (ctx: { req: IncomingMessage; res: ServerResponse; params: string[]; url: URL; body: string }) => unknown;
const routes: { method: string; pattern: RegExp; keeper?: boolean; maxBody?: number; handler: Handler }[] = [];
const route = (method: string, pattern: RegExp, handler: Handler, keeper = false, maxBody?: number) => routes.push({ method, pattern, handler, keeper, maxBody });

route('GET', /^\/api\/meta$/, () => ({
  brand: 'Ingot',
  quote: { mint: config.quoteMint, symbol: config.quoteSymbol },
  creatorFeeBps: config.creatorFeeBps,
  // What a coin launched now gets: the length of a payout round and the share of the vault it pays.
  epochSeconds: config.epochSeconds,
  emissionBps: config.emissionBps,
  // launchId is set once the platform coin has been launched here, so the site can link to its page.
  platformToken: config.platformToken && { ...config.platformToken, launchId: (q.launchByMint.get(config.platformToken.mint) as any)?.id ?? null },
  demo: config.demo,
  // The address written into every new coin's metadata. It cannot be changed on a coin once launched,
  // so it is shown here to be checked before the first launch.
  publicUrl: config.publicUrl,
  pq: {
    challenge: pub.challenge,
    ledger: pub.ledger,
    guardian: { alg: pub.guardian.alg, fingerprint: pub.guardian.fingerprint, publicKey: pub.guardian.publicKey },
    vaultKem: { alg: pub.vaultKem.alg, fingerprint: pub.vaultKem.fingerprint },
  },
}));

/** The launches the site lists: everything that exists on-chain, minus those hidden by HIDDEN_LAUNCHES. */
const listedLaunches = () => (q.launches.all() as any[]).filter((l) => !config.hiddenLaunches.has(l.id) && !config.hiddenLaunches.has(l.mint));

route('GET', /^\/api\/stats$/, () => {
  const ls = listedLaunches().map(launchView);
  return {
    launches: ls.length,
    live: ls.filter((l) => l.status === 'live').length,
    hashrate: ls.reduce((s, l) => s + l.mining.hashrate, 0),
    miners: ls.reduce((s, l) => s + l.mining.active, 0),
    ledgerHead: ledger.recent(1)[0]?.hash ?? null,
  };
});

route('GET', /^\/api\/launches$/, () => listedLaunches().map(launchView));

route('GET', /^\/api\/launches\/([\w-]+)$/, ({ params }) => {
  const l = q.launch.get(params[0]);
  if (!l) throw new HttpError(404, 'Unknown launch');
  return {
    ...launchView(l),
    leaderboard: q.topMiners.all(params[0], (l as any).epoch),
    epochs: q.epochsFor.all(params[0]),
    recentBuybacks: q.buybacksFor.all(params[0]),
  };
});

route('GET', /^\/api\/launch-terms$/, async () => {
  try {
    // lookupTable: our own address lookup table, once the keeper has made it (null until then)
    return { ...(await launchTerms()), lookupTable: ownLookupTable() };
  } catch (e: any) {
    throw new HttpError(503, `Could not read pump.fun state from RPC: ${e.message}`);
  }
});

/** Step 1 of a launch: the browser sends the coin details, its wallet and the
 *  mint public key it generated. We create + seal the fee wallet and return an
 *  unsigned pump.fun create_v2 transaction (WBTC quote, 1% creator fee). */
route('POST', /^\/api\/launches\/prepare$/, async ({ req, body }) => {
  if (!allowPrepare(clientIp(req))) throw new HttpError(429, 'Too many launch attempts from this IP. Try again in an hour.');
  const b = json(body);
  const mint = String(b.mint ?? '');
  const user = String(b.user ?? '');
  if (!SOLANA_ADDRESS.test(mint) || !SOLANA_ADDRESS.test(user)) throw new HttpError(400, 'Mint and wallet must be Solana addresses');
  if (q.launchByMint.get(mint)) throw new HttpError(409, 'Mint already used');
  const name = String(b.name ?? '').trim().slice(0, 32);
  const symbol = String(b.symbol ?? '').trim().toUpperCase().slice(0, 10);
  if (!name || !/^[A-Z0-9]{2,10}$/.test(symbol)) throw new HttpError(400, 'Name and a 2–10 character ticker are required');
  // The picture is uploaded with the launch and kept in our database; links to other hosts are not accepted.
  let image, website, twitter;
  try {
    image = b.image ? parseImage(b.image) : null;
    website = normalizeWebsite(b.website);
    twitter = normalizeTwitter(b.twitter);
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  const pair: PairKey = b.pair === 'sol' ? 'sol' : 'wbtc';
  if (!config.pairs.includes(pair)) throw new HttpError(400, `${pair.toUpperCase()} pairs are not offered here`);
  const initialBuy = String(b.initialBuy ?? '0');
  if (!/^\d{1,18}$/.test(initialBuy)) throw new HttpError(400, 'Initial buy must be a whole number of base units');

  let prepared;
  try {
    prepared = await prepareLaunch({ mint, user, name, symbol, pair, initialBuy });
  } catch (e: any) {
    throw new HttpError(503, e.message);
  }
  const id = symbol.toLowerCase() + '-' + mint.slice(0, 4).toLowerCase();
  const now = Date.now();
  const imageUrl = image ? images.save(image) : '';
  q.insertLaunch.run(
    id, mint, name, symbol, String(b.description ?? '').slice(0, 280), imageUrl,
    prepared.quoteMint, prepared.creatorFeeBps, 6, 'pending', config.epochSeconds, config.emissionBps, now, now,
  );
  db.prepare('UPDATE launches SET fee_wallet = ?, fee_wallet_sealed = ?, launcher = ?, website = ?, twitter = ? WHERE id = ?').run(
    prepared.feeWallet, prepared.feeWalletSealed, user, website, twitter, id,
  );
  ledger.append('launch.prepared', {
    id, mint, name, symbol, launcher: user, quoteMint: prepared.quoteMint, creatorFeeBps: prepared.creatorFeeBps, feeSetBy: prepared.feeSetBy,
    feeWallet: prepared.feeWallet, feeWalletSealedTo: pub.vaultKem.fingerprint, feeWalletSealedHash: prepared.feeWalletSealedHash,
  });
  return { id, transaction: prepared.transaction, version: prepared.version, feeWallet: prepared.feeWallet, uri: prepared.uri };
}, false, Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 16 * 1024);

// ------------------------------------------------------------------ first buy on a WBTC pair, paid in SOL
// The launcher swaps SOL to WBTC through Jupiter in their own wallet, then the launch transaction
// spends that WBTC. These routes only build and look things up; nothing here signs or sends.

const swapFailure = (e: any) => (e instanceof SwapError ? new HttpError(e.status, e.message) : new HttpError(503, 'The swap could not be prepared. Try again in a moment.'));
const lamportsOf = (v: unknown) => {
  const s = String(v ?? '');
  if (!/^\d{1,15}$/.test(s) || BigInt(s) < MIN_SWAP_LAMPORTS) throw new HttpError(400, 'The smallest first buy paid in SOL is 0.001 SOL.');
  return BigInt(s);
};

/** What an amount of SOL buys in WBTC right now, through Jupiter. */
route('GET', /^\/api\/swap\/quote$/, async ({ req, url }) => {
  if (!allowQuote(clientIp(req))) throw new HttpError(429, 'Too many quotes. Wait a moment.');
  try {
    return await swapQuote(lamportsOf(url.searchParams.get('lamports')));
  } catch (e) {
    throw e instanceof HttpError ? e : swapFailure(e);
  }
});

/** The unsigned SOL -> WBTC swap for the launcher's wallet to sign. */
route('POST', /^\/api\/swap\/prepare$/, async ({ req, body }) => {
  if (!allowSwap(clientIp(req))) throw new HttpError(429, 'Too many swaps from this IP. Try again in a few minutes.');
  const b = json(body);
  const user = String(b.user ?? '');
  if (!SOLANA_ADDRESS.test(user)) throw new HttpError(400, 'Wallet must be a Solana address');
  try {
    return await prepareSwap(user, lamportsOf(b.lamports));
  } catch (e) {
    throw e instanceof HttpError ? e : swapFailure(e);
  }
});

/** Whether a sent transaction has confirmed. */
route('GET', /^\/api\/tx\/([1-9A-HJ-NP-Za-km-z]{64,90})$/, async ({ req, params }) => {
  if (!allowLookup(clientIp(req))) throw new HttpError(429, 'Too many requests. Wait a moment.');
  try {
    return await transactionStatus(params[0]);
  } catch {
    throw new HttpError(503, 'The network could not be read. Try again.');
  }
});

/** A wallet's SOL and WBTC, so the form can say what a first buy can be paid with. */
route('GET', /^\/api\/balances\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, async ({ req, params }) => {
  if (!allowLookup(clientIp(req))) throw new HttpError(429, 'Too many requests. Wait a moment.');
  try {
    const { quote } = await pumpState();
    return await balances(params[0], quote.quoteTokenProgram);
  } catch {
    throw new HttpError(503, 'The network could not be read. Try again.');
  }
});

/** A coin picture, served from the database. The address contains the hash of the bytes, so it never changes. */
route('GET', /^\/api\/images\/([0-9a-f]{32})\.(png|jpg)$/, ({ params }) => {
  const image = images.load(params[0], params[1]);
  if (!image) throw new HttpError(404, 'Unknown image');
  return new Binary(image.bytes, {
    'content-type': image.mime,
    'cache-control': 'public, max-age=31536000, immutable',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'",
  });
});

/** Step 2: the browser reports the signature it sent. The keeper flips the
 *  launch to live once it has checked the coin on-chain. */
route('POST', /^\/api\/launches\/([\w-]+)\/submitted$/, ({ params, body }) => {
  const l = q.launch.get(params[0]) as any;
  if (!l || l.status !== 'pending') throw new HttpError(404, 'No pending launch');
  const sig = String(json(body).signature ?? '');
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) throw new HttpError(400, 'Bad signature');
  db.prepare('UPDATE launches SET create_tx = ? WHERE id = ? AND create_tx IS NULL').run(sig, l.id);
  return { ok: true };
});

/** Token metadata JSON referenced by the coin's on-chain URI. */
route('GET', /^\/api\/metadata\/([1-9A-HJ-NP-Za-km-z]{32,44})\.json$/, ({ params, res }) => {
  const l = q.launchByMint.get(params[0]) as any;
  if (!l) throw new HttpError(404, 'Unknown mint');
  const pair = pairView(l);
  const fee = pair.feeSetBy === 'ingot' ? `its ${feePercent(pair.creatorFeeBps)} creator fee` : 'its creator fee';
  res.setHeader('cache-control', 'public, max-age=300');
  res.setHeader('access-control-allow-origin', '*');
  return {
    name: l.name,
    symbol: l.symbol,
    description: `${l.description}${l.description ? '\n\n' : ''}Mined launch on Ingot, paired with ${pair.quote.symbol}: ${fee} buys the coin back into a post-quantum sealed vault. Earn it by hashing in your browser — ${config.publicUrl}/l/${l.id}`,
    image: !l.image_url ? `${config.publicUrl}/coin.svg` : l.image_url.startsWith('/') ? config.publicUrl + l.image_url : l.image_url,
    showName: true,
    createdOn: config.publicUrl,
    // The creator's own site if they gave one; the description above always links back to the mining page.
    website: l.website || `${config.publicUrl}/l/${l.id}`,
    ...(l.twitter ? { twitter: twitterUrl(l.twitter) } : {}),
  };
});

// The Bitcoin ticket: what is being mined, the honest size of the task, and the closest anyone has come.
route('GET', /^\/api\/bitcoin$/, () => ({
  ...bitcoinFeed.status(),
  prize: config.bitcoin.prize,
  closest: db.prepare('SELECT address, bits, hash, height, launch_id AS launchId, at FROM btc_best ORDER BY bits DESC, at ASC LIMIT 5').all(),
  blocksFound: (db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'bitcoin.block'").get() as { n: number }).n,
}));

route('POST', /^\/api\/mine\/challenge$/, ({ req, body }) => {
  const b = json(body);
  return mining.issue(String(b.launchId ?? ''), String(b.address ?? ''), clientIp(req), b.bitcoin === true);
});

route('POST', /^\/api\/mine\/share$/, ({ body }) => {
  const b = json(body);
  return mining.submit(String(b.challengeId ?? ''), Number(b.nonce));
});

route('GET', /^\/api\/miner\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, ({ params }) => {
  const address = params[0];
  const allocations = (q.minerAllocs.all(address) as any[]).map((a) => ({
    launchId: a.launch_id,
    symbol: a.symbol,
    name: a.name,
    decimals: a.decimals,
    epoch: a.epoch,
    amount: a.amount,
    work: a.work,
    paidTx: a.paid_tx,
  }));
  return { address, current: q.minerWork.all(address), allocations };
});

/** Merkle proof that an allocation is part of a signed epoch root. */
route('GET', /^\/api\/proof\/([\w-]+)\/(\d+)\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, ({ params }) => {
  const p = epochs.proof(params[0], Number(params[1]), params[2]);
  if (!p) throw new HttpError(404, 'No allocation');
  const leaf = allocationLeaf({ launchId: params[0], epoch: Number(params[1]), address: params[2], amount: p.amount });
  return { ...p, verified: merkleVerify(leaf, p.proof, p.root) };
});

route('GET', /^\/api\/ledger$/, ({ url }) => {
  const after = Number(url.searchParams.get('after') ?? 0);
  return url.searchParams.has('after') ? ledger.list(after, 500) : ledger.recent(40);
});

route('GET', /^\/api\/ledger\/verify$/, () => verifyChain(ledger.list(0, 1000), keys.ledger.publicKey));

// ---- keeper API (every request signed with the guardian's ML-DSA-87 key)

const insertSealed = db.prepare('INSERT OR IGNORE INTO sealed_keys (address, role, launch_id, sealed, sealed_hash, at) VALUES (?, ?, ?, ?, ?, ?)');
/** Keep the keeper's sealed copy of a wallet key. It must be sealed to the vault key, and is never replaced. */
function keepSealed(role: 'vault' | 'gas', launchId: string | null, address: string, sealed: any) {
  if (!sealed || sealed.kem !== 'ML-KEM-1024' || sealed.recipient !== pub.vaultKem.fingerprint || typeof sealed.ct !== 'string' || typeof sealed.box !== 'string')
    throw new HttpError(400, 'Not a key sealed to the vault key');
  const text = JSON.stringify(sealed);
  if (text.length > 8192) throw new HttpError(400, 'Sealed key too large');
  insertSealed.run(address, role, launchId, text, sha3Hex(text), Date.now());
}

route('GET', /^\/api\/keeper\/launches$/, () => q.allLaunches.all(), true);

const NEVER_LANDED = /never landed/i;
// Launches rejected before 'failed' existed were stored as paused; the ledger says which never landed.
for (const row of db.prepare("SELECT body FROM ledger WHERE kind = 'launch.rejected'").all() as { body: string }[]) {
  try {
    const b = JSON.parse(row.body);
    if (NEVER_LANDED.test(String(b.reason ?? ''))) db.prepare("UPDATE launches SET status = 'failed' WHERE id = ? AND status = 'paused'").run(String(b.id));
  } catch {
    // not a body this version wrote
  }
}

route('POST', /^\/api\/keeper\/confirm-launch$/, ({ body }) => {
  const b = json(body);
  const l = q.launch.get(String(b.id)) as any;
  if (!l) throw new HttpError(404, 'Unknown launch');
  // not ok is either a coin that exists but is not set up as promised (paused, still shown), or one
  // whose create transaction never landed (failed: there is no coin)
  const status = b.ok ? 'live' : NEVER_LANDED.test(String(b.reason ?? '')) ? 'failed' : 'paused';
  db.prepare('UPDATE launches SET status = ?, decimals = ?, epoch_started = ? WHERE id = ?').run(status, Number(b.decimals ?? 6), Date.now(), l.id);
  ledger.append(b.ok ? 'launch.live' : 'launch.rejected', {
    id: l.id, mint: l.mint, name: l.name, symbol: l.symbol, quoteMint: l.quote_mint, creatorFeeBps: pairView(l).creatorFeeBps, feeSetBy: pairView(l).feeSetBy,
    reason: b.reason ?? null, creator: b.creator ?? null, quoteMintOnChain: b.quoteMint ?? null,
  });
  return { ok: true, status };
}, true);

route('POST', /^\/api\/keeper\/vault$/, ({ body }) => {
  const b = json(body);
  const l = q.launch.get(String(b.id)) as any;
  if (!l) throw new HttpError(404, 'Unknown launch');
  if (!SOLANA_ADDRESS.test(String(b.address))) throw new HttpError(400, 'Bad vault address');
  const balance = BigInt(String(b.balance ?? '0')).toString();
  const rotated = l.vault_address !== b.address;
  if (b.sealed) keepSealed('vault', l.id, String(b.address), b.sealed);
  db.prepare('UPDATE launches SET vault_address = ?, vault_balance = ?, vault_reported = ? WHERE id = ?').run(b.address, balance, Date.now(), l.id);
  if (rotated) {
    ledger.append('vault.rotated', {
      launchId: l.id,
      from: l.vault_address,
      to: b.address,
      sealedTo: pub.vaultKem.fingerprint,
      sealedKeyHash: String(b.sealedKeyHash ?? ''),
      tx: b.tx ?? null,
    });
  }
  return { ok: true, rotated };
}, true);

route('POST', /^\/api\/keeper\/gas$/, ({ body }) => {
  const b = json(body);
  if (!SOLANA_ADDRESS.test(String(b.address))) throw new HttpError(400, 'Bad gas wallet address');
  keepSealed('gas', null, String(b.address), b.sealed);
  return { ok: true };
}, true);

// Our own address lookup table. The server knows which accounts a launch names; the keeper pays for
// and maintains the table that holds them, and tells the server where it is.
const setting = {
  get: (key: string) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null,
  set: (key: string, value: string) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value),
};
setOwnLookupTable(setting.get('lookup_table'));

route('GET', /^\/api\/keeper\/lookup-table$/, async () => {
  try {
    return { address: ownLookupTable(), wanted: await lookupTableWanted() };
  } catch (e: any) {
    throw new HttpError(503, `pump.fun state could not be read: ${e.message}`);
  }
}, true);

route('POST', /^\/api\/keeper\/lookup-table$/, async ({ body }) => {
  const address = String(json(body).address ?? '');
  if (!SOLANA_ADDRESS.test(address)) throw new HttpError(400, 'Bad lookup table address');
  const before = ownLookupTable();
  setOwnLookupTable(address);
  // only keep it if it is really there: a wrong address must not push a working table aside
  const usable = (await lookupTables().catch(() => [])).some((t) => t.key.toBase58() === address);
  if (!usable) {
    setOwnLookupTable(before);
    throw new HttpError(409, 'That lookup table is not on-chain yet, or has been deactivated');
  }
  setting.set('lookup_table', address);
  return { ok: true };
}, true);

/** Every sealed wallet key Ingot has made, for scripts/recover.ts. The boxes open only with the vault key. */
route('GET', /^\/api\/keeper\/recovery$/, () => {
  const launches = q.allLaunches.all() as any[];
  const byId = new Map(launches.map((l) => [l.id, l]));
  const coin = (id: string | null) => {
    const l = id ? byId.get(id) : null;
    return l ? { launchId: l.id, symbol: l.symbol, name: l.name, mint: l.mint } : { launchId: null, symbol: null, name: null, mint: null };
  };
  const wallets = [
    ...launches
      .filter((l) => l.fee_wallet && l.fee_wallet_sealed)
      .map((l) => ({ role: 'fee', address: l.fee_wallet, ...coin(l.id), current: true, at: l.created_at, sealed: JSON.parse(l.fee_wallet_sealed) })),
    ...(db.prepare('SELECT * FROM sealed_keys ORDER BY at').all() as any[]).map((k) => ({
      role: k.role,
      address: k.address,
      ...coin(k.launch_id),
      current: k.role === 'gas' || byId.get(k.launch_id)?.vault_address === k.address,
      at: k.at,
      sealed: JSON.parse(k.sealed),
    })),
  ];
  return { sealedTo: pub.vaultKem.fingerprint, quoteMint: config.quoteMint, wallets };
}, true);

route('POST', /^\/api\/keeper\/buyback$/, ({ body }) => {
  const b = json(body);
  const l = q.launch.get(String(b.id)) as any;
  if (!l) throw new HttpError(404, 'Unknown launch');
  const quoteIn = BigInt(String(b.quoteIn)).toString();
  const tokensOut = BigInt(String(b.tokensOut)).toString();
  db.prepare('INSERT INTO buybacks (launch_id, quote_in, tokens_out, tx, at) VALUES (?, ?, ?, ?, ?)').run(l.id, quoteIn, tokensOut, String(b.tx), Date.now());
  ledger.append('buyback', { launchId: l.id, quoteMint: l.quote_mint, quoteIn, tokensOut, tx: String(b.tx), feeClaimTx: b.feeClaimTx ?? null, vault: l.vault_address });
  return { ok: true };
}, true);

route('GET', /^\/api\/keeper\/releases$/, () =>
  (q.releases.all() as any[]).map((r) => ({
    id: r.id,
    status: r.status,
    oracle: JSON.parse(r.oracle_sig),
    guardian: r.guardian_sig ? JSON.parse(r.guardian_sig) : null,
    allocations: q.allocsFor.all(r.launch_id, r.epoch),
  })), true);

/** Keeper co-signs a release after recomputing its Merkle root. 2-of-2: oracle + guardian. */
route('POST', /^\/api\/keeper\/approve$/, ({ body }) => {
  const b = json<{ id: string; guardian?: Signed<ReleasePayload>; reject?: string }>(body);
  const r = q.release.get(String(b.id)) as any;
  if (!r) throw new HttpError(404, 'Unknown release');
  if (b.reject) {
    db.prepare("UPDATE releases SET status = 'rejected' WHERE id = ?").run(r.id);
    ledger.append('release.rejected', { releaseId: r.id, reason: b.reject });
    return { ok: true };
  }
  if (!b.guardian || canonical(b.guardian.payload) !== r.payload || !verify(guardianPk, 'release', b.guardian))
    throw new HttpError(400, 'Guardian signature does not cover this release');
  db.prepare("UPDATE releases SET guardian_sig = ?, status = 'approved' WHERE id = ?").run(JSON.stringify(b.guardian), r.id);
  ledger.append('release.approved', { releaseId: r.id, oracle: pub.ledger.fingerprint, guardian: b.guardian.signer, threshold: '2-of-2' });
  return { ok: true };
}, true);

route('POST', /^\/api\/keeper\/paid$/, ({ body }) => {
  const b = json<{ id: string; payments: { address: string; tx: string }[] }>(body);
  const r = q.release.get(String(b.id)) as any;
  if (!r || r.status !== 'approved') throw new HttpError(409, 'Release is not approved');
  const mark = db.prepare('UPDATE allocations SET paid_tx = ? WHERE launch_id = ? AND epoch = ? AND address = ? AND paid_tx IS NULL RETURNING amount');
  let sent = 0n;
  for (const p of b.payments ?? []) for (const row of mark.all(String(p.tx), r.launch_id, r.epoch, String(p.address)) as { amount: string }[]) sent += BigInt(row.amount);
  // Those coins have left the vault. Take them off the recorded balance now, so the next round (a minute
  // away) is not sized on coins that are gone; the keeper's next vault report sets the exact figure.
  if (sent > 0n) {
    const l = q.launch.get(r.launch_id) as any;
    const balance = BigInt(l.vault_balance);
    db.prepare('UPDATE launches SET vault_balance = ? WHERE id = ?').run((balance > sent ? balance - sent : 0n).toString(), l.id);
  }
  const left = db.prepare('SELECT COUNT(*) AS n FROM allocations WHERE launch_id = ? AND epoch = ? AND paid_tx IS NULL').get(r.launch_id, r.epoch) as { n: number };
  // One ledger entry per release, written when its last miner is paid, however many transactions that took.
  if (left.n === 0) {
    db.prepare("UPDATE releases SET status = 'paid' WHERE id = ?").run(r.id);
    const txs = (db.prepare('SELECT DISTINCT paid_tx FROM allocations WHERE launch_id = ? AND epoch = ?').all(r.launch_id, r.epoch) as { paid_tx: string }[]).map((x) => x.paid_tx);
    ledger.append('release.paid', { releaseId: r.id, launchId: r.launch_id, epoch: r.epoch, txs, remaining: 0 });
  }
  return { ok: true, remaining: left.n };
}, true);

// ------------------------------------------------------------------ entry points for index.ts

export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
  try {
    const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!match) throw new HttpError(404, 'Not found');
    const body = req.method === 'GET' ? '' : await readBody(req, match.maxBody);
    if (match.keeper && !keeperOk(req.method!, url.pathname, body, req.headers['x-ingot-auth'] as string | undefined))
      throw new HttpError(401, 'Keeper signature required');
    const params = url.pathname.match(match.pattern)!.slice(1);
    send(res, 200, await match.handler({ req, res, params, url, body }));
  } catch (e: any) {
    const status = e instanceof HttpError || e instanceof MiningError ? e.status : 500;
    if (status === 500) console.error(e);
    send(res, status, { error: status === 500 ? 'Internal error' : e.message });
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
let pumpTimer: ReturnType<typeof setInterval> | undefined;

/** Called once, right after this process takes over the database. */
export function start() {
  if (config.demo) seedDemo();
  // Keep pump.fun's current SOL creator fee on hand, so coin pages show the real rate without waiting.
  const readPump = () => pumpState().catch((e) => console.warn(`[pump] could not read pump.fun state: ${e.message}`));
  readPump();
  pumpTimer = setInterval(readPump, 600_000);
  bitcoinFeed.start();
  timer = setInterval(() => {
    try {
      epochs.tick();
      mining.gc();
    } catch (e) {
      console.error('epoch tick failed', e);
    }
  }, 5_000);
  console.log(`  challenge key ${pub.challenge.alg} ${pub.challenge.fingerprint}`);
  console.log(`  ledger key    ${pub.ledger.alg} ${pub.ledger.fingerprint}`);
  console.log(`  guardian key  ${pub.guardian.alg} ${pub.guardian.fingerprint}`);
}

/** Stops background work and closes the database, so the next version can take it over. */
export function stop() {
  clearInterval(timer);
  clearInterval(pumpTimer);
  bitcoinFeed.stop();
  db.close();
}

/** Health check: fails when the database can no longer be read. */
export function ping() {
  db.prepare('SELECT 1').get();
}

// ------------------------------------------------------------------ demo data

/** Local-only sample launches so the UI and miner can be tried without mainnet. */
function seedDemo() {
  if ((db.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n > 0) return;
  const now = Date.now();
  const demo = [
    { id: 'amth-demo', name: 'Amethyst', symbol: 'AMTH', desc: 'Demo launch. Vault balance is simulated.', vault: 184_250_000_000_000n },
    { id: 'citr-demo', name: 'Citrine', symbol: 'CITR', desc: 'Demo launch. Vault balance is simulated.', vault: 42_900_000_000_000n },
  ];
  for (const d of demo) {
    q.insertLaunch.run(d.id, null, d.name, d.symbol, d.desc, '', config.quoteMint, config.creatorFeeBps, 6, 'live', config.epochSeconds, config.emissionBps, now, now - 1000);
    const fakeVault = 'DEMo' + bytesToHex(randomBytes(20)).replace(/[0lIO]/g, 'x').slice(0, 36);
    db.prepare('UPDATE launches SET vault_address = ?, vault_balance = ?, vault_reported = ? WHERE id = ?').run(fakeVault, d.vault.toString(), now, d.id);
    ledger.append('launch.live', { id: d.id, demo: true, name: d.name, symbol: d.symbol, quoteMint: config.quoteMint, creatorFeeBps: config.creatorFeeBps });
    db.prepare('INSERT INTO buybacks (launch_id, quote_in, tokens_out, tx, at) VALUES (?, ?, ?, ?, ?)').run(d.id, '1250000', d.vault.toString(), 'demo', now);
    ledger.append('buyback', { launchId: d.id, demo: true, quoteMint: config.quoteMint, quoteIn: '1250000', tokensOut: d.vault.toString(), tx: 'demo' });
  }
  console.log('Seeded demo launches');
}
