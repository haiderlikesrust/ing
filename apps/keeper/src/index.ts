// Ingot keeper: the only process that can move funds.
//
// Every cycle, for every launch:
//   1. confirm   pending launches: is the coin on-chain with the pair it was
//                launched on (WBTC at 1%, or SOL at pump.fun's own rate) and
//                our sealed fee wallet as creator? Then mining opens.
//   2. buyback   sweep + collect the creator fee (WBTC or SOL), buy the coin
//                with all of it, move the coins into the vault, log it.
//   3. release   for each oracle-signed epoch release: recompute the SHA3 Merkle
//                root from the allocations, check policy, co-sign (ML-DSA-87),
//                then pay miners from the vault.
//   4. rotate    move the vault to a fresh sealed address on a schedule.
//
// The full cycle runs every KEEPER_INTERVAL_SECONDS. In between, step 3 alone
// runs every PAYOUT_INTERVAL_SECONDS, because a payout round closes every minute.
//
// DRY_RUN=1 (the default) simulates every transaction and changes nothing.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AddressLookupTableProgram, PublicKey, type Keypair } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getMint } from '@solana/spl-token';
import BN from 'bn.js';
import {
  OnlinePumpSdk, PUMP_SDK, bondingCurvePda, canonicalPumpPoolPdaWithQuote, getBuyV3TokenAmountFromQuoteAmount, normalizeQuoteMint,
} from '@pump-fun/pump-sdk';
import { OnlinePumpAmmSdk, PUMP_AMM_SDK } from '@pump-fun/pump-sdk/swap';
import { b64, canonical, merkleRoot, sign, verify, type SealedBox, type Signed } from '../../../packages/pq/src/index.ts';
import { allocationLeaf, type ReleasePayload } from '../../server/src/epochs.ts';
import { isSolMint, quoteOf } from '../../../packages/coin/src/quotes.ts';
import { planTable, tableRentLamports } from '../../../packages/coin/src/lookup.ts';
import { config } from './config.ts';
import { createClient } from './client.ts';
import { gasWallet, readVaults, unlock, writeVaults, type Custody } from './keys.ts';
import { closeTokenAccountIx, connection, log, send, slotForNewTable, tokenBalance, topUpIx, transferIxs } from './chain.ts';

const custody = unlock();
const api = createClient(custody.guardian);
const pub = JSON.parse(readFileSync(config.publicKeysPath, 'utf8'));
const ledgerPk = b64.dec(pub.ledger.publicKey);
const gas = gasWallet(custody);
const pump = new OnlinePumpSdk(connection);
const amm = new OnlinePumpAmmSdk(connection);

interface LaunchRow {
  id: string;
  mint: string | null;
  status: string;
  decimals: number;
  quote_mint: string;
  creator_fee_bps: number;
  fee_wallet: string | null;
  fee_wallet_sealed: string | null;
  vault_address: string | null;
  created_at: number;
}

const withGas = <T>(fn: (g: Keypair) => Promise<T>) => custody.withKey(gas.sealed, fn);

/** The pair a launch was made on. Only the two pairs Ingot offers are ever handled. */
function pairOf(l: LaunchRow) {
  const sol = isSolMint(l.quote_mint);
  if (!sol && l.quote_mint !== config.quoteMint) throw new Error(`${l.id}: unknown quote ${l.quote_mint}`);
  return { sol, symbol: quoteOf(l.quote_mint).symbol, quoteMint: sol ? NATIVE_MINT : new PublicKey(config.quoteMint) };
}

// ------------------------------------------------------------------ 1. confirm

