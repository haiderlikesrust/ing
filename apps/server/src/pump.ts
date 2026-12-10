// Builds the pump.fun create transaction for a new Ingot launch.
//
// The launcher's own wallet pays and signs; the coin's mint keypair is made in
// their browser and co-signs. The coin's *creator* (who receives the creator
// fee) is a fresh fee wallet generated here. Its secret key is sealed right
// away to the vault's ML-KEM-1024 public key, so this server can create fee
// wallets but can never spend from one: only the keeper, which holds the
// ML-KEM secret key, can.
//
// A coin is paired with WBTC or with SOL:
//   WBTC  pump.fun lets the coin set its own creator fee, and we set 1%.
//   SOL   pump.fun ignores a requested rate and pays the creator its own
//         schedule rate (FeeConfig.feeTiers), so that is the buyback fee.

import { AddressLookupTableAccount, Connection, Keypair, PublicKey, ComputeBudgetProgram, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import BN from 'bn.js';
import { OnlinePumpSdk, PUMP_SDK, getBuyTokenAmountFromSolAmount } from '@pump-fun/pump-sdk';
import { b64, seal, sha3Hex } from '../../../packages/pq/src/index.ts';
import { SOL_MINT, type PairKey } from '../../../packages/coin/src/quotes.ts';
import { config, loadPublicKeys } from './config.ts';

let cache: { at: number; value: Awaited<ReturnType<typeof loadPumpState>> } | null = null;

const connection = () => new Connection(config.rpcUrl, 'confirmed');

async function loadPumpState() {
  const sdk = new OnlinePumpSdk(connection());
  const quoteMint = new PublicKey(config.quoteMint);
  const [global, feeConfig, quoteControl, quote] = await Promise.all([
    sdk.fetchGlobal(),
    sdk.fetchFeeConfig(),
    sdk.fetchQuoteControl(),
    sdk.resolveQuoteMint(quoteMint),
  ]);
  return { global, feeConfig, quoteControl, quote };
}

let ownTable: string | null = null;
/** Our own lookup table, once the keeper has made one. It is tried before anyone else's. */
export function setOwnLookupTable(address: string | null) {
  ownTable = address;
  tableCache = null;
}
export const ownLookupTable = () => ownTable;

let tableCache: { at: number; value: AddressLookupTableAccount[] } | null = null;
/**
 * The address lookup tables a launch may use, read from the chain. A table lists accounts that a
 * transaction can then name in one byte instead of 32; create + a WBTC first buy only fits that way.
 * First comes our own table, which the keeper creates and keeps complete (see lookupTableWanted).
 * After it come public tables kept by others (LOOKUP_TABLES), used only until ours exists or if it
 * ever falls short. A table's contents can only grow, so a transaction built from one is exactly what
 * it shows; a table that is closed drops out here, and with none left a WBTC first buy is not offered.
 */
export async function lookupTables(): Promise<AddressLookupTableAccount[]> {
  if (tableCache && Date.now() - tableCache.at < 600_000) return tableCache.value;
  const c = connection();
  const addresses = [...new Set([...(ownTable ? [ownTable] : []), ...config.lookupTables])];
  const found = await Promise.all(
    addresses.map((address) =>
      c.getAddressLookupTable(new PublicKey(address)).then((r) => r.value, () => null),
    ),
  );
  const value = found.filter((t): t is AddressLookupTableAccount => t !== null && t.isActive());
  // a failed read should be retried soon, not remembered for ten minutes
  tableCache = { at: value.length === addresses.length ? Date.now() : Date.now() - 540_000, value };
  return value;
}

/** pump.fun global state changes rarely; refresh it at most once a minute. */
export async function pumpState() {
  if (!cache || Date.now() - cache.at > 60_000) cache = { at: Date.now(), value: await loadPumpState() };
  return cache.value;
}

/** pump.fun's creator fee on a SOL-paired coin, lowest market-cap tier first. */
function solCreatorFeeTiers(feeConfig: any): number[] {
  return ((feeConfig?.feeTiers ?? []) as any[]).map((t) => Number(t.fees.creatorFeeBps.toString()));
}

/** The SOL creator fee as last read from pump.fun, or null before the first read. Never waits. */
export function solCreatorFeeBps(): number | null {
  const tiers = cache ? solCreatorFeeTiers(cache.value.feeConfig) : [];
  return tiers.length ? tiers[0] : null;
}

export interface PairTerms {
  key: PairKey;
  symbol: string;
  mint: string;
  decimals: number;
  /** The creator fee a new coin on this pair pays to buybacks, in basis points. */
  creatorFeeBps: number;
  /** 'ingot': we set it at launch and it cannot change. 'pump': pump.fun sets it and may change it. */
  feeSetBy: 'ingot' | 'pump';
  /** True when pump.fun's rate depends on the coin's market cap (more than one tier). */
  feeVaries: boolean;
  /** False when pump.fun would refuse a launch on this pair right now. */
  allowed: boolean;
  /** Whether the launch transaction has room for a first buy (see prepareLaunch). */
  firstBuy: boolean;
  source: string;
}

/** What pump.fun currently allows on each pair we offer, for the launch form. */
export async function launchTerms(): Promise<{ pairs: PairTerms[] }> {
  const [{ global, feeConfig, quote }, tables] = await Promise.all([pumpState(), lookupTables().catch(() => [])]);
  const g = global as any;
  const configurable = Boolean(g.creatorFeeConfigurable);
  const maxBps = Number(g.maxConfigurableCreatorFeeBps?.toString?.() ?? 0);
  const solTiers = solCreatorFeeTiers(feeConfig);

  const all: Record<PairKey, PairTerms> = {
    wbtc: {
      key: 'wbtc',
      symbol: config.quoteSymbol,
      mint: quote.mint.toBase58(),
      decimals: quote.decimals,
      creatorFeeBps: config.creatorFeeBps,
      feeSetBy: 'ingot',
      feeVaries: false,
      allowed: configurable && config.creatorFeeBps >= 1 && config.creatorFeeBps <= maxBps,
      // create + a WBTC buy is too long for one transaction unless a lookup table shortens it
      firstBuy: tables.length > 0,
      source: quote.source,
    },
    sol: {
      key: 'sol',
      symbol: 'SOL',
      mint: SOL_MINT,
      decimals: 9,
      creatorFeeBps: solTiers[0] ?? 0,
      feeSetBy: 'pump',
      feeVaries: new Set(solTiers).size > 1,
      // With no creator fee there is nothing to buy back with, so the pair is not offered.
      allowed: (solTiers[0] ?? 0) > 0,
      firstBuy: true,
      source: 'sol',
    },
  };
  return { pairs: config.pairs.map((k) => all[k]) };
}

/**
 * Fees pump.fun takes on a first buy beyond what its SDK counts, in basis points. On both pairs the
 * chain takes 1.95% for pump.fun where the SDK expects 0.95% (measured on mainnet, 10 Dec 2026), so
 * a buy sized by the SDK alone costs about 1% more than the amount asked for. prepareLaunch checks
 * each first buy by simulation and raises this if pump.fun's fees have grown since.
 */
let unmodelledFeeBps = 100;

/**
 * create_v2 on the WBTC pair with our creator fee, plus the launcher's first buy when there is one.
 * `budget` is the most the first buy may take from the launcher's wallet, fees included: the buy is
 * sized to cost just under it, and the instruction's own limit is set to exactly it.
 */
export async function quoteLaunchInstructions(base: { mint: PublicKey; name: string; symbol: string; uri: string; creator: PublicKey; user: PublicKey; mayhemMode: boolean }, budget: BN, extraFeeBps = unmodelledFeeBps) {
  const { global, feeConfig, quoteControl, quote } = await pumpState();
  const creatorFeeBps = new BN(config.creatorFeeBps);
  // a quote-control quote can't be a mayhem coin (6071)
  const common = { ...base, quoteMint: quote.mint, quoteTokenProgram: quote.quoteTokenProgram, creatorFeeBps };
  if (budget.isZero()) return [await PUMP_SDK.createV2Instruction(common)];
  // what the SDK may plan with, so that the fees it does not count still fit in the budget
  const spend = sdkSpend(budget, extraFeeBps);
  const amount = spend.gtn(0) ? getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: spend, quoteMint: quote.mint, quoteControl, creatorFeeBps } as any) : new BN(0);
  if (amount.isZero()) throw new Error('That first buy is too small to buy anything.');
  const instructions = await PUMP_SDK.createV2AndBuyV2Instructions({ ...common, global, quoteAmount: spend, amount } as any);
  // The SDK sets the buy's limit to its own estimate plus 1%. Replace it with the budget itself, so
  // the wallet can never be asked for more than the launcher typed. buy_v2 data: 8-byte tag, the
  // coin amount, then the limit.
  const buy = instructions[instructions.length - 1];
  if (buy.data.length < 24 || buy.data.readBigUInt64LE(8) !== BigInt(amount.toString())) throw new Error('pump.fun changed its buy instruction; a first buy is not available right now.');
  buy.data.writeBigUInt64LE(BigInt(budget.toString()), 16);
  return instructions;
}

