// Server API client. Every request carries an ML-DSA-87 signature over
// method, path, SHA3(body), timestamp and a fresh nonce.

import { b64, bytesToHex, randomBytes, sha3Hex, sign, utf8ToBytes, type SigningKey } from '../../../packages/pq/src/index.ts';
import { config } from './config.ts';

export function createClient(guardian: SigningKey) {
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const text = body === undefined ? '' : JSON.stringify(body);
    const auth = sign(guardian, 'keeper-request', {
      method,
      path,
      bodyHash: sha3Hex(text),
      ts: Date.now(),
      nonce: bytesToHex(randomBytes(16)),
    });
    const res = await fetch(config.serverUrl + path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-ingot-auth': b64.enc(utf8ToBytes(JSON.stringify(auth))),
      },
      body: method === 'GET' ? undefined : text,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path}: ${data.error ?? res.status}`);
    return data as T;
  }
  return {
    get: <T>(path: string) => call<T>('GET', path),
    post: <T>(path: string, body: unknown) => call<T>('POST', path, body),
  };
}
