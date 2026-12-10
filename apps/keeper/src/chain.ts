import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SYSVAR_SLOT_HASHES_PUBKEY, SystemProgram, Transaction, type TransactionInstruction,
} from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
  createCloseAccountInstruction, getAssociatedTokenAddressSync, unpackAccount,
} from '@solana/spl-token';
import { config } from './config.ts';

export const connection = new Connection(config.rpcUrl, 'confirmed');

export const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** Build, sign, and either simulate (dry run) or send + confirm. Returns the signature or 'dry-run'. */
export async function send(ixs: TransactionInstruction[], payer: Keypair, signers: Keypair[] = [], cu = 400_000): Promise<string> {
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: cu }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }),
    ...ixs,
  );
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = payer.publicKey;
  const uniq = [payer, ...signers].filter((s, i, all) => all.findIndex((x) => x.publicKey.equals(s.publicKey)) === i);
  tx.sign(...uniq);

  if (config.dryRun) {
    const sim = await connection.simulateTransaction(tx);
    if (sim.value.err) {
      log('  [dry-run] simulation FAILED', JSON.stringify(sim.value.err));
      for (const l of (sim.value.logs ?? []).slice(-8)) log('   ', l);
      throw new Error('simulation failed');
    }
    log(`  [dry-run] simulation ok · ${sim.value.unitsConsumed} CU · not sent`);
    return 'dry-run';
  }
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const res = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  if (res.value.err) throw new Error(`tx ${sig} failed: ${JSON.stringify(res.value.err)}`);
  sentSlot = Math.max(sentSlot, res.context.slot);
  return sig;
}

/** The slot by which the last transaction sent from here was confirmed. */
let sentSlot = 0;
/**
 * Run a balance read so that it sees everything this process has sent. RPC providers spread requests
 * over nodes that are a little apart, so a read right after a confirmed transaction can land on a node
 * that has not seen it yet (a fee wallet read as empty just after its fees were claimed). The read
 * names the slot it must be at least as new as; a node that is behind refuses, and it is asked again.
 */
async function seeingOwnSends<T>(read: (minContextSlot: number | undefined) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read(sentSlot || undefined);
    } catch (e: any) {
      if (i >= 40 || !/minimum context slot/i.test(String(e?.message ?? e))) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

/** An account's SOL balance in lamports, never older than this process's own last transaction. */
export const lamportsOf = (address: PublicKey) => seeingOwnSends((minContextSlot) => connection.getBalance(address, { commitment: 'confirmed', minContextSlot }));

/**
 * A slot a new lookup table can be created from. The chain only accepts a slot that is in its list of
 * the last 512 block hashes (the SlotHashes account); "the latest finalized slot" is not always in the
 * list of the node that ends up checking the transaction, because RPC providers spread requests over
 * nodes that are a little apart. So the slot is read from that list itself, about a minute back: old
 * enough for a node that is behind to know it, recent enough to stay listed for two more minutes.
 */
export async function slotForNewTable(): Promise<number> {
  const info = await connection.getAccountInfo(SYSVAR_SLOT_HASHES_PUBKEY, 'confirmed');
  if (!info) throw new Error('the SlotHashes account could not be read');
  // layout: u64 count, then count x (u64 slot, 32-byte hash), newest first
  const count = Number(info.data.readBigUInt64LE(0));
  if (count === 0) throw new Error('the SlotHashes account is empty');
  const index = Math.min(150, count - 1);
  return Number(info.data.readBigUInt64LE(8 + index * 40));
}

export async function tokenBalance(owner: PublicKey, mint: PublicKey, program = TOKEN_2022_PROGRAM_ID): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner, true, program);
  const info = await seeingOwnSends((minContextSlot) => connection.getAccountInfo(ata, { commitment: 'confirmed', minContextSlot }));
  if (!info) return 0n;
  return unpackAccount(ata, info, program).amount;
}

/** Move `amount` of a Token-2022 coin from `from` to `to`, creating `to`'s token account if needed (gas pays rent). */
export function transferIxs(p: { gas: PublicKey; mint: PublicKey; from: PublicKey; to: PublicKey; amount: bigint; decimals: number }) {
  const src = getAssociatedTokenAddressSync(p.mint, p.from, true, TOKEN_2022_PROGRAM_ID);
  const dst = getAssociatedTokenAddressSync(p.mint, p.to, true, TOKEN_2022_PROGRAM_ID);
  return [
    createAssociatedTokenAccountIdempotentInstruction(p.gas, dst, p.to, p.mint, TOKEN_2022_PROGRAM_ID),
    createTransferCheckedInstruction(src, p.mint, dst, p.from, p.amount, p.decimals, [], TOKEN_2022_PROGRAM_ID),
  ];
}

export function closeTokenAccountIx(p: { mint: PublicKey; owner: PublicKey; rentTo: PublicKey }) {
  const ata = getAssociatedTokenAddressSync(p.mint, p.owner, true, TOKEN_2022_PROGRAM_ID);
  return createCloseAccountInstruction(ata, p.rentTo, p.owner, [], TOKEN_2022_PROGRAM_ID);
}

export const topUpIx = (from: PublicKey, to: PublicKey, lamports: number) => SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });
