import type { ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { config } from './config.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy':
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self' https:; worker-src 'self' blob:; frame-ancestors 'none'",
};

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

/** The built web app. Needs no database, so it is served even while this server waits to take over. */
export async function serveStatic(url: URL, res: ServerResponse) {
  if (!existsSync(config.webDist)) return sendJson(res, 404, { error: 'Web app not built. Run: npm run build' });
  let safe: string;
  try {
    safe = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  } catch {
    return sendJson(res, 400, { error: 'Bad path' });
  }
  let file = join(config.webDist, safe);
  const inside = file === config.webDist || file.startsWith(config.webDist + sep);
  if (!inside || !existsSync(file) || !extname(file)) {
    // A missing script or image is a 404. Only page routes fall back to the app shell.
    if (inside && extname(file)) return sendJson(res, 404, { error: 'Not found' });
    file = join(config.webDist, 'index.html');
  }
  const data = await readFile(file);
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    // Files under assets/ are named by content hash, so they never change.
    'cache-control': file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  res.end(data);
}