async function confirmLaunch(l: LaunchRow) {
  if (!l.mint || !l.fee_wallet) return;
  const mint = new PublicKey(l.mint);
  const info = await connection.getAccountInfo(bondingCurvePda(mint));
  if (!info) {
    if (Date.now() - l.created_at > config.pendingTimeoutHours * 3600_000) {
      log(`${l.id}: create never landed, rejecting`);
      if (!config.dryRun) await api.post('/api/keeper/confirm-launch', { id: l.id, ok: false, reason: 'create transaction never landed' });
    }
    return;
  }
  const bc = PUMP_SDK.decodeBondingCurve(info);
  const pair = pairOf(l);
  // WBTC coins store the 1% we set. A SOL coin stores 0: pump.fun pays its own schedule rate.
  const expectedFeeBps = pair.sol ? 0 : config.creatorFeeBps;
  const problems: string[] = [];
  if (!bc.creator.equals(new PublicKey(l.fee_wallet))) problems.push(`creator is ${bc.creator.toBase58()}, not our fee wallet`);
  if (!normalizeQuoteMint(bc.quoteMint).equals(pair.quoteMint)) problems.push(`quote is ${bc.quoteMint.toBase58()}, not ${pair.symbol}`);
  if (bc.creatorFeeBps.toNumber() !== expectedFeeBps) problems.push(`creator fee is ${bc.creatorFeeBps.toString()} bps, expected ${expectedFeeBps}`);
  if (bc.isHolderReward || bc.isCashbackCoin) problems.push('holder-reward / cashback coin');
  const { decimals } = await getMint(connection, mint, 'confirmed', TOKEN_2022_PROGRAM_ID);
  const ok = problems.length === 0;
  log(`${l.id}: on-chain check ${ok ? 'passed → live' : 'FAILED: ' + problems.join('; ')}`);
  if (!config.dryRun)
    await api.post('/api/keeper/confirm-launch', {
      id: l.id, ok, decimals, reason: problems.join('; ') || null, creator: bc.creator.toBase58(), quoteMint: bc.quoteMint.toBase58(),
    });
}

// ------------------------------------------------------------------ vault helpers

async function ensureVault(l: LaunchRow) {
  const v = readVaults(l.id);
  if (v.current) return v.current;
  const { keypair, sealed, sealedHash } = custody.sealNew(`vault:${l.id}:${v.retired.length}`);
  const rec = { address: keypair.publicKey.toBase58(), sealed, sealedHash, createdAt: Date.now() };
  keypair.secretKey.fill(0);
  if (config.dryRun) {
    log(`${l.id}: [dry-run] would create vault ${rec.address}`);
    return rec;
  }
  writeVaults(l.id, { ...v, current: rec });
  await api.post('/api/keeper/vault', { id: l.id, address: rec.address, balance: '0', sealedKeyHash: sealedHash, sealed });
  log(`${l.id}: new vault ${rec.address} (sealed to ML-KEM-1024 ${pub.vaultKem.fingerprint})`);
  return rec;
}

async function reportVault(l: LaunchRow) {
  const v = readVaults(l.id).current;
  if (!v || !l.mint || config.dryRun) return;
  const balance = await tokenBalance(new PublicKey(v.address), new PublicKey(l.mint));
  await api.post('/api/keeper/vault', { id: l.id, address: v.address, balance: balance.toString(), sealedKeyHash: v.sealedHash, sealed: v.sealed });
}

// ------------------------------------------------------------------ 2. buyback

