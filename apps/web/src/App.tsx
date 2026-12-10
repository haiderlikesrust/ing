import { useEffect, useState } from 'react';
import { Link, usePath } from './router.tsx';
import { getMeta, type Meta } from './api.ts';
import { BRAND, Logo } from './components/Logo.tsx';
import { TokenChip, TokenFooter } from './components/PlatformToken.tsx';
import { Home } from './pages/Home.tsx';
import { LaunchPage } from './pages/LaunchPage.tsx';
import { Create } from './pages/Create.tsx';
import { Ledger } from './pages/Ledger.tsx';
import { Me } from './pages/Me.tsx';
import { Security } from './pages/Security.tsx';

const LINKS: [string, string][] = [
  ['/', 'Launches'],
  ['/me', 'Rewards'],
  ['/ledger', 'Ledger'],
  ['/security', 'Security'],
];

export function App() {
  const path = usePath();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    getMeta().then(setMeta).catch(() => {});
  }, []);
  useEffect(() => setMenu(false), [path]);

  let page;
  const m = path.match(/^\/l\/([\w-]+)$/);
  if (m) page = <LaunchPage id={m[1]} />;
  else if (path === '/launch') page = <Create />;
  else if (path === '/ledger') page = <Ledger />;
  else if (path === '/me') page = <Me />;
  else if (path === '/security') page = <Security />;
  else page = <Home />;

  const links = LINKS.map(([to, label]) => (
    <Link key={to} to={to} className={to === '/' && m ? 'active' : undefined}>
      {label}
    </Link>
  ));

  return (
    <>
      <header className="nav">
        <div className="nav-inner">
          <Link to="/" className="brand" aria-label={`${BRAND} home`}>
            <Logo />
            {BRAND.toLowerCase()}
          </Link>
          <nav className="nav-links" aria-label="Main">{links}</nav>
          <div className="nav-right">
            {meta?.demo && <span className="pill demo">Demo</span>}
            {meta?.platformToken && <TokenChip token={meta.platformToken} />}
            <Link to="/launch" className="btn primary sm">Launch a coin</Link>
            <button className="menu-btn" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                {menu ? <path d="M4 4l10 10M14 4L4 14" /> : <path d="M3 6h12M3 12h12" />}
              </svg>
            </button>
          </div>
        </div>
        <nav className={'nav-sheet' + (menu ? ' open' : '')} aria-label="Menu">
          {links}
          <Link to="/launch">Launch a coin</Link>
          {meta?.platformToken && <TokenChip token={meta.platformToken} />}
        </nav>
      </header>
      <main key={path}>{page}</main>
      <footer>
        {meta?.platformToken && <TokenFooter token={meta.platformToken} />}
        <div className="wrap">
          <div>
            <div className="foot-brand">
              <Logo size={22} />
              {BRAND.toLowerCase()}
            </div>
            <p>Mined launches on pump.fun, paired with SOL or WBTC. No presale, no dev allocation, no program of our own.</p>
          </div>
          <div>
            <nav aria-label="Footer">
              <Link to="/">Launches</Link>
              <Link to="/launch">Launch a coin</Link>
              <Link to="/me">Rewards</Link>
              <Link to="/ledger">Ledger</Link>
              <Link to="/security">Security</Link>
            </nav>
            <div className="foot-key">ledger key {meta?.pq.ledger.fingerprint ?? '…'}</div>
          </div>
        </div>
      </footer>
    </>
  );
}
