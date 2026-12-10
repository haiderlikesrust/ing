// Builds the pump.fun create transaction for a new Ingot launch.
//
// The launcher's own wallet pays and signs; the coin's mint keypair is made in
// their browser and co-signs. The coin's *creator* (who receives the 1% creator
// fee in WBTC) is a fresh fee wallet generated here. Its secret key is sealed
// right away to the vault's ML-KEM-1024 public key, so this server can create
// fee wallets but can never spend from one: only the keeper, which holds the
// ML-KEM secret key, can.

import { Connection, Keypair, PublicKey, ComputeBudgetProgram, Transaction } from '@solana/web3.js';
import BN from 'bn.js';
import { OnlinePumpSdk, PUMP_SDK, getBuyTokenAmountFromSolAmount } from '@pump-fun/pump-sdk';
import { b64, seal, sha3Hex } from '../../../packages/pq/src/index.ts';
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

/** pump.fun global state changes rarely; refresh it at most once a minute. */
export async function pumpState() {
  if (!cache || Date.now() - cache.at > 60_000) cache = { at: Date.now(), value: await loadPumpState() };
  return cache.value;
}

/** What pump.fun currently allows for our quote + fee, for the launch form. */
export async function launchTerms() {
  const { global, quote } = await pumpState();
  const g = global as any;
  const configurable = Boolean(g.creatorFeeConfigurable);
  const maxBps = Number(g.maxConfigurableCreatorFeeBps?.toString?.() ?? 0);
  return {
    quoteMint: quote.mint.toBase58(),
    quoteDecimals: quote.decimals,
    quoteTokenProgram: quote.quoteTokenProgram.toBase58(),
    quoteSource: quote.source,
    creatorFeeBps: config.creatorFeeBps,
    creatorFeeAllowed: configurable && config.creatorFeeBps >= 1 && config.creatorFeeBps <= maxBps,
    maxCreatorFeeBps: maxBps,
  };
}

export interface PreparedLaunch {
  feeWallet: string;
  feeWalletSealed: string; // JSON SealedBox
  feeWalletSealedHash: string;
  transaction: string; // base64, unsigned
  uri: string;
}

export async function prepareLaunch(p: {
  mint: string;
  user: string;
  name: string;
  symbol: string;
  initialBuy: string; // raw WBTC units the launcher spends on the first buy ("0" for none)
}): Promise<PreparedLaunch> {
  const terms = await launchTerms();
  if (!terms.creatorFeeAllowed)
    throw new Error(
      `pump.fun is not accepting a ${config.creatorFeeBps / 100}% creator fee on this quote right now (max ${terms.maxCreatorFeeBps / 100}%).`,
    );
  const { global, feeConfig, quoteControl, quote } = await pumpState();

  const feeWallet = Keypair.generate();
  const pub = loadPublicKeys();
  const sealed = seal(b64.dec(pub.vaultKem.publicKey), feeWallet.secretKey, `fee-wallet:${p.mint}`);
  feeWallet.secretKey.fill(0);
  const sealedJson = JSON.stringify(sealed);

  const mint = new PublicKey(p.mint);
  const user = new PublicKey(p.user);
  const creatorFeeBps = new BN(config.creatorFeeBps);
  const uri = `${config.publicUrl}/api/metadata/${p.mint}.json`;
  const quoteAmount = new BN(p.initialBuy || '0');

  const common = {
    mint,
    name: p.name,
    symbol: p.symbol,
    uri,
    creator: feeWallet.publicKey,
    user,
    mayhemMode: false, // a quote-control quote can't be a mayhem coin (6071)
    quoteMint: quote.mint,
    quoteTokenProgram: quote.quoteTokenProgram,
    creatorFeeBps,
  };

  const instructions = quoteAmount.isZero()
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

  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 500_000 }), ...instructions);
  const { blockhash } = await connection().getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = user;

  return {
    feeWallet: feeWallet.publicKey.toBase58(),
    feeWalletSealed: sealedJson,
    feeWalletSealedHash: sha3Hex(sealedJson),
    transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
    uri,
  };
}
