export function hashrate(h: number): string {
  if (!isFinite(h) || h <= 0) return '0 H/s';
  const units = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s'];
  let i = 0;
  while (h >= 1000 && i < units.length - 1) {
    h /= 1000;
    i++;
  }
  return `${h.toFixed(h >= 100 ? 0 : h >= 10 ? 1 : 2)} ${units[i]}`;
}

export function work(units: number): string {
  if (units <= 0) return '0';
  const exp = Math.log2(units);
  return exp >= 20 ? `2^${exp.toFixed(1)}` : Math.round(units).toLocaleString();
}

/** Raw base units -> human string. */
export function tokens(raw: string | number | bigint, decimals = 6, digits = 2): string {
  const v = BigInt(raw ?? 0);
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = Number(v % base) / Number(base);
  const n = Number(whole) + frac;
  if (n >= 1e9) return (n / 1e9).toFixed(digits) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(digits) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(digits) + 'K';
  return n.toLocaleString(undefined, { maximumFractionDigits: digits });
}

/** A payout round's length in words: "every minute", "every 5 minutes", "every hour". */
export function every(seconds: number): string {
  const unit = (n: number, word: string) => (n === 1 ? `every ${word}` : `every ${n} ${word}s`);
  if (seconds % 3600 === 0) return unit(seconds / 3600, 'hour');
  if (seconds % 60 === 0) return unit(seconds / 60, 'minute');
  return unit(seconds, 'second');
}

export const short = (s: string | null | undefined, n = 4) => (s ? `${s.slice(0, n)}…${s.slice(-n)}` : '—');

export function countdown(ms: number): string {
  if (ms <= 0) return 'settling…';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(sec).padStart(2, '0')}`;
}

export function ago(t: number): string {
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const solscan = (kind: 'tx' | 'account' | 'token', id: string) => `https://solscan.io/${kind}/${id}`;
