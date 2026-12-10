// Planning for Ingot's own address lookup table. A lookup table is an on-chain list of addresses that
// a transaction can then name in one byte each instead of 32; the launch transaction with a WBTC first
// buy only fits in Solana's 1,232 bytes that way. The server says which addresses are wanted, the
// keeper keeps a table that holds them, and this file decides what has to be sent to get there.

/** A table holds at most 256 addresses. */
export const TABLE_CAPACITY = 256;
/** Addresses added per transaction: 20 x 32 bytes leaves room for the rest of the transaction. */
export const EXTEND_BATCH = 20;

export interface TablePlan {
  /** True when a new table has to be created: none exists, ours cannot be extended, or it is full. */
  create: boolean;
  /** Addresses to add, in batches of one transaction each. Empty when the table already has everything. */
  batches: string[][];
}

/**
 * What it takes for a table to hold every wanted address.
 * `have` is the current table's contents, or null when there is no usable table.
 * `canExtend` is false when the table exists but someone else (or nobody) is its authority.
 */
export function planTable(wanted: string[], have: string[] | null, canExtend = true): TablePlan {
  const unique = [...new Set(wanted)];
  if (unique.length > TABLE_CAPACITY) throw new Error(`A lookup table holds ${TABLE_CAPACITY} addresses; ${unique.length} are wanted`);
  const held = new Set(have ?? []);
  let missing = unique.filter((a) => !held.has(a));
  let create = have === null;
  if (!create && missing.length > 0 && (!canExtend || held.size + missing.length > TABLE_CAPACITY)) {
    create = true;
    missing = unique;
  }
  if (create) missing = unique;
  const batches: string[][] = [];
  for (let i = 0; i < missing.length; i += EXTEND_BATCH) batches.push(missing.slice(i, i + EXTEND_BATCH));
  return { create, batches };
}

/** Rent a table of `count` addresses locks up, in lamports (56-byte header + 32 bytes each, at the standard rate). */
export const tableRentLamports = (count: number) => (128 + 56 + 32 * count) * 6960;
