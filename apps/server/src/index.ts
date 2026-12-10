// Entry point. Listens at once, then waits its turn for the database.
//
//   starting → standby → active → stopping
//
// A standby serves the web app and its health check, and holds API requests until it is active. That is
// what makes updates seamless: the new version starts next to the old one, reports healthy, and takes
// over the moment the old one lets go (docs/DOKPLOY.md).
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { config, loadOracleKeys, loadPublicKeys } from './config.ts';
import { createLock } from './coordinator.ts';
import { SECURITY_HEADERS, sendJson, serveStatic } from './static.ts';

type App = typeof import('./app.ts');
type State = 'starting' | 'standby' | 'active' | 'stopping';

/** How long an API request waits for a hand-over before it is told to retry. */
const HANDOVER_WAIT_MS = 20_000;
/** How long a stopping server gives running requests to finish. */
const DRAIN_MS = 8_000;

// Fail now, before reporting healthy, if this version could never serve. An update then rolls back
// instead of replacing a working server with a broken one.
loadOracleKeys();
loadPublicKeys();

let state: State = 'starting';
let app: App | undefined;
let activated!: (a: App) => void;
const ready = new Promise<App>((r) => (activated = r));
const lock = createLock(resolve(config.dbPath, '..', 'leader.lock'));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function health() {
  let ok = state === 'standby' || state === 'active';
  if (state === 'active') {
    try {
      app!.ping();
    } catch {
      ok = false;
    }
  }
  return { ok, state, mode: config.demo ? 'demo' : 'mainnet' };
}

const server = createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url ?? '/', 'http://local');
  try {
    if (url.pathname === '/api/health') {
      const h = health();
      return sendJson(res, h.ok ? 200 : 503, h);
    }
    if (!url.pathname.startsWith('/api/')) return await serveStatic(url, res);
    const a = app ?? (await Promise.race([ready, sleep(HANDOVER_WAIT_MS)]));
    if (!a || state === 'stopping') return sendJson(res, 503, { error: 'Updating. Try again in a moment.' }, { 'retry-after': '2' });
    await a.handleApi(req, res, url);
  } catch (e) {
    console.error(e);
    if (res.headersSent) res.end();
    else sendJson(res, 500, { error: 'Internal error' });
  }
});

server.listen(config.port, () => {
  console.log(`Ingot server on http://localhost:${config.port}${config.demo ? '  (DEMO mode)' : ''}`);
  takeOver().catch((e) => {
    console.error('[coordinator] could not start', e);
    process.exit(1);
  });
});

async function takeOver() {
  state = 'standby';
  for (let waited = false; !lock.tryAcquire(); waited = true) {
    if (state !== 'standby') return;
    if (!waited) console.log('[coordinator] standby: waiting for the running server to hand over the database');
    await sleep(250);
  }
  if (state !== 'standby') return lock.release();
  const loaded = await import('./app.ts');
  loaded.start();
  app = loaded;
  state = 'active';
  activated(loaded);
  console.log('[coordinator] active');
}

function shutdown(signal: string) {
  if (state === 'stopping') return;
  state = 'stopping';
  console.log(`[coordinator] ${signal}: finishing requests, then handing over`);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try {
      app?.stop();
    } catch (e) {
      console.error(e);
    }
    lock.release();
    process.exit(0);
  };
  server.close(finish);
  server.closeIdleConnections();
  setTimeout(() => {
    server.closeAllConnections();
    finish();
  }, DRAIN_MS).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
