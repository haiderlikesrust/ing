import { useEffect, useState, type AnchorHTMLAttributes } from 'react';

export function navigate(to: string) {
  history.pushState(null, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo({ top: 0 });
}

export function usePath() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  return path;
}

export function Link({ to, className, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  const active = location.pathname === to || (to !== '/' && location.pathname.startsWith(to));
  return (
    <a
      href={to}
      className={[className, active ? 'active' : ''].filter(Boolean).join(' ')}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(to);
      }}
      {...rest}
    >
      {children}
    </a>
  );
}
