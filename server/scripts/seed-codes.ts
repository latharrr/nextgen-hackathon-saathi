/**
 * Seed one-time signup codes. Only peppered hashes reach the database.
 *   npm run seed-codes -- --generate 10     (prints the new codes ONCE; copy them now)
 *   SIGNUP_CODES=AAAA-BBBB-CC npm run seed-codes
 */
import { randomInt } from 'node:crypto';
import { loadEnv } from '../src/env.js';
import { loadDotEnv } from '../src/index.js';
import { SupabaseStore } from '../src/db/supabase.js';
import { CODE_ALPHABET, hashCode, looksLikeCode, normalizeCode } from '../src/redact.js';

loadDotEnv();
const env = loadEnv();
if (!env.SUPABASE_URL) throw new Error('SUPABASE_URL is not set: codes would be lost (in-memory store). Point at the dev project first.');

const i = process.argv.indexOf('--generate');
const n = i >= 0 ? Number(process.argv[i + 1]) : 0;
const generated = Array.from({ length: Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 0 }, () => {
  const c = Array.from({ length: 12 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
});
const fromEnv = (env.SIGNUP_CODES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const bad = fromEnv.filter((c) => !looksLikeCode(normalizeCode(c)));
if (bad.length) throw new Error(`${bad.length} SIGNUP_CODES entries are not valid codes (10-32 chars from ${CODE_ALPHABET})`);

const all = [...fromEnv, ...generated];
if (!all.length) throw new Error('nothing to seed: pass --generate N or set SIGNUP_CODES');
await new SupabaseStore(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY!).insertSignupCodes(all.map((c) => hashCode(env.SIGNUP_CODE_PEPPER, c)));

if (generated.length) {
  console.log(`New codes (shown once, not stored in plain text):\n${generated.join('\n')}`);
}
console.log(`Seeded ${all.length} code hash(es).`);
