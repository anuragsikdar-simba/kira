// Creates .env from .env.example with freshly generated secrets.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, '.env');
if (existsSync(target)) {
  console.error('.env already exists; not overwriting it (KIRA_SECRET decrypts your stored Google tokens).');
  process.exit(1);
}
const env = readFileSync(path.join(root, '.env.example'), 'utf8').replace(
  /^KIRA_SECRET=$/m,
  `KIRA_SECRET=${randomBytes(32).toString('base64url')}`,
);
writeFileSync(target, env, { mode: 0o600 });
console.log('Wrote .env with a generated KIRA_SECRET. Fill in KIRA_PUBLIC_URL, KIRA_LLM_*, ELEVENLABS_API_KEY and GOOGLE_* next.');
