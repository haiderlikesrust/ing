import { useEffect, useState } from 'react';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/** A quiet strip of real SHA-256d hashes, leading zeros picked out. */
export function HashStream() {
  const [rows, setRows] = useState<{ n: number; hex: string }[]>([]);
  useEffect(() => {
    let n = Math.floor(Math.random() * 1e9);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const tick = () => {
      // keep the best of a small batch so leading zeros show up
      let best = { n, hex: '' };
      for (let i = 0; i < 48; i++, n++) {
        const hex = bytesToHex(sha256(sha256(utf8ToBytes(`ingot:${n}`))));
        if (!best.hex || hex < best.hex) best = { n, hex };
      }
      setRows((r) => [best, ...r].slice(0, 6));
    };
    for (let i = 0; i < 6; i++) tick();
    if (reduce) return;
    const t = setInterval(tick, 700);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="stream" aria-hidden="true">
      {rows.map((r) => {
        const zeros = r.hex.match(/^0*/)![0].length;
        return (
          <div key={r.n} className={'row' + (zeros >= 3 ? ' hit' : '')}>
            <b>{r.hex.slice(0, zeros)}</b>
            {r.hex.slice(zeros)}
          </div>
        );
      })}
      <div className="label">Live SHA-256d nonce search</div>
    </div>
  );
}
