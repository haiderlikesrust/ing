// Builds the real pump.fun create transaction (sealed fee wallet as creator) and SIMULATES it on
// mainnet, then reads the coin's curve as it would be afterwards. Nothing is signed or sent.
//
//   node scripts/simulate-launch.ts <any funded SOL address> [wbtc|sol] [first buy, in base units]

import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import { PUMP_SDK, bondingCurvePda, normalizeQuoteMint } from '@pump-fun/pump-sdk';
import { launchTerms, prepareLaunch } from '../apps/server/src/pump.ts';
import { config } from '../apps/server/src/config.ts';
import { feePercent, quoteOf, type PairKey } from '../packages/coin/src/quotes.ts';

const payer = process.argv[2];
const pair: PairKey = process.argv[3] === 'sol' ? 'sol' : 'wbtc';
const initialBuy = process.argv[4] ?? '0';
if (!payer) {
  console.error('Pass the address that would pay for the launch (it only needs SOL; nothing is sent).');
  process.exit(1);
}
const connection = new Connection(config.rpcUrl, 'confirmed');
console.log('payer balance (SOL):', (await connection.getBalance(new PublicKey(payer))) / 1e9);
for (const t of (await launchTerms()).pairs) {
  console.log(`pair ${t.symbol.padEnd(4)} creator fee ${feePercent(t.creatorFeeBps)} set by ${t.feeSetBy}${t.feeVaries ? ' (varies with market cap)' : ''} · ${t.allowed ? 'accepted' : 'NOT accepted'} by pump.fun`);
}

const mint = Keypair.generate();
const prep = await prepareLaunch({ mint: mint.publicKey.toBase58(), user: payer, name: 'Simulated', symbol: 'SIM', pair, initialBuy });
const raw = Buffer.from(prep.transaction, 'base64');
const versioned = prep.version === 0 ? VersionedTransaction.deserialize(raw) : null;
const tx = versioned ? null : Transaction.from(raw);
console.log(`\nsimulating a ${pair.toUpperCase()} launch${initialBuy === '0' ? '' : ` with a first buy of ${initialBuy} base units`}`);
console.log('mint:', mint.publicKey.toBase58(), '· fee wallet (creator):', prep.feeWallet);
console.log(`${raw.length} bytes ·`, versioned ? `versioned, ${versioned.message.addressTableLookups.length} lookup table(s)` : `legacy · instructions: ${tx!.instructions.map((i) => i.programId.toBase58().slice(0, 8)).join(', ')}`);

// no signers => signatures are not checked; ask for the curve account as the transaction leaves it
const curve = bondingCurvePda(mint.publicKey);
const sim = versioned
  ? await connection.simulateTransaction(versioned, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: 'base64', addresses: [curve.toBase58()] } })
  : await connection.simulateTransaction(tx!, undefined, [curve]);
console.log(sim.value.err ? 'SIMULATION FAILED' : 'SIMULATION OK', JSON.stringify(sim.value.err), '· CU', sim.value.unitsConsumed);
for (const line of (sim.value.logs ?? []).filter((l) => /Instruction:|error|failed|success/i.test(l)).slice(0, 14)) console.log('  ', line);

const after = sim.value.accounts?.[0];
if (!sim.value.err && after) {
  const bc = PUMP_SDK.decodeBondingCurve({ data: Buffer.from(after.data[0], 'base64'), owner: new PublicKey(after.owner), lamports: after.lamports, executable: false } as any);
  const onChainQuote = quoteOf(normalizeQuoteMint(bc.quoteMint).toBase58());
  const checks = {
    'creator is the sealed fee wallet': bc.creator.toBase58() === prep.feeWallet,
    [`quote is ${pair.toUpperCase()}`]: onChainQuote.key === pair && onChainQuote.mint === prep.quoteMint,
    // WBTC stores our 1%. SOL stores 0, which means pump.fun's schedule rate.
    [`stored creator fee is ${pair === 'sol' ? '0 (pump.fun schedule)' : prep.creatorFeeBps + ' bps'}`]: bc.creatorFeeBps.toNumber() === (pair === 'sol' ? 0 : prep.creatorFeeBps),
  };
  for (const [what, ok] of Object.entries(checks)) console.log(ok ? '  ✓' : '  ✗', what);
  if (Object.values(checks).some((ok) => !ok)) process.exit(1);
}
process.exit(sim.value.err ? 1 : 0);
