// Minimal injected-wallet bridge (Phantom, Solflare, Backpack all expose this
// shape). Mining only needs your address; launching needs a signature.

export interface InjectedWallet {
  publicKey: { toBase58(): string } | null;
  isConnected?: boolean;
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: { toBase58(): string } }>;
  disconnect(): Promise<void>;
  signAndSendTransaction(tx: unknown): Promise<{ signature: string }>;
}

export function findWallet(): InjectedWallet | null {
  const w = window as any;
  return w.phantom?.solana ?? w.solflare ?? w.backpack ?? w.solana ?? null;
}

const KEY = 'ingot.address';
export const savedAddress = () => localStorage.getItem(KEY) ?? '';
export const saveAddress = (a: string) => (a ? localStorage.setItem(KEY, a) : localStorage.removeItem(KEY));
export const isAddress = (a: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);

export async function connectWallet(): Promise<string> {
  const w = findWallet();
  if (!w) throw new Error('No Solana wallet found. Install Phantom, or paste your address instead.');
  const r = await w.connect();
  const a = r.publicKey.toBase58();
  saveAddress(a);
  return a;
}
