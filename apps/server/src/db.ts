import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS launches (
      id              TEXT PRIMARY KEY,
      mint            TEXT UNIQUE,
      name            TEXT NOT NULL,
      symbol          TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      image_url       TEXT NOT NULL DEFAULT '',
      quote_mint      TEXT NOT NULL,
      creator_fee_bps INTEGER NOT NULL,
      decimals        INTEGER NOT NULL DEFAULT 6,
      status          TEXT NOT NULL,            -- pending | live | paused | failed
      epoch_seconds   INTEGER NOT NULL,
      emission_bps    INTEGER NOT NULL,         -- share of free vault balance released per epoch
      epoch           INTEGER NOT NULL DEFAULT 0,
      epoch_started   INTEGER NOT NULL,
      vault_address   TEXT,
      vault_balance   TEXT NOT NULL DEFAULT '0', -- raw token units, as last reported by the keeper
      vault_reported  INTEGER,
      fee_wallet      TEXT,                     -- pump.fun "creator": receives the 1% fee in WBTC
      fee_wallet_sealed TEXT,                   -- its secret key, sealed to the vault ML-KEM-1024 key
      launcher        TEXT,                     -- wallet that paid for the create
      create_tx       TEXT,
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS challenges (
      id         TEXT PRIMARY KEY,
      launch_id  TEXT NOT NULL,
      address    TEXT NOT NULL,
      seed       TEXT NOT NULL,
      bits       INTEGER NOT NULL,
      ip         TEXT NOT NULL,
      issued_at  INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      shares     INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS challenges_ip ON challenges(ip, issued_at);

    CREATE TABLE IF NOT EXISTS shares (
      challenge_id TEXT NOT NULL,
      nonce        INTEGER NOT NULL,
      at           INTEGER NOT NULL,
      PRIMARY KEY (challenge_id, nonce)
    );

    CREATE TABLE IF NOT EXISTS work (
      launch_id TEXT NOT NULL,
      epoch     INTEGER NOT NULL,
      address   TEXT NOT NULL,
      units     REAL NOT NULL,
      shares    INTEGER NOT NULL,
      last_at   INTEGER NOT NULL,
      PRIMARY KEY (launch_id, epoch, address)
    );

    CREATE TABLE IF NOT EXISTS epochs (
      launch_id   TEXT NOT NULL,
      epoch       INTEGER NOT NULL,
      started_at  INTEGER NOT NULL,
      closed_at   INTEGER NOT NULL,
      total_work  REAL NOT NULL,
      reward      TEXT NOT NULL,
      merkle_root TEXT NOT NULL,
      miners      INTEGER NOT NULL,
      PRIMARY KEY (launch_id, epoch)
    );

    CREATE TABLE IF NOT EXISTS allocations (
      launch_id  TEXT NOT NULL,
      epoch      INTEGER NOT NULL,
      address    TEXT NOT NULL,
      amount     TEXT NOT NULL,
      work       REAL NOT NULL,
      leaf_index INTEGER NOT NULL,
      paid_tx    TEXT,
      PRIMARY KEY (launch_id, epoch, address)
    );

    CREATE INDEX IF NOT EXISTS allocations_unpaid ON allocations(launch_id) WHERE paid_tx IS NULL;
    CREATE INDEX IF NOT EXISTS allocations_address ON allocations(address);

    -- Each miner's closest hash to a real Bitcoin block (most leading zero bits).
    CREATE TABLE IF NOT EXISTS btc_best (
      address   TEXT PRIMARY KEY,
      bits      INTEGER NOT NULL,
      hash      TEXT NOT NULL,
      height    INTEGER NOT NULL,
      launch_id TEXT NOT NULL,
      at        INTEGER NOT NULL
    );

    -- Small facts the server keeps between restarts, such as the address of our own lookup table.
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS releases (
      id         TEXT PRIMARY KEY,
      launch_id  TEXT NOT NULL,
      epoch      INTEGER NOT NULL,
      payload    TEXT NOT NULL,   -- canonical release payload
      oracle_sig TEXT NOT NULL,   -- Signed<> JSON
      guardian_sig TEXT,          -- Signed<> JSON, set when the keeper co-signs
      status     TEXT NOT NULL    -- proposed | approved | paid | rejected
    );

    CREATE TABLE IF NOT EXISTS buybacks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      launch_id  TEXT NOT NULL,
      quote_in   TEXT NOT NULL,
      tokens_out TEXT NOT NULL,
      tx         TEXT NOT NULL,
      at         INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ledger (
      seq        INTEGER PRIMARY KEY,
      kind       TEXT NOT NULL,
      body       TEXT NOT NULL,
      prev_hash  TEXT NOT NULL,
      hash       TEXT NOT NULL,
      signed     TEXT NOT NULL,
      at         INTEGER NOT NULL
    );

    -- A copy of every sealed wallet key the keeper makes (vaults, gas wallet). Only the holder of the
    -- vault ML-KEM secret can open one; the copy means losing the keeper's disk does not lose a vault.
    CREATE TABLE IF NOT EXISTS sealed_keys (
      address     TEXT PRIMARY KEY,
      role        TEXT NOT NULL,            -- vault | gas
      launch_id   TEXT,
      sealed      TEXT NOT NULL,            -- JSON SealedBox
      sealed_hash TEXT NOT NULL,
      at          INTEGER NOT NULL
    );

    -- coin pictures uploaded at launch; id is the first 32 hex characters of SHA3-256(bytes)
    CREATE TABLE IF NOT EXISTS images (
      id    TEXT PRIMARY KEY,
      mime  TEXT NOT NULL,
      ext   TEXT NOT NULL,
      bytes BLOB NOT NULL,
      size  INTEGER NOT NULL,
      at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS keeper_nonces (
      nonce TEXT PRIMARY KEY,
      at    INTEGER NOT NULL
    );
  `);
  // Columns added after the first release. Older code ignores them, so a rollback still works.
  addColumn(db, 'launches', 'website', "TEXT NOT NULL DEFAULT ''");
  // Bitcoin ticket: the 76-byte block header a challenge was issued on, and what the pool needs to take a share for it
  addColumn(db, 'challenges', 'btc_header', 'TEXT');
  addColumn(db, 'challenges', 'btc_job', 'TEXT');
  addColumn(db, 'launches', 'twitter', "TEXT NOT NULL DEFAULT ''"); // handle without the @
  return db;
}

function addColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const has = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export type Db = ReturnType<typeof openDb>;
