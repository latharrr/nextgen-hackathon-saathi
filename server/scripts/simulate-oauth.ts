/**
 * End-to-end Google connect against a FAKE Google server started inside this script. Never calls real Google.
 *
 *   npm run simulate:oauth                      # WhatsApp "connect google" -> /start -> fake consent -> /callback -> WhatsApp reply, then disconnect
 *   npm run simulate:oauth -- --web http://127.0.0.1:3141   # also fetch the /connect page from a running web app
 *
 * Needs WA_SEND_MODE=mock and LLM_MODE=stub. Uses the in-memory store and a throwaway encryption key.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { MemoryStore } from '../src/db/memory.js';
import { loadEnv } from '../src/env.js';
import { loadDotEnv } from '../src/index.js';
import { log } from '../src/log.js';
import type { GoogleDeps } from '../src/oauth/google.js';
import { startSim } from './sim-lib.js';

loadDotEnv();
const env = loadEnv();
if (env.WA_SEND_MODE !== 'mock' || env.LLM_MODE !== 'stub') throw new Error('simulate:oauth needs WA_SEND_MODE=mock and LLM_MODE=stub');
log.level = 'warn';
const args = process.argv.slice(2);
const web = args.includes('--web') ? args[args.indexOf('--web') + 1] : undefined;
const PHONE = '+919990000077';
const CLIENT_ID = 'fake-client.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-fakeclientsecret';

// ---------------------------------------------------------------- fake Google
const codes = new Map<string, { challenge: string; redirect: string }>();
const seen: string[] = [];
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const fake = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://fake');
  let body = '';
  for await (const chunk of req) body += chunk;
  const form = new URLSearchParams(body);
  seen.push(`${req.method} ${url.pathname}`);
  const json = (status: number, j: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(j));
  if (url.pathname === '/auth') {
    // "consent screen": approve immediately and redirect back with a code
    const code = `code-${randomBytes(6).toString('hex')}`;
    codes.set(code, { challenge: url.searchParams.get('code_challenge') ?? '', redirect: url.searchParams.get('redirect_uri') ?? '' });
    const back = new URL(url.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state') ?? '');
    return res.writeHead(302, { location: back.toString() }).end();
  }
  if (url.pathname === '/token' && form.get('grant_type') === 'authorization_code') {
    const c = codes.get(form.get('code') ?? '');
    codes.delete(form.get('code') ?? '');
    const pkceOk = c && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === c.challenge;
    if (!c || !pkceOk || form.get('client_secret') !== CLIENT_SECRET || form.get('redirect_uri') !== c.redirect) return json(400, { error: 'invalid_grant' });
    return json(200, {
      access_token: 'ya29.fake-access', expires_in: 3599, refresh_token: '1//fake-refresh', token_type: 'Bearer',
      scope: 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile',
      id_token: `${b64u({ alg: 'none' })}.${b64u({ iss: 'https://accounts.google.com', aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600, sub: 'fake-sub-1', email: 'student@example.com' })}.x`,
    });
  }
  if (url.pathname === '/revoke') return res.writeHead(200).end();
  json(404, {});
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

// ---------------------------------------------------------------- Saathi, in-process, pointed at the fake
const store = new MemoryStore();
await store.createStudent(PHONE, 'Sim Student');
let sim: Awaited<ReturnType<typeof startSim>> | null = null;
const google: GoogleDeps = {
  db: store,
  endpoints: { auth: `${fakeBase}/auth`, token: `${fakeBase}/token`, revoke: `${fakeBase}/revoke` },
  cfg: {
    clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: 'set-below', scopes: ['openid', 'email', 'profile'], key: randomBytes(32),
    publicBaseUrl: web ?? 'https://saathi.example', connectTtlMinutes: 15,
  },
};
sim = await startSim({ env, store, log, google });
google.cfg.redirectUri = `${sim.base}/api/oauth/google/callback`;

const step = (s: string) => console.log(`\n== ${s}`);
const lastReply = () => sim!.sender.sent[sim!.sender.sent.length - 1]!;
let ok = true;
const check = (label: string, cond: boolean) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  ok &&= cond;
};

try {
  step('student: "connect google"');
  await sim.sendText(PHONE, 'connect google');
  await sim.idle();
  const reply = lastReply().body;
  console.log(`saathi: ${reply.replace(/t=[A-Za-z0-9_-]+/, 't=<token>')}`);
  const t = /connect\?t=([A-Za-z0-9_-]+)/.exec(reply)?.[1];
  check('reply carries a single-use connect link', !!t);

  if (web) {
    step(`GET ${web}/connect?t=<token> (web app)`);
    const page = await fetch(`${web}/connect?t=${t}`);
    const html = await page.text();
    check(`web /connect renders (HTTP ${page.status}) with a Connect Google button`, page.status === 200 && html.includes('/api/oauth/google/start?t='));
    check('web /connect sends no-store / no-referrer / DENY headers', page.headers.get('cache-control') === 'no-store' && page.headers.get('referrer-policy') === 'no-referrer' && page.headers.get('x-frame-options') === 'DENY');
  } else {
    console.log('(skipping the web page: pass --web http://127.0.0.1:3141 with the web app running)');
  }

  step('browser: GET /api/oauth/google/start?t=<token>');
  const start = await fetch(`${sim.base}/api/oauth/google/start?t=${t}`, { redirect: 'manual' });
  const toGoogle = new URL(start.headers.get('location') ?? 'http://x');
  check(`302 to Google auth with PKCE S256 (${toGoogle.origin}${toGoogle.pathname})`, start.status === 302 && toGoogle.searchParams.get('code_challenge_method') === 'S256');

  step('fake Google consent -> redirect back to /api/oauth/google/callback');
  const consent = await fetch(toGoogle, { redirect: 'manual' });
  const cbUrl = consent.headers.get('location')!;
  const cb = await fetch(cbUrl, { redirect: 'manual' });
  console.log(`callback -> ${cb.status} ${cb.headers.get('location')}`);
  check('callback redirects to /connect/done?status=ok', cb.headers.get('location')?.endsWith('/connect/done?status=ok') ?? false);
  await sim.idle();
  console.log(`saathi (WhatsApp): ${lastReply().body}`);
  check('WhatsApp says "Google is connected."', lastReply().body === 'Google is connected.');
  const row = store.oauthTokens[0];
  check('tokens stored encrypted only (no plaintext refresh token in the row)', !!row && !row.enc_refresh_token.toString('latin1').includes('fake-refresh'));

  step('replayed callback URL');
  const again = await fetch(cbUrl, { redirect: 'manual' });
  check('second use of the same state fails', again.headers.get('location')?.endsWith('status=fail') ?? false);
  const reuse = await fetch(`${sim.base}/api/oauth/google/start?t=${t}`, { redirect: 'manual' });
  check('second use of the same connect link fails', reuse.headers.get('location')?.endsWith('status=fail') ?? false);

  step('student: "disconnect google" -> card -> Yes');
  await sim.sendText(PHONE, 'disconnect google');
  await sim.idle();
  console.log(`saathi card: ${lastReply().body.split('\n')[0]}  [Yes] [Edit] [No]`);
  check('a card is sent and nothing is deleted yet', lastReply().kind === 'interactive' && store.oauthTokens.length === 1);
  await sim.pressButton(PHONE, 'yes');
  await sim.idle();
  console.log(`saathi: ${lastReply().body}`);
  check('Yes revokes at Google and deletes the row', store.oauthTokens.length === 0 && seen.includes('POST /revoke'));
  console.log(`\nfake Google saw: ${seen.join(', ')}`);
} finally {
  await sim.stop();
  fake.close();
}
console.log(ok ? '\nOAUTH SIMULATION PASSED' : '\nOAUTH SIMULATION FAILED');
process.exit(ok ? 0 : 1);