async function buyback(l: LaunchRow) {
  if (!l.mint || !l.fee_wallet_sealed) return;
  const mint = new PublicKey(l.mint);
  const { sol, symbol, quoteMint } = pairOf(l);
  const unit = sol ? 'lamports' : `${symbol} units`;
  const quoteTokenProgram = sol ? TOKEN_PROGRAM_ID : await pump.fetchQuoteTokenProgram(quoteMint);
  // On a SOL pair the fee wallet's SOL is both the fees and its own rent money. This much always stays.
  const reserve = BigInt(config.feeWalletMinLamports);
  const sealed: SealedBox = JSON.parse(l.fee_wallet_sealed);
  const vault = await ensureVault(l);

  await withGas((g) =>
    custody.withKey(sealed, async (fee) => {
      if (fee.publicKey.toBase58() !== l.fee_wallet) throw new Error(`${l.id}: sealed fee wallet does not match`);
      const state = await pump.fetchBuyState(mint, fee.publicKey, TOKEN_2022_PROGRAM_ID, quoteMint);
      const bc = state.bondingCurve;

      // On a SOL pair the gas wallet funds the reserve first, so no fee is ever spent on rent.
      if (sol) {
        const have = BigInt(await connection.getBalance(fee.publicKey));
        if (have < reserve) await send([topUpIx(g.publicKey, fee.publicKey, Number(reserve - have))], g);
      }

      // a) sweep fees still sitting on the curve/pool into the creator vault, then collect them
      const claim = [];
      if (!bc.complete && bc.creatorFee.gtn(0))
        claim.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: g.publicKey, mint, creator: fee.publicKey, quoteMint, quoteTokenProgram }));
      if (bc.complete)
        claim.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: g.publicKey, mint, coinCreator: fee.publicKey, quoteMint, quoteTokenProgram }));
      claim.push(...(await pump.collectCoinCreatorFeeV2Instructions(fee.publicKey, quoteMint, quoteTokenProgram, g.publicKey)));
      let claimTx: string | null = null;
      try {
        claimTx = await send(claim, g, [fee]);
        log(`${l.id}: fee claim ${claimTx}`);
      } catch (e: any) {
        log(`${l.id}: fee claim skipped (${e.message})`);
      }

      // b) spend everything the fee wallet collected on the coin: all its WBTC, or all its SOL above the reserve
      const lamports = BigInt(await connection.getBalance(fee.publicKey));
      const quoteIn = sol ? (lamports > reserve ? lamports - reserve : 0n) : await tokenBalance(fee.publicKey, quoteMint, quoteTokenProgram);
      const min = sol ? config.minBuybackLamports : config.minBuybackQuote;
      if (quoteIn < min) {
        log(`${l.id}: ${quoteIn} ${unit} waiting, below the minimum buyback of ${min}`);
        return;
      }
      if (!sol && lamports < reserve) await send([topUpIx(g.publicKey, fee.publicKey, config.feeWalletTopUpLamports)], g);

      const before = await tokenBalance(fee.publicKey, mint);
      // A pool buy with SOL wraps the amount plus the slippage allowance, so on a graduated SOL coin
      // the buy is sized to keep that total within what was collected. The rest waits for the next round.
      const spend = sol && bc.complete ? (quoteIn * 10_000n) / (10_000n + BigInt(Math.ceil(config.slippage * 100))) : quoteIn;
      const quoteAmount = new BN(spend.toString());
      let buyIxs;
      let expected: bigint;
      if (!bc.complete) {
        const [global, feeConfig] = await Promise.all([pump.fetchGlobal(), pump.fetchFeeConfig()]);
        const amount = getBuyV3TokenAmountFromQuoteAmount({
          global, feeConfig, mintSupply: bc.tokenTotalSupply, bondingCurve: bc, amount: quoteAmount,
          curveBaseTokenBalance: state.curveBaseTokenBalance, quoteTransferFee: state.quoteTransferFee,
        });
        expected = BigInt(amount.toString());
        buyIxs = await PUMP_SDK.buyExactQuoteInV3Instructions({
          bondingCurve: bc, associatedUserAccountInfo: state.associatedUserAccountInfo, mint, user: fee.publicKey,
          amount, quoteAmount, slippage: config.slippage, tokenProgram: TOKEN_2022_PROGRAM_ID, quoteTokenProgram,
        });
      } else {
        const swapState = await amm.swapSolanaState(canonicalPumpPoolPdaWithQuote(mint, quoteMint), fee.publicKey);
        buyIxs = await PUMP_AMM_SDK.buyQuoteInput(swapState, quoteAmount, config.slippage);
        expected = 0n;
      }
      const buyTx = await send(buyIxs, g, [fee], 500_000);
      const after = config.dryRun ? before + expected : await tokenBalance(fee.publicKey, mint);
      const tokensOut = after - before;
      log(`${l.id}: bought ${tokensOut} base units with ${spend} ${unit} · ${buyTx}`);

      // c) freeze them: fee wallet -> vault
      const all = config.dryRun ? tokensOut : await tokenBalance(fee.publicKey, mint);
      if (all > 0n && !config.dryRun) {
        const moveTx = await send(transferIxs({ gas: g.publicKey, mint, from: fee.publicKey, to: new PublicKey(vault.address), amount: all, decimals: l.decimals }), g, [fee]);
        log(`${l.id}: ${all} moved into vault ${vault.address} · ${moveTx}`);
      }
      if (!config.dryRun) await api.post('/api/keeper/buyback', { id: l.id, quoteIn: spend.toString(), tokensOut: tokensOut.toString(), tx: buyTx, feeClaimTx: claimTx });
    }),
  );
}

// ------------------------------------------------------------------ 3. releases

