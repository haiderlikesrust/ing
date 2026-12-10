// The platform's own coin. It is shown only when the server has PLATFORM_TOKEN_MINT set, and the
// address always comes from the server: this is the one place people can check it against a fake.

import { useState } from 'react';
import { Link } from '../router.tsx';
import { short, solscan } from '../format.ts';
import { Logo } from './Logo.tsx';

export interface PlatformToken {
  mint: string;
  symbol: string;
  launchId: string | null;
}

/** For browsers that refuse the clipboard API (plain http, some in-app browsers). */
function legacyCopy(text: string): boolean {
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  el.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(el);
  el.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  el.remove();
  return ok;
}

function useCopy(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const done = (ok: boolean) => {
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  const copy = () => {
    if (!navigator.clipboard) return done(legacyCopy(text));
    navigator.clipboard.writeText(text).then(
      () => done(true),
      () => done(legacyCopy(text)),
    );
  };
  return [copied, copy];
}

/** Compact button for the navigation bar: symbol and short address; a click copies the full address. */
export function TokenChip({ token }: { token: PlatformToken }) {
  const [copied, copy] = useCopy(token.mint);
  return (
    <button type="button" className={'token-chip' + (copied ? ' copied' : '')} onClick={copy} title={`Copy the $${token.symbol} address: ${token.mint}`}>
      <Logo size={15} />
      <span>${token.symbol}</span>
      <span className="addr" aria-live="polite">{copied ? 'Copied' : short(token.mint)}</span>
    </button>
  );
}

/** Full-width strip above the footer: the whole address, a copy button and where to trade it. */
export function TokenFooter({ token }: { token: PlatformToken }) {
  const [copied, copy] = useCopy(token.mint);
  return (
    <div className="token-foot">
      <div className="wrap">
        <div className="panel">
          <div className="who">
            <Logo size={28} />
            <div>
              <b>${token.symbol}</b>
              <span>The official Ingot token. Check the address before you buy.</span>
            </div>
          </div>
          <button type="button" className={'ca' + (copied ? ' copied' : '')} onClick={copy} aria-label={`Copy the $${token.symbol} address`}>
            <code>{token.mint}</code>
            <em aria-live="polite">{copied ? 'Copied' : 'Copy'}</em>
          </button>
          <div className="links">
            {token.launchId && <Link to={`/l/${token.launchId}`} className="btn sm">Mine it</Link>}
            <a className="btn sm" href={`https://pump.fun/coin/${token.mint}`} target="_blank" rel="noreferrer">pump.fun</a>
            <a className="btn sm" href={solscan('token', token.mint)} target="_blank" rel="noreferrer">Solscan</a>
          </div>
        </div>
      </div>
    </div>
  );
}
