// Writes the two environment blocks Dokploy needs, filled in from the keys on this machine:
//   secrets/dokploy.server.env   → the server application's Environment tab
//   secrets/dokploy.keeper.env   → the keeper application's Environment tab
// Both stay in secrets/, which git ignores. Nothing secret is printed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const secrets = resolve(root, process.env.SECRETS_DIR ?? 'secrets');
const b64 = (name: string) => {
  const file = resolve(secrets, name);
  if (!existsSync(file)) {
    console.error(`Missing ${file}. Run: npm run keygen`);
    process.exit(1);
  }
  return Buffer.from(JSON.stringify(JSON.parse(readFileSync(file, 'utf8')))).toString('base64');
};
const fill = (template: string, values: Record<string, string>) =>
  readFileSync(resolve(root, 'deploy', template), 'utf8')
    .split('\n')
    .map((line) => {
      const key = line.match(/^([A-Z0-9_]+)=/)?.[1];
      return key && values[key] !== undefined ? `${key}=${values[key]}` : line;
    })
    .join('\n');

const passphrase = process.env.VAULT_PASSPHRASE ?? '';
writeFileSync(resolve(secrets, 'dokploy.server.env'), fill('dokploy.env.example', { ORACLE_KEYS_B64: b64('oracle.json') }));
writeFileSync(
  resolve(secrets, 'dokploy.keeper.env'),
  fill('dokploy.keeper.env.example', { GUARDIAN_KEYS_B64: b64('guardian.json'), VAULT_KEM_B64: b64('vault-kem.json'), VAULT_PASSPHRASE: passphrase }),
);
console.log('Written:');
console.log('  secrets/dokploy.server.env   paste into the server application in Dokploy');
console.log('  secrets/dokploy.keeper.env   paste into the keeper application in Dokploy');
if (!passphrase) console.log('VAULT_PASSPHRASE was not set here, so fill that line in yourself.');
console.log('Keep both files private. They hold your signing keys.');