interface ReleaseRow {
  id: string;
  status: 'proposed' | 'approved';
  oracle: Signed<ReleasePayload>;
  guardian: Signed<ReleasePayload> | null;
  allocations: { address: string; amount: string; leaf_index: number; paid_tx: string | null }[];
}

function checkRelease(r: ReleaseRow, launches: Map<string, LaunchRow>): string | null {
  const p = r.oracle.payload;
  if (!verify(ledgerPk, 'release', r.oracle)) return 'oracle ML-DSA-87 signature invalid';
  const l = launches.get(p.launchId);
  if (!l) return 'unknown launch';
  if (p.mint !== l.mint) return 'mint mismatch';
  const allocs = [...r.allocations].sort((a, b) => a.leaf_index - b.leaf_index);
  const root = merkleRoot(allocs.map((a) => allocationLeaf({ launchId: p.launchId, epoch: p.epoch, address: a.address, amount: a.amount })));
  if (root !== p.merkleRoot) return 'Merkle root does not match allocations';
  const total = allocs.reduce((s, a) => s + BigInt(a.amount), 0n);
  if (total.toString() !== p.total || allocs.length !== p.recipients) return 'totals do not match';
  return null;
}

/** Dry run never approves, so the same releases come back every time: say each one once. */
const dryLogged = new Set<string>();

async function releases(launches: Map<string, LaunchRow>, list?: ReleaseRow[]) {
  list ??= await api.get<ReleaseRow[]>('/api/keeper/releases');
  for (const r of list) {
    if (config.dryRun) {
      if (dryLogged.has(r.id)) continue;
      dryLogged.add(r.id);
    }
    const p = r.oracle.payload;
    const l = launches.get(p.launchId);
    const problem = checkRelease(r, launches);
    if (problem) {
      log(`release ${r.id.slice(0, 8)} (${p.launchId} #${p.epoch}): REJECT ${problem}`);
      if (!config.dryRun) await api.post('/api/keeper/approve', { id: r.id, reject: problem });
      continue;
    }
    if (!l?.mint) {
      log(`release ${r.id.slice(0, 8)} (${p.launchId} #${p.epoch}): oracle signature ✓ Merkle root ✓ · demo launch, nothing on-chain to pay`);
      continue;
    }
    const vault = readVaults(l.id).current;
    if (!vault) continue;
    const balance = await tokenBalance(new PublicKey(vault.address), new PublicKey(l.mint));
    if (BigInt(p.total) * 10_000n > balance * config.maxReleaseBps) {
      log(`release ${r.id.slice(0, 8)}: ${p.total} exceeds ${config.maxReleaseBps} bps of vault ${balance}, holding`);
      continue;
    }

    if (r.status === 'proposed') {
      const guardian = sign(custody.guardian, 'release', p);
      log(`release ${r.id.slice(0, 8)} (${l.id} #${p.epoch}): root ✓ policy ✓ → guardian co-signs`);
      if (config.dryRun) continue;
      await api.post('/api/keeper/approve', { id: r.id, guardian });
      r.guardian = guardian;
    }
    if (!r.guardian || canonical(r.guardian.payload) !== canonical(p) || !verify(custody.guardian.publicKey, 'release', r.guardian)) continue;

    const unpaid = r.allocations.filter((a) => !a.paid_tx);
    const mint = new PublicKey(l.mint);
    await withGas((g) =>
      custody.withKey(vault.sealed, async (vk) => {
        if (vk.publicKey.toBase58() !== vault.address) throw new Error('vault key mismatch');
        for (let i = 0; i < unpaid.length; i += 5) {
          const batch = unpaid.slice(i, i + 5);
          const ixs = batch.flatMap((a) => transferIxs({ gas: g.publicKey, mint, from: vk.publicKey, to: new PublicKey(a.address), amount: BigInt(a.amount), decimals: l.decimals }));
          const tx = await send(ixs, g, [vk]);
          log(`release ${r.id.slice(0, 8)}: paid ${batch.length} miners · ${tx}`);
          if (!config.dryRun) await api.post('/api/keeper/paid', { id: r.id, payments: batch.map((a) => ({ address: a.address, tx })) });
        }
      }),
    );
  }
}

// ------------------------------------------------------------------ 4. rotation

