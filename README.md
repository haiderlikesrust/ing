# Ingot

**Stacked by fees. Mined by work.** · [ingot.one](https://ingot.one)

A mined-launch launchpad for pump.fun. Every coin:

1. **Launches on pump.fun** through pump.fun's own `create_v2`. The creator picks the pair:
   **WBTC** (`3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh`, a pump.fun custom quote) with a fixed
   **1% creator fee**, or **SOL** at pump.fun's own creator fee (0.30% when this was written).
   The pump.fun *creator* is a fresh Ingot fee wallet, not the person launching.
2. **Fees buy back.** The keeper claims the creator fee (WBTC or SOL) and spends all of it on the coin.
3. **Stacked in the vault.** Bought coins go into a vault whose key is sealed with ML-KEM-1024. The vault rotates
   to a fresh address on a schedule, and every release needs two ML-DSA-87 signatures.
4. **Mined out by hashing.** Browsers do SHA-256d proof-of-work. Every epoch, a slice of the vault (2% by
   default) is split between miners by work done.

There is **no on-chain program**. Ingot only uses pump.fun's program, the SPL token programs and off-chain
services.

## Post-quantum coverage

| Layer | Primitive | Status |
|---|---|---|
| Mining challenges (checked in the browser before hashing) | ML-DSA-65 | post-quantum |
| Proof of work | SHA-256d (Grover ⇒ at most quadratic speed-up) | post-quantum |
| Public ledger (hash chain + per-entry signature) | SHA3-256 + ML-DSA-87 | post-quantum |
| Epoch allocations | SHA3-256 Merkle tree | post-quantum |
| Vault release approval | 2-of-2 ML-DSA-87 (oracle + guardian) | post-quantum |
| Keeper ↔ server API | ML-DSA-87 per request, replay-protected | post-quantum |
| Vault / fee-wallet / gas-wallet keys at rest | ML-KEM-1024 + AES-256-GCM | post-quantum |
| ML-KEM secret at rest | scrypt + AES-256-GCM (256-bit) | post-quantum |
| Vault exposure window | scheduled rotation to a fresh address | mitigated |
| Browser transport | TLS 1.3 hybrid X25519MLKEM768 (host-dependent, e.g. Cloudflare) | mitigated |
| **Solana accounts and transaction signatures** | **Ed25519** | **classical, can't change without an on-chain program** |

The last row is the honest limit. On Solana an address *is* an Ed25519 public key, so a large quantum computer
could derive the private key of any funded address. Ingot shrinks that exposure (keys sealed at rest, vault
rotation, no key held in plaintext longer than one transaction) but can't remove it without a program.

## Layout

```
packages/pq/          ML-DSA, ML-KEM sealing, SHA3 Merkle, PoW, passphrase wrap (noble, audited libs)
packages/coin/        pairs, links, and Bitcoin block headers (btc.ts) with the fast mining loop (btcminer.ts)
apps/server/          public API: mining pool, epochs, signed ledger, launch builder, keeper API
apps/web/             React site: launches, browser miner (Web Workers), launch flow, ledger verifier
apps/keeper/          the only process that moves funds: confirm → buyback → release → rotate
scripts/keygen.ts     generates every key
deploy/, Dockerfile   one container image for the server and the keeper (docs/DOKPLOY.md)
tests/                node --test
```

## Run locally (demo, no mainnet)

```bash
npm install
VAULT_PASSPHRASE='at-least-16-characters' npm run keygen   # once
npm run build
npm run demo        # http://localhost:8787: two simulated launches, 2-minute epochs
```

For UI work, run `npm run web` (Vite on :5173, proxies `/api` to :8787) alongside `npm run demo`.

## Deploy

**On Dokploy, with zero-downtime updates:** follow [docs/DOKPLOY.md](docs/DOKPLOY.md). The server starts each new
version next to the old one and hands the database over, so the site and the miners stay up through an update.

**By hand.** Server (public host, behind Cloudflare or nginx with TLS):

```bash
cp .env.example .env    # set PUBLIC_URL, RPC_URL, TRUST_PROXY=1
npm run build && npm start
```

The server holds only `secrets/oracle.json` (challenge + ledger signing keys) and `config/public-keys.json`.
It can **create** fee wallets but can never **spend** from them, because it never has the ML-KEM secret.

**Keeper** (a separate, locked-down machine):

- Copy `secrets/guardian.json`, `secrets/vault-kem.json` and `config/public-keys.json`. Set `VAULT_PASSPHRASE`,
  `SERVER_URL` and `RPC_URL`.
- `npm run keeper -- --once` first. It prints the gas wallet address; fund it with a little SOL for network fees
  (about 0.012 SOL of it goes once into our own lookup table, see "First buy").
- `DRY_RUN=1` (the default) simulates every transaction and writes nothing. Read the logs, then set `DRY_RUN=0`.

Keep `secrets/` out of git (it's in `.gitignore`) and back up `secrets/vault-kem.json`, `secrets/vaults/` and the
passphrase. **Lose them and the vault funds are gone.**

## Launch flow

1. The browser generates the mint keypair and calls `POST /api/launches/prepare`.
2. The server makes a fee wallet, seals its key to the vault ML-KEM key, and returns an unsigned
   `create_v2` transaction with creator = fee wallet: WBTC quote and `creatorFeeBps = 100`, or SOL with no
   rate, plus an optional first buy in the same transaction (see below).
3. The browser signs with the mint key, and the launcher's wallet signs and sends.
4. The keeper reads the bonding curve. Only if creator, quote and fee all match does the launch go live for mining.

The coin's picture is uploaded with the launch. The browser crops it to a square of at most 512 px; the server
checks it is a real PNG or JPEG under 400 KB and keeps it in the database (`images` table), served at
`/api/images/<hash>.png`. Links to pictures on other hosts are not accepted. A website and an X (Twitter)
handle are optional; both appear on the coin's page and in the metadata pump.fun reads.

**First buy.** The launcher's own buy is in the same transaction that creates the coin, so nobody can buy
ahead of it. On SOL that is a classic transaction. On WBTC, create plus buy is about 1,550 bytes, over the
1,232-byte limit, so the server builds a versioned transaction that names the shared accounts through an
address lookup table (about 1,030 bytes with our own table).

**Our own lookup table.** The server works out which accounts every WBTC launch names (pump.fun's state,
the WBTC mint, the token programs and pump.fun's two sets of fee accounts: 46 today) by building many
made-up launches and keeping what repeats. The keeper asks for that list each round
(`GET /api/keeper/lookup-table`), and when no table of ours holds all of it, its gas wallet creates one or
adds what is missing, then tells the server where it is. It costs about 0.012 SOL of rent once, in three
transactions; after that nothing is sent unless pump.fun changes its accounts, in which case the keeper
adds the new ones by itself. The gas wallet stays the table's authority for that reason. The server
checks a table is on-chain before it accepts it, remembers it across restarts, and shows it as
`lookupTable` in `GET /api/launch-terms`. With `DRY_RUN=1` the keeper only simulates creating it.
Until our table exists, and as a fallback if it ever falls short, launches use two public tables kept by
others (`LOOKUP_TABLES`); a table's contents can only grow, so a transaction built from one is exactly
what it shows, and with no usable table at all a WBTC first buy is simply not offered.

A WBTC first buy can be paid two ways:

- **In WBTC** the launcher already holds.
- **In SOL**, swapped through Jupiter first. `POST /api/swap/prepare` asks Jupiter's `/swap/v2/build` for a
  SOL to WBTC route (no Jupiter fee on that endpoint), puts the instructions in a transaction for the
  launcher's wallet, refuses it if it would need any other signer, and test-runs it. The launcher approves
  the swap, the site waits for it to confirm (`GET /api/tx/<signature>`), then the launch buys with the
  least the swap could return (`SWAP_SLIPPAGE_BPS`, default 1%); anything above that stays in the wallet as
  WBTC. Two approvals, and if the launch fails after the swap the launcher keeps the WBTC and the form
  switches to paying with it. The launcher's public address is sent to Jupiter to build the swap.
  Without `JUPITER_API_KEY` Jupiter allows one request every two seconds from the server, which is enough
  for occasional launches; a free key from Jupiter's developer portal lifts that.

`GET /api/launch-terms` reads pump.fun's live global state. When this was built, WBTC was listed through
pump.fun's quote control and the maximum configurable creator fee was exactly 100 bps (1%).

**Why SOL pairs are not 1%.** pump.fun only stores a creator fee chosen at launch for quotes admitted
through its quote control, such as WBTC. On SOL it ignores the requested rate (the curve stores 0) and pays
the creator its own schedule rate from `FeeConfig.feeTiers`: 30 bps when this was written, and pump.fun
can change it. The site shows each pair's real rate, read live. The keeper accepts a SOL coin only if its
curve is SOL-quoted with a stored fee of 0 and our fee wallet as creator, keeps `FEE_WALLET_MIN_LAMPORTS`
in each SOL fee wallet for rent, and spends every lamport above that on buybacks. `PAIRS=wbtc` turns SOL
pairs off. `node scripts/simulate-launch.ts <address> sol|wbtc [first buy]` simulates either launch on
mainnet and checks the resulting curve; nothing is sent.

## Tunables (`.env`)

`EPOCH_SECONDS` (60), `EMISSION_BPS` (200 = 2% of the free vault balance per round), `MAX_RELEASE_BPS` (500,
guardian cap), `VAULT_ROTATE_HOURS` (24), `MIN_BUYBACK_QUOTE`, `BUYBACK_SLIPPAGE`, `PAYOUT_INTERVAL_SECONDS` (15).
See `.env.example`.

**Payout rounds.** A round (an "epoch" in the code) lasts `EPOCH_SECONDS`. When it closes, `EMISSION_BPS` of
the vault's unallocated coins is split between that round's miners by work, and the keeper pays it within
seconds: it checks for waiting releases every `PAYOUT_INTERVAL_SECONDS`. At 2% a minute half the vault is paid
out in about 34 minutes. Both values are stored on each coin at launch, so changing them only affects coins
launched afterwards. A round that pays nobody (no miners, or an empty vault) writes nothing. A round that
does pay writes four signed ledger entries (epoch, release proposed, approved, paid) plus the release itself,
roughly 40 KB, so a coin mined around the clock adds about 55 MB a day to the database. Each round also costs
the gas wallet one transaction per five miners.

**The Bitcoin ticket.** Set `BTC_PAYOUT_ADDRESS` to a Bitcoin address you control and every share becomes a
real attempt at the current Bitcoin block. The server keeps one Stratum connection to a solo mining pool
(`BTC_POOL`, default `public-pool.io:21496`), which supplies block templates that pay that address. Each
mining challenge then carries a genuine 80-byte Bitcoin header, unique per challenge through the pool's
extranonce, signed with ML-DSA-65 like every challenge. Bitcoin and Ingot both use double SHA-256, so the
browser does the same work as before: a hash with enough zero bits for our difficulty is an Ingot share,
and the server also compares it with Bitcoin's own target. A share that clears the pool's share difficulty
is forwarded to the pool; one that clears Bitcoin's target is a block, which the pool broadcasts and the
server writes to the signed ledger as `bitcoin.block` with the finder's address, coin and round. Each
miner's closest hash is kept (`btc_best`) and shown on the site.

- **Odds.** The network does about 10^21 hashes a second. A thousand browsers at 10 MH/s each would expect
  one block roughly every two million years. The site states this next to the prize; never advertise it as income.
- **Prize.** `BTC_PRIZE_SPLIT` (default `50,40,10`) is the percentage for the finder, for that coin's miners
  in the same round (by work, from the `work` table), and for Ingot. The pool pays one address, so the split
  is paid out **by hand**: it is a promise the site makes, not something the code enforces.
- **No Bitcoin key on any server.** Only the receiving address is configured.
- **Fallbacks.** With no address, or while the pool is unreachable, mining uses Ingot's own puzzle and pays
  exactly the same. Pages opened before the ticket existed keep working the same way. When Bitcoin moves to
  a new block, the next accepted share tells the browser to fetch a fresh header.
- **Limits.** Work is tied to one pool connection: if that connection drops, headers issued on it can no
  longer be submitted (a challenge lives five minutes at most). A header has a 32-bit nonce, so shares on
  Bitcoin headers are capped at 28 zero bits and very fast miners simply submit more of them.
- **Check it.** `npm run bitcoin:check -- <bitcoin address> [pool host:port]` connects exactly as the server
  does, mines on your machine until one hash reaches the pool's share difficulty (a few minutes at
  difficulty 1) and reports whether the pool accepted it. Nothing is spent. `tests/ticket.test.ts` runs
  the whole path against a pool inside the test, including finding a real historical block.

`PLATFORM_TOKEN_MINT` is the platform coin's mint address. When it is set, the site shows the coin in the
navigation bar and above the footer, with a copy button and links to pump.fun and Solscan; if the coin was
launched here, it also links to its mining page. `PLATFORM_TOKEN_SYMBOL` is its ticker (default `INGOT`).
Leave the address empty and the site shows no platform token.

## Before mainnet

- Get the keeper reviewed by someone who didn't write it, then run it in dry-run mode against real launches.
- Use a paid RPC. Public RPC rate limits will make buybacks flaky.
- Mining fairness: difficulty is per challenge and shares are bound to the payout address, but one person can
  still run many machines. That's the point of proof-of-work: rewards follow hashing, not wallet count.
- Users mine only while the launch tab is open and only after pressing **Start**. Never auto-start the miner.
