/**
 * Fails if any server secret name (or a NEXT_PUBLIC_ variable) shows up in /web source or its build output.
 * Run after `npm run build` in /web:  npm run check:web-secrets
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../../web/', import.meta.url));
const FORBIDDEN = [
  'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_SECRET', 'TOKEN_ENC_KEY', 'WA_TOKEN', 'WA_APP_SECRET', 'WA_VERIFY_TOKEN',
  'ANTHROPIC_API_KEY', 'COARENA_API_KEY', 'SIGNUP_CODE_PEPPER', 'PHONE_HASH_PEPPER', 'NEXT_PUBLIC_', 'GOCSPX-', 'service_role',
  'POMERADO_API_KEY', 'LPU_LIVE_ENC_KEY', 'SARVAM_API_KEY', 'login_ref_enc', 'pom_',
];
const SKIP = new Set(['node_modules', 'cache', '.git']);

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(tsx?|jsx?|mjs|cjs|json|html|txt|map|env.*)$/.test(name) || name.startsWith('.env')) yield p;
  }
}

const roots = [join(WEB, 'app'), join(WEB, 'next.config.ts'), join(WEB, '.next')].filter(existsSync);
if (!existsSync(join(WEB, '.next'))) console.warn('note: web/.next not found; run `npm run build` in /web first to scan the build output too');
let scanned = 0;
const hits: string[] = [];
for (const root of roots) {
  for (const f of statSync(root).isDirectory() ? files(root) : [root]) {
    scanned++;
    const text = readFileSync(f, 'utf8');
    for (const word of FORBIDDEN) if (text.includes(word)) hits.push(`${f.replace(WEB, 'web/')}: ${word}`);
  }
}
if (hits.length) {
  console.error(`FAIL: server secret names found in /web:\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: scanned ${scanned} files in web/app, next.config.ts and web/.next; no server secret names`);
