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

let tableCache: { at: number; value: AddressLookupTableAccount[] } | null = null;
/**
 * The address lookup tables a launch may use, read from the chain. A table lists accounts that a
 * transaction can then name in one byte instead of 32; create + a WBTC first buy only fits that way.
 * The tables are public ones kept by others (LOOKUP_TABLES). Their contents can only grow, so a
 * transaction built from them is exactly what it shows; if their owner ever closes one it drops out
 * here, and with none left a WBTC first buy is simply not offered.
 */
export async function lookupTables(): Promise<AddressLookupTableAccount[]> {
  if (tableCache && Date.now() - tableCache.at < 600_000) return tableCache.value;
  const c = connection();
  const found = await Promise.all(
    config.lookupTables.map((address) =>
      c.getAddressLookupTable(new PublicKey(address)).then((r) => r.value, () => null),
    ),
  );
  const value = found.filter((t): t is AddressLookupTableAccount => t !== null && t.isActive());
  // a failed read should be retried soon, not remembered for ten minutes
  tableCache = { at: value.length === config.lookupTables.length ? Date.now() : Date.now() - 540_000, value };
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
  let instructions;
  if (p.pair === 'sol') {
    // No quote mint and no fee rate: pump.fun's native pair at its own creator fee.
    instructions = quoteAmount.isZero()
      ? [await PUMP_SDK.createV2Instruction(base)]
      : // The SOL-only builder: the generic buy_v2 one does not fit in a single transaction with create.
        await PUMP_SDK.createV2AndBuyInstructions({
          ...base,
          global,
          solAmount: quoteAmount,
          amount: getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: quoteAmount } as any),
        });
  } else {
    const creatorFeeBps = new BN(config.creatorFeeBps);
    // a quote-control quote can't be a mayhem coin (6071)
    const common = { ...base, quoteMint: quote.mint, quoteTokenProgram: quote.quoteTokenProgram, creatorFeeBps };
    instructions = quoteAmount.isZero()
      ? [await PUMP_SDK.createV2Instruction(common)]
      : await PUMP_SDK.createV2AndBuyV2Instructions({
          ...common,
          global,
          quoteAmount,
          amount: getBuyTokenAmountFromSolAmount({
            global,
            feeConfig,
            mintSupply: null,
            bondingCurve: null,
            amount: quoteAmount,
            quoteMint: quote.mint,
            quoteControl,
            creatorFeeBps,
          } as any),
        });
  }

  const { blockhash } = await connection().getLatestBlockhash('confirmed');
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
    }
    if (!best) throw new Error(`A first buy does not fit in the launch transaction on a ${terms.symbol} pair right now. Launch without it, then buy on pump.fun.`);
    transaction = Buffer.from(best).toString('base64');
    version = 0;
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
}
