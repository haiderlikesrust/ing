// SOL -> WBTC through Jupiter, for a first buy on a WBTC-paired coin paid in SOL.
//
// Jupiter's /build endpoint returns the swap as plain instructions and charges no fee of its own.
// This server puts them in a transaction for the launcher's wallet to sign: the launcher's SOL goes
// in, WBTC arrives in the launcher's own wallet, and no key of ours is involved. The launch
// transaction then spends that WBTC (see pump.ts). The swap is a separate transaction, so if the
// launch does not go through afterwards, the WBTC simply stays in the launcher's wallet.

import { AddressLookupTableAccount, ComputeBudgetProgram, Connection, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { SOL_MINT } from '../../../packages/coin/src/quotes.ts';
import { config } from './config.ts';

export interface SwapQuote {
  /** Lamports in. */
  inAmount: string;
  /** Quote-token base units Jupiter expects out, and the least the swap will accept. */
  outAmount: string;
  minOut: string;
  slippageBps: number;
  /** Fraction, 0.01 = 1%. */
  priceImpact: number;
  route: string;
}

export class SwapError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const MIN_SWAP_LAMPORTS = 1_000_000n; // 0.001 SOL
export const MAX_SWAP_LAMPORTS = 1_000_000_000_000n; // 1,000 SOL
const MAX_PRICE_IMPACT = 0.1;

const connection = () => new Connection(config.rpcUrl, 'confirmed');
/** Quotes do not depend on who asks, so previews before a wallet is connected use a throwaway address. */
const previewTaker = Keypair.generate().publicKey.toBase58();

// Without an API key Jupiter allows one request every two seconds per IP. Calls go out one at a time
// with that gap; if too many are already waiting, new ones are turned away instead of queueing for minutes.
let chain: Promise<unknown> = Promise.resolve();
let waiting = 0;
let lastCall = 0;
async function spaced<T>(fn: () => Promise<T>): Promise<T> {
  if (waiting >= 6) throw new SwapError(429, 'The swap service is busy. Try again in a few seconds.');
  waiting++;
  const run = chain.then(async () => {
    const gap = config.jupiterApiKey ? 150 : 2100;
    const wait = lastCall + gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  try {
    return await run;
  } finally {
    waiting--;
  }
}

interface JupiterInstruction { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string }
interface BuildResponse {
  inAmount: string; outAmount: string; otherAmountThreshold: string; slippageBps: number; priceImpactPct: string;
  routePlan: { swapInfo: { label: string }; percent: number }[];
  computeBudgetInstructions: JupiterInstruction[]; setupInstructions: JupiterInstruction[]; swapInstruction: JupiterInstruction;
  cleanupInstruction: JupiterInstruction | null; otherInstructions: JupiterInstruction[];
  addressesByLookupTableAddress: Record<string, string[]>;
}

async function build(taker: string, lamports: bigint): Promise<BuildResponse> {
  if (lamports < MIN_SWAP_LAMPORTS) throw new SwapError(400, 'The smallest first buy paid in SOL is 0.001 SOL.');
  if (lamports > MAX_SWAP_LAMPORTS) throw new SwapError(400, 'That is more SOL than a first buy can be.');
  const url = new URL(`${config.jupiterUrl}/build`);
  for (const [k, v] of Object.entries({ inputMint: SOL_MINT, outputMint: config.quoteMint, amount: lamports.toString(), taker, slippageBps: String(config.swapSlippageBps) })) url.searchParams.set(k, v);
  return spaced(async () => {
    let r: Response;
    try {
      r = await fetch(url, { headers: config.jupiterApiKey ? { 'x-api-key': config.jupiterApiKey } : {}, signal: AbortSignal.timeout(12_000) });
    } catch {
      throw new SwapError(503, 'Jupiter could not be reached. Try again, or pay the first buy in WBTC.');
    }
    if (r.status === 429) throw new SwapError(429, 'The swap service is busy. Try again in a few seconds.');
    const j: any = await r.json().catch(() => null);
    if (!r.ok || !j?.swapInstruction) throw new SwapError(503, `Jupiter has no route for this swap right now${j?.error ? `: ${String(j.error).slice(0, 120)}` : ''}.`);
    return j as BuildResponse;
  });
}

const toQuote = (j: BuildResponse): SwapQuote => ({
  inAmount: j.inAmount,
  outAmount: j.outAmount,
  minOut: j.otherAmountThreshold,
  slippageBps: j.slippageBps,
  priceImpact: Math.abs(Number(j.priceImpactPct) || 0),
  route: [...new Set(j.routePlan.map((p) => p.swapInfo.label))].join(' + '),
});

const quotes = new Map<string, { at: number; value: SwapQuote }>();
/** What an amount of SOL buys right now. Cached for a few seconds per amount. */
export async function swapQuote(lamports: bigint): Promise<SwapQuote> {
  const key = lamports.toString();
  const hit = quotes.get(key);
  if (hit && Date.now() - hit.at < 15_000) return hit.value;
  const value = toQuote(await build(previewTaker, lamports));
  if (quotes.size > 500) quotes.clear();
  quotes.set(key, { at: Date.now(), value });
  return value;
}

const instruction = (i: JupiterInstruction) =>
  new TransactionInstruction({ programId: new PublicKey(i.programId), keys: i.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })), data: Buffer.from(i.data, 'base64') });

