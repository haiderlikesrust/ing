// Builds the real pump.fun create transaction (WBTC quote, 1% creator fee,
// sealed fee wallet as creator) and SIMULATES it on mainnet. Nothing is signed
// or sent. Usage:  node scripts/simulate-launch.ts <any funded SOL address>

import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { launchTerms, prepareLaunch } from '../apps/server/src/pump.ts';
import { config } from '../apps/server/src/config.ts';

const payer = process.argv[2];
if (!payer) {
  console.error('Pass the address that would pay for the launch (it only needs SOL; nothing is sent).');
  process.exit(1);
}
const connection = new Connection(config.rpcUrl, 'confirmed');
console.log('payer balance (SOL):', (await connection.getBalance(new PublicKey(payer))) / 1e9);
console.log('terms:', await launchTerms());

const mint = Keypair.generate();
const prep = await prepareLaunch({ mint: mint.publicKey.toBase58(), user: payer, name: 'Simulated', symbol: 'SIM', initialBuy: '0' });
const tx = Transaction.from(Buffer.from(prep.transaction, 'base64'));
console.log('mint:', mint.publicKey.toBase58(), '· fee wallet (creator):', prep.feeWallet);
console.log('instructions:', tx.instructions.map((i) => i.programId.toBase58()));

const sim = await connection.simulateTransaction(tx); // no signers => signatures are not checked
console.log(sim.value.err ? 'SIMULATION FAILED' : 'SIMULATION OK', JSON.stringify(sim.value.err), '· CU', sim.value.unitsConsumed);
for (const line of (sim.value.logs ?? []).filter((l) => /Instruction:|error|failed|success/i.test(l)).slice(0, 14)) console.log('  ', line);
process.exit(sim.value.err ? 1 : 0);