/** The amount to hand the SDK so that a buy costs no more than `budget` once the fees it leaves out are added. */
const sdkSpend = (budget: BN, extraFeeBps: number) => budget.muln(10_000).divn(10_000 + extraFeeBps).subn(2);

/** What a simulated launch says about its first buy. */
type BuyCheck = 'ok' | 'costs-more' | 'short' | 'short-sol' | 'unknown';
async function checkFirstBuy(transactionB64: string): Promise<BuyCheck> {
  try {
    const raw = Buffer.from(transactionB64, 'base64');
    let tx: VersionedTransaction;
    try { tx = VersionedTransaction.deserialize(raw); } catch { tx = new VersionedTransaction(Transaction.from(raw).compileMessage()); }
    const { value } = await connection().simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' });
    if (!value.err) return 'ok';
    const logs = (value.logs ?? []).join('\n');
    if (/TooMuchSolRequired|Error Number: 6002/.test(logs)) return 'costs-more';
    if (/insufficient funds/i.test(logs)) return 'short';
    if (/insufficient lamports/i.test(logs)) return 'short-sol';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

let wantedCache: { at: number; value: string[] } | null = null;
const wantedEver = new Set<string>();
/**
 * The accounts a WBTC launch with a first buy names no matter who launches what: programs, pump.fun's
 * own state, the WBTC mint and so on. These are what our lookup table should hold. Found by building
 * the instructions for many made-up launches and keeping every account that shows up more than
 * once; anything tied to one coin or one wallet shows up exactly once and is left out. pump.fun picks
 * two of its fee accounts at random from sets of eight, which is why it takes many launches to see
 * them all; whatever one pass misses, a later pass adds (the list only grows while the server runs). Programs the
 * transaction calls directly are left out too: Solana does not let those come from a table.
 */
export async function lookupTableWanted(): Promise<string[]> {
  if (wantedCache && Date.now() - wantedCache.at < 600_000) return wantedCache.value;
  const seenIn = new Map<string, number>();
  const called = new Set<string>([ComputeBudgetProgram.programId.toBase58()]);
  for (let i = 0; i < 160; i++) {
    if (i % 4 === 3) await new Promise((r) => setImmediate(r)); // let waiting requests through
    const made = { mint: Keypair.generate().publicKey, creator: Keypair.generate().publicKey, user: Keypair.generate().publicKey };
    const ixs = await quoteLaunchInstructions({ ...made, name: 'Table', symbol: 'TBL', uri: `${config.publicUrl}/api/metadata/x.json`, mayhemMode: false }, new BN(1000));
    const accounts = new Set<string>();
    for (const ix of ixs) {
      called.add(ix.programId.toBase58());
      for (const k of ix.keys) if (!k.isSigner) accounts.add(k.pubkey.toBase58());
    }
    for (const a of accounts) seenIn.set(a, (seenIn.get(a) ?? 0) + 1);
  }
  for (const [a, n] of seenIn) if (n >= 2 && !called.has(a)) wantedEver.add(a);
  wantedCache = { at: Date.now(), value: [...wantedEver].sort() };
  return wantedCache.value;
}

export interface PreparedLaunch {
  feeWallet: string;
  feeWalletSealed: string; // JSON SealedBox
  feeWalletSealedHash: string;
  transaction: string; // base64, unsigned
  /** 'legacy' for the classic format, 0 for a versioned transaction that uses lookup tables. */
  version: 'legacy' | 0;
  uri: string;
  quoteMint: string;
  /** The creator fee at launch. On SOL this is pump.fun's rate at that moment. */
  creatorFeeBps: number;
  feeSetBy: 'ingot' | 'pump';
}

export async function prepareLaunch(p: {
  mint: string;
  user: string;
  name: string;
  symbol: string;
  pair: PairKey;
  initialBuy: string; // raw units of the pair asset the launcher spends on the first buy ("0" for none)
}): Promise<PreparedLaunch> {
  const terms = (await launchTerms()).pairs.find((t) => t.key === p.pair);
  if (!terms) throw new Error(`${p.pair.toUpperCase()} pairs are not offered here.`);
  if (!terms.allowed) throw new Error(`pump.fun is not accepting ${terms.symbol} launches with a creator fee right now.`);
  const { global, feeConfig, quoteControl, quote } = await pumpState();

  const feeWallet = Keypair.generate();
  const pub = loadPublicKeys();
  const sealed = seal(b64.dec(pub.vaultKem.publicKey), feeWallet.secretKey, `fee-wallet:${p.mint}`);
  feeWallet.secretKey.fill(0);
  const sealedJson = JSON.stringify(sealed);

  const mint = new PublicKey(p.mint);
  const user = new PublicKey(p.user);
  const uri = `${config.publicUrl}/api/metadata/${p.mint}.json`;
  const quoteAmount = new BN(p.initialBuy || '0');

  const base = { mint, name: p.name, symbol: p.symbol, uri, creator: feeWallet.publicKey, user, mayhemMode: false };
  const { blockhash } = await connection().getLatestBlockhash('confirmed');
  const symbol = terms.symbol;
  const instructionsFor = async (extraFeeBps: number) => {
    if (p.pair !== 'sol') return quoteLaunchInstructions(base, quoteAmount, extraFeeBps);
    // No quote mint and no fee rate: pump.fun's native pair at its own creator fee.
    if (quoteAmount.isZero()) return [await PUMP_SDK.createV2Instruction(base)];
    // The SOL-only builder: the generic buy_v2 one does not fit in a single transaction with create.
    // It sets the buy's limit to the amount given plus 1%, which lands just under the amount typed.
    const spend = sdkSpend(quoteAmount, extraFeeBps);
    const amount = spend.gtn(0) ? getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: spend } as any) : new BN(0);
    if (amount.isZero()) throw new Error('That first buy is too small to buy anything.');
    return PUMP_SDK.createV2AndBuyInstructions({ ...base, global, solAmount: spend, amount });
  };
  let instructions = await instructionsFor(unmodelledFeeBps);

  let { transaction, version } = await assemble();
  if (!quoteAmount.isZero()) {
    // The first buy runs in the same transaction as the create, so if it fails the coin is not made.
    // Simulate it from the launcher's wallet before they sign: a buy that pump.fun would price above
    // the amount typed is re-sized smaller, and a wallet that cannot pay for it is told so here.
    let extra = unmodelledFeeBps;
    let check = await checkFirstBuy(transaction);
    for (let i = 0; i < 3 && check === 'costs-more'; i++) {
      extra += 100;
      instructions = await instructionsFor(extra);
      ({ transaction, version } = await assemble());
      check = await checkFirstBuy(transaction);
    }
    if (check === 'costs-more') throw new Error(`pump.fun's fees have changed and the first buy can't be sized right now. Launch without it, then buy on pump.fun.`);
    if (check === 'short' && p.pair !== 'sol') throw new Error(`Your wallet does not hold enough ${symbol} for this first buy. Lower it, or leave it empty.`);
    if (check === 'short-sol') throw new Error(p.pair === 'sol' ? 'Your wallet does not hold enough SOL for this first buy plus the launch costs (about 0.02 SOL). Lower the first buy, or leave it empty.' : 'Your wallet does not hold enough SOL for the launch costs (about 0.02 SOL).');
    if (check === 'ok') unmodelledFeeBps = extra;
  }

  return {
    feeWallet: feeWallet.publicKey.toBase58(),
    feeWalletSealed: sealedJson,
    feeWalletSealedHash: sha3Hex(sealedJson),
    transaction,
    version,
    uri,
    quoteMint: terms.mint,
    creatorFeeBps: terms.creatorFeeBps,
    feeSetBy: terms.feeSetBy,
  };

  async function assemble(): Promise<{ transaction: string; version: 'legacy' | 0 }> {
  const build = (withBudget: boolean) => {
    const t = new Transaction();
    if (withBudget) t.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 500_000 }));
    t.add(...instructions);
    t.recentBlockhash = blockhash;
    t.feePayer = user;
    return t;
  };
  // A Solana transaction holds 1232 bytes. Create plus a first buy is close to that on SOL: there the
  // compute-budget instruction is left out (the default budget of 200k per instruction is enough).
  const fits = (t: Transaction) => {
    try {
      return t.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= 1232;
    } catch {
      return false;
    }
  };
  let tx = build(true);
  if (!fits(tx)) tx = build(false);
  let transaction: string;
  let version: 'legacy' | 0 = 'legacy';
  if (fits(tx)) {
    transaction = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
  } else {
    // On WBTC the pair's extra accounts put create plus buy near 1,550 bytes. A versioned transaction
    // that names the shared accounts through a lookup table brings it to about 1,060.
    const tables = await lookupTables();
    const budget = ComputeBudgetProgram.setComputeUnitLimit({ units: 500_000 });
    let best: Uint8Array | null = null;
    for (const set of [...tables.map((t) => [t]), tables]) {
      if (!set.length) continue;
      try {
        const bytes = new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions: [budget, ...instructions] }).compileToV0Message(set)).serialize();
        if (bytes.length <= 1232 && (!best || bytes.length < best.length)) best = bytes;
      } catch {
        // over the size limit with this set of tables
      }
      // our own table is first in the list: when it is enough on its own, nobody else's is touched
      if (best && set.length === 1 && set[0].key.toBase58() === ownTable) break;
    }
    if (!best) throw new Error(`A first buy does not fit in the launch transaction on a ${symbol} pair right now. Launch without it, then buy on pump.fun.`);
    transaction = Buffer.from(best).toString('base64');
    version = 0;
  }
  return { transaction, version };
  }
}