/** The unsigned swap transaction for `user`, checked by simulation before it is handed out. */
export async function prepareSwap(user: string, lamports: bigint): Promise<SwapQuote & { transaction: string }> {
  const j = await build(user, lamports);
  const quote = toQuote(j);
  if (quote.priceImpact > MAX_PRICE_IMPACT) throw new SwapError(400, `This swap would move the price by ${(quote.priceImpact * 100).toFixed(1)}%. Use a smaller amount.`);
  // Only the launcher may sign: a swap that needs any other signature is not one we pass on.
  const parts = [...j.computeBudgetInstructions, ...j.setupInstructions, j.swapInstruction, ...(j.cleanupInstruction ? [j.cleanupInstruction] : []), ...(j.otherInstructions ?? [])];
  if (parts.some((i) => i.accounts.some((a) => a.isSigner && a.pubkey !== user))) throw new SwapError(503, 'Jupiter returned a swap that needs another signer. Try again.');

  const tables = Object.entries(j.addressesByLookupTableAddress ?? {}).map(
    ([key, addresses]) =>
      new AddressLookupTableAccount({
        key: new PublicKey(key),
        state: { deactivationSlot: BigInt('18446744073709551615'), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: addresses.map((a) => new PublicKey(a)) },
      }),
  );
  const c = connection();
  const { blockhash } = await c.getLatestBlockhash('confirmed');
  const compile = (units: number) =>
    new VersionedTransaction(
      new TransactionMessage({ payerKey: new PublicKey(user), recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ...parts.map(instruction)] }).compileToV0Message(tables),
    );

  const sim = await c.simulateTransaction(compile(1_400_000), { sigVerify: false, replaceRecentBlockhash: true });
  if (sim.value.err) {
    const logs = (sim.value.logs ?? []).join('\n');
    if (/insufficient (lamports|funds)/i.test(logs) || JSON.stringify(sim.value.err).includes('InsufficientFunds')) throw new SwapError(400, 'Your wallet does not have enough SOL for this swap and its fees.');
    if (/AccountNotFound|InvalidAccountForFee|InsufficientFundsForFee|InsufficientFundsForRent/.test(JSON.stringify(sim.value.err))) throw new SwapError(400, 'Your wallet does not have enough SOL for this swap and its fees.');
    throw new SwapError(503, 'The swap did not pass a test run. Try again in a moment.');
  }
  const units = Math.min(1_400_000, Math.ceil((sim.value.unitsConsumed ?? 300_000) * 1.25) + 10_000);
  const tx = compile(units);
  return { ...quote, transaction: Buffer.from(tx.serialize()).toString('base64') };
}

/** Where a sent transaction stands. */
export async function transactionStatus(signature: string): Promise<{ status: 'pending' | 'confirmed' | 'failed'; error?: string }> {
  const s = (await connection().getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
  if (!s) return { status: 'pending' };
  if (s.err) return { status: 'failed', error: JSON.stringify(s.err) };
  return { status: s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized' ? 'confirmed' : 'pending' };
}

const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
/** A wallet's SOL and quote-token (WBTC) balances, in base units. */
export async function balances(address: string, quoteTokenProgram: PublicKey): Promise<{ lamports: string; quote: string }> {
  const owner = new PublicKey(address);
  const mint = new PublicKey(config.quoteMint);
  const [ata] = PublicKey.findProgramAddressSync([owner.toBuffer(), quoteTokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM);
  const c = connection();
  const [lamports, token] = await Promise.all([c.getBalance(owner), c.getTokenAccountBalance(ata).catch(() => null)]);
  return { lamports: String(lamports), quote: token?.value.amount ?? '0' };
}