async function rotate(l: LaunchRow, pendingRelease: boolean) {
  if (!l.mint || pendingRelease) return;
  const v = readVaults(l.id);
  if (!v.current || Date.now() - v.current.createdAt < config.rotateHours * 3600_000) return;
  const mint = new PublicKey(l.mint);
  const old = v.current;
  const balance = await tokenBalance(new PublicKey(old.address), mint);
  const next = custody.sealNew(`vault:${l.id}:${v.retired.length + 1}`);
  const nextAddr = next.keypair.publicKey;
  next.keypair.secretKey.fill(0);

  await withGas((g) =>
    custody.withKey(old.sealed, async (ok) => {
      const ixs = [
        ...(balance > 0n ? transferIxs({ gas: g.publicKey, mint, from: ok.publicKey, to: nextAddr, amount: balance, decimals: l.decimals }) : []),
        ...(balance > 0n ? [closeTokenAccountIx({ mint, owner: ok.publicKey, rentTo: g.publicKey })] : []),
      ];
      const tx = ixs.length ? await send(ixs, g, [ok]) : null;
      log(`${l.id}: vault rotated ${old.address} → ${nextAddr.toBase58()} (${balance}) · ${tx}`);
      if (config.dryRun) return;
      const rec = { address: nextAddr.toBase58(), sealed: next.sealed, sealedHash: next.sealedHash, createdAt: Date.now() };
      writeVaults(l.id, { current: rec, retired: [...v.retired, { ...old, retiredAt: Date.now(), sweepTx: tx }] });
      await api.post('/api/keeper/vault', { id: l.id, address: rec.address, balance: balance.toString(), sealedKeyHash: rec.sealedHash, sealed: rec.sealed, tx });
    }),
  );
}

// ------------------------------------------------------------------ our own lookup table

const tableFile = resolve(config.secretsDir, 'lookup-table.json');
let tableNoted = '';
const noteOnce = (text: string) => {
  if (tableNoted !== text) log(text);
  tableNoted = text;
};

/**
 * Keeps Ingot's own address lookup table holding every account the server says a launch names, so a
 * launch with a WBTC first buy fits in one transaction without leaning on tables other people run.
 * The gas wallet pays the rent (under 0.01 SOL, once) and is the table's authority, so the table can
 * be extended when pump.fun changes its accounts. Nothing is sent when the table is already complete.
 */
async function ensureLookupTable() {
  const { address, wanted } = await api.get<{ address: string | null; wanted: string[] }>('/api/keeper/lookup-table');
  if (wanted.length === 0) return;
  const gasKey = new PublicKey(gas.address);

  // A table this keeper made is also written down here, so one the server never heard of is not made twice.
  const remembered = existsSync(tableFile) ? String(JSON.parse(readFileSync(tableFile, 'utf8')).address) : null;
  const known = address ?? remembered;
  let table = known ? new PublicKey(known) : null;
  let have: string[] | null = null;
  let canExtend = true;
  if (table) {
    const onChain = (await connection.getAddressLookupTable(table)).value;
    if (onChain && onChain.isActive()) {
      have = onChain.state.addresses.map((a) => a.toBase58());
      canExtend = onChain.state.authority?.equals(gasKey) ?? false;
    }
  }
  if (have && known !== address && !config.dryRun) await registerTable(known!);
  const plan = planTable(wanted, have, canExtend);
  if (!plan.create && plan.batches.length === 0) return noteOnce(`lookup table ${known} holds all ${wanted.length} launch accounts`);

  const adding = plan.batches.flat().length;
  const need = (plan.create ? tableRentLamports(adding) : 32 * 6960 * adding) + 200_000 * plan.batches.length;
  const balance = await connection.getBalance(gasKey);
  if (balance < need) {
    return noteOnce(`lookup table: the gas wallet needs ${(need / 1e9).toFixed(4)} SOL to ${plan.create ? 'create our own table' : `add ${adding} accounts`} (it has ${(balance / 1e9).toFixed(4)}). Until then launches use the public tables.`);
  }
  if (config.dryRun && tableNoted.startsWith('[dry-run] lookup table')) return; // simulated once already

  await withGas(async (g) => {
    const batches = [...plan.batches];
    if (plan.create) {
      // the table's address comes from its authority and a recent slot, so it is known before it exists
      const recentSlot = await slotForNewTable();
      const [createIx, created] = AddressLookupTableProgram.createLookupTable({ authority: g.publicKey, payer: g.publicKey, recentSlot });
      const first = batches.shift() ?? [];
      const tx = await send([createIx, AddressLookupTableProgram.extendLookupTable({ lookupTable: created, authority: g.publicKey, payer: g.publicKey, addresses: first.map((a) => new PublicKey(a)) })], g);
      table = created;
      if (!config.dryRun) log(`lookup table ${created.toBase58()} created with ${first.length} accounts (${tx})`);
      // write it down and tell the server at once: if a later step fails, the next round finishes this table instead of making another
      if (!config.dryRun) {
        writeFileSync(tableFile, JSON.stringify({ address: created.toBase58() }));
        await registerTable(created.toBase58());
      }
      // in a dry run the table does not exist, so adding more to it cannot be simulated
      if (config.dryRun) return;
    }
    for (const batch of batches) {
      const tx = await send([AddressLookupTableProgram.extendLookupTable({ lookupTable: table!, authority: g.publicKey, payer: g.publicKey, addresses: batch.map((a) => new PublicKey(a)) })], g);
      log(`lookup table ${table!.toBase58()}: added ${batch.length} accounts (${tx})`);
    }
  });
  if (config.dryRun) noteOnce(`[dry-run] lookup table: would ${plan.create ? 'create our own table with' : 'add'} ${adding} accounts`);
}

/** The server checks the table on-chain before it accepts it, and a new table takes a moment to show up. */
async function registerTable(address: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await api.post('/api/keeper/lookup-table', { address });
    } catch (e) {
      if (attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

// ------------------------------------------------------------------ loop

let gasKept = false;
async function cycle() {
  // The server keeps a sealed copy of every wallet key, so the keeper's disk is not the only one.
  if (!gasKept) await safe('gas wallet copy', async () => void (await api.post('/api/keeper/gas', gas), (gasKept = true)));
  await safe('lookup table', ensureLookupTable);
  const rows = await api.get<LaunchRow[]>('/api/keeper/launches');
  const launches = new Map(rows.map((r) => [r.id, r]));
  for (const l of rows.filter((r) => r.status === 'pending')) await safe(`confirm ${l.id}`, () => confirmLaunch(l));
  for (const l of rows.filter((r) => r.status === 'live' && r.mint)) {
    await safe(`buyback ${l.id}`, () => buyback(l));
    await safe(`report ${l.id}`, () => reportVault(l));
  }
  await safe('releases', () => releases(launches));
  const open = new Set((await api.get<ReleaseRow[]>('/api/keeper/releases')).map((r) => r.oracle.payload.launchId));
  for (const l of rows.filter((r) => r.status === 'live' && r.mint)) await safe(`rotate ${l.id}`, () => rotate(l, open.has(l.id)));
}

/**
 * Between full rounds, every few seconds: check launches that are waiting for their create
 * transaction, so a new coin opens for mining right after it lands, and pay any release that is waiting.
 */
async function payouts() {
  const rows = await api.get<LaunchRow[]>('/api/keeper/launches');
  for (const l of rows.filter((r) => r.status === 'pending')) await safe(`confirm ${l.id}`, () => confirmLaunch(l));
  const list = await api.get<ReleaseRow[]>('/api/keeper/releases');
  if (list.length === 0) return;
  await releases(new Map(rows.map((r) => [r.id, r])), list);
}

async function safe(what: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e: any) {
    log(`${what}: ${e.message}`);
  }
}

log(`Ingot keeper ${config.dryRun ? '(DRY RUN: simulating only)' : '(LIVE)'}`);
log(`  server ${config.serverUrl} · rpc ${new URL(config.rpcUrl).host}`);
log(`  guardian ML-DSA-87 ${pub.guardian.fingerprint} · vault seal ML-KEM-1024 ${pub.vaultKem.fingerprint}`);
log(`  gas wallet ${gas.address}  ← fund with a little SOL for network fees`);
const once = process.argv.includes('--once');
let lastFull = 0;
do {
  if (Date.now() - lastFull >= config.intervalSeconds * 1000) {
    lastFull = Date.now();
    await safe('cycle', cycle);
  } else {
    await safe('payouts', payouts);
  }
  if (!once) await new Promise((r) => setTimeout(r, Math.min(config.payoutSeconds, config.intervalSeconds) * 1000));
} while (!once);
