import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buttonId } from '../src/approvals/card.js';
import { LINES } from '../src/copy.js';
import { MemoryStore } from '../src/db/memory.js';
import { loadEnv } from '../src/env.js';
import { issueConnectToken, sha256hex } from '../src/oauth/connectTokens.js';
import { exchangeAndStore, getGoogleAccessToken, type GoogleDeps } from '../src/oauth/google.js';
import { aadFor, decrypt, encrypt } from '../src/oauth/tokenCrypto.js';
import { redactText, setLiteralSecrets } from '../src/redact.js';
import { baseEnv, buttonPayload, harness, post, STUDENT, textPayload , replyAfter } from './helpers.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (over: Record<string, unknown> = {}) =>
  `${b64u({ alg: 'RS256' })}.${b64u({ iss: 'https://accounts.google.com', aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600, sub: 'g-123', email: 'asha@example.com', ...over })}.sig`;

/** In-test fake of Google's token and revoke endpoints. Verifies PKCE against the challenge sent to /auth. */
function fakeGoogle(o: { refresh?: boolean; scope?: string; revokeStatus?: number; idOver?: Record<string, unknown> } = {}) {
  const calls: { url: string; body: URLSearchParams }[] = [];
  const challenges = new Set<string>();
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ''));
    calls.push({ url, body });
    const json = (status: number, j: unknown) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/token') && body.get('grant_type') === 'authorization_code') {
      const ch = createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url');
      if (!challenges.has(ch) || body.get('code') !== 'good-code' || body.get('client_secret') !== 'GOCSPX-testsecret0000') return json(400, { error: 'invalid_grant' });
      return json(200, {
        access_token: 'ya29.access-one-xxxxxxxx', expires_in: 3599, token_type: 'Bearer', id_token: idToken(o.idOver),
        scope: o.scope ?? 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile',
        ...(o.refresh === false ? {} : { refresh_token: '1//refresh-one-xxxxxxxx' }),
      });
    }
    if (url.endsWith('/token') && body.get('grant_type') === 'refresh_token') {
      return body.get('refresh_token') === '1//refresh-one-xxxxxxxx' ? json(200, { access_token: 'ya29.access-two-xxxxxxxx', expires_in: 3599 }) : json(400, { error: 'invalid_grant' });
    }
    if (url.endsWith('/revoke')) return new Response('', { status: o.revokeStatus ?? 200 });
    return json(404, {});
  }) as unknown as typeof fetch;
  const deps = (store: MemoryStore): GoogleDeps => ({
    db: store,
    fetchImpl,
    endpoints: { auth: 'https://fake-google.test/auth', token: 'https://fake-google.test/token', revoke: 'https://fake-google.test/revoke' },
    cfg: { clientId: CLIENT_ID, clientSecret: 'GOCSPX-testsecret0000', redirectUri: 'https://saathi.test/api/oauth/google/callback', scopes: ['openid', 'email', 'profile'], key: randomBytes(32), publicBaseUrl: 'https://saathi.test', connectTtlMinutes: 15 },
  });
  return { calls, challenges, deps };
}

type H = Awaited<ReturnType<typeof harness>>;
async function connectLink(h: H) {
  const before = h.sender.sent.length;
  await post(h.http, textPayload(STUDENT, 'connect google'));
  await h.drain();
  const reply = replyAfter(h.sender.sent, before).body;
  const t = /connect\?t=([A-Za-z0-9_-]+)/.exec(reply)?.[1];
  expect(t).toBeTruthy();
  return t!;
}
async function start(h: H, g: ReturnType<typeof fakeGoogle>, t: string) {
  const r = await h.http.inject({ method: 'GET', url: `/api/oauth/google/start?t=${t}` });
  const loc = new URL(String(r.headers.location));
  if (loc.searchParams.get('code_challenge')) g.challenges.add(loc.searchParams.get('code_challenge')!);
  return { r, loc, state: loc.searchParams.get('state') };
}
const callback = (h: H, q: string) => h.http.inject({ method: 'GET', url: `/api/oauth/google/callback?${q}` });

describe('tokenCrypto', () => {
  const key = randomBytes(32);
  const aad = aadFor('student-a', 'google');
  it('round trip; two encryptions differ; tampered, wrong AAD and wrong key all fail', () => {
    const c1 = encrypt(key, 'secret-token', aad);
    const c2 = encrypt(key, 'secret-token', aad);
    expect(decrypt(key, c1, aad)).toBe('secret-token');
    expect(c1.equals(c2)).toBe(false);
    expect(c1[0]).toBe(1); // version byte
    const bad = Buffer.from(c1);
    bad[bad.length - 1]! ^= 1;
    expect(() => decrypt(key, bad, aad)).toThrow();
    expect(() => decrypt(key, c1, aadFor('student-b', 'google'))).toThrow();
    expect(() => decrypt(randomBytes(32), c1, aad)).toThrow();
  });
});

describe('oauth flow', () => {
  it('connect -> start -> callback: tokens stored only encrypted, PKCE verified, student told on WhatsApp', async () => {
    const g = fakeGoogle();
    const h = await harness({ google: g.deps });
    const t = await connectLink(h);
    expect(JSON.stringify([...h.store.toolExecs.values()])).not.toContain(t); // link token never stored in the replay cache
    expect(JSON.stringify(h.store.audit)).not.toContain(t);
    const { r, loc, state } = await start(h, g, t);
    expect(r.statusCode).toBe(302);
    expect(loc.origin + loc.pathname).toBe('https://fake-google.test/auth');
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: CLIENT_ID, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', scope: 'openid email profile' })) {
      expect(loc.searchParams.get(k)).toBe(v);
    }
    const st = [...h.store.oauthStates.values()][0]!;
    expect(st.code_verifier_enc.toString('latin1')).not.toMatch(/[A-Za-z0-9_-]{43}/); // verifier not stored in clear
    expect(h.store.oauthStates.has(sha256hex(state!))).toBe(true); // only the hash of state is stored

    const cb = await callback(h, `code=good-code&state=${state}`);
    expect(cb.headers.location).toBe('https://saathi.test/connect/done?status=ok');
    const row = h.store.oauthTokens[0]!;
    expect(row).toMatchObject({ student_id: h.student.id, google_sub: 'g-123', google_email: 'asha@example.com' });
    expect(row.enc_refresh_token.toString('latin1')).not.toContain('refresh-one');
    await h.drain();
    expect(h.sender.sent[h.sender.sent.length - 1]!.body).toBe(LINES.googleConnected);

    const again = await callback(h, `code=good-code&state=${state}`); // refreshed callback URL
    expect(again.headers.location).toBe('https://saathi.test/connect/done?status=fail');
    await h.drain();
    expect(h.sender.sent.filter((s) => s.body === LINES.googleConnected)).toHaveLength(1);
  });
  it('connect token is single use and expires', async () => {
    const g = fakeGoogle();
    const h = await harness({ google: g.deps });
    const t = await connectLink(h);
    expect((await start(h, g, t)).loc.hostname).toBe('fake-google.test');
    expect((await start(h, g, t)).loc.toString()).toBe('https://saathi.test/connect/done?status=fail');
    const t2 = await issueConnectToken(h.store, h.student.id, 15);
    h.store.connectTokens.get(sha256hex(t2))!.expires_at = Date.now() - 1;
    expect((await start(h, g, t2)).loc.toString()).toBe('https://saathi.test/connect/done?status=fail');
  });
  it('state: expired refused; the student always comes from the state row (A cannot store tokens for B)', async () => {
    const g = fakeGoogle();
    const h = await harness({ google: g.deps });
    const b = await h.store.createStudent('+919800000099', 'B');
    const { state } = await start(h, g, await issueConnectToken(h.store, h.student.id, 15));
    await callback(h, `code=good-code&state=${state}&student_id=${b.id}&student=${b.id}`);
    expect(h.store.oauthTokens.map((x) => x.student_id)).toEqual([h.student.id]);
    expect(h.store.oauthTokens.some((x) => x.student_id === b.id)).toBe(false);

    const s2 = await start(h, g, await issueConnectToken(h.store, h.student.id, 15));
    h.store.oauthStates.get(sha256hex(s2.state!))!.expires_at = Date.now() - 1;
    expect((await callback(h, `code=good-code&state=${s2.state}`)).headers.location).toContain('status=fail');
  });
  it('denied / cancelled stores nothing and sends the cancel line', async () => {
    const g = fakeGoogle();
    const h = await harness({ google: g.deps });
    const { state } = await start(h, g, await issueConnectToken(h.store, h.student.id, 15));
    const r = await callback(h, `error=access_denied&state=${state}`);
    expect(r.headers.location).toContain('status=fail');
    expect(h.store.oauthTokens).toHaveLength(0);
    await h.drain();
    expect(h.sender.sent[h.sender.sent.length - 1]!.body).toBe(LINES.googleCancelled);
  });
  it('missing refresh token, missing scope or a bad id_token: fail and store nothing', async () => {
    for (const opts of [{ refresh: false }, { scope: 'openid' }, { idOver: { aud: 'someone-else' } }, { idOver: { iss: 'https://evil.example' } }, { idOver: { exp: 1 } }]) {
      const g = fakeGoogle(opts);
      const h = await harness({ google: g.deps });
      const { state } = await start(h, g, await issueConnectToken(h.store, h.student.id, 15));
      expect((await callback(h, `code=good-code&state=${state}`)).headers.location).toContain('status=fail');
      expect(h.store.oauthTokens).toHaveLength(0);
      await h.drain();
      expect(h.sender.sent[h.sender.sent.length - 1]!.body).toBe(LINES.googleFailed);
    }
  });
  it('refresh helper: reuses a live access token, refreshes an expired one and re-encrypts it', async () => {
    const g = fakeGoogle();
    const h = await harness({ google: g.deps });
    const deps = g.deps(h.store); // one deps object (one key) for both the exchange and the refresh
    const verifier = 'v'.repeat(64);
    g.challenges.add(createHash('sha256').update(verifier).digest('base64url'));
    expect(await exchangeAndStore(deps, h.student.id, 'good-code', verifier)).toMatchObject({ ok: true });
    const before = g.calls.length;
    expect(await getGoogleAccessToken(deps, h.student.id)).toBe('ya29.access-one-xxxxxxxx');
    expect(g.calls.length).toBe(before);
    h.store.oauthTokens[0]!.access_expires_at = new Date(Date.now() - 1000).toISOString();
    expect(await getGoogleAccessToken(deps, h.student.id)).toBe('ya29.access-two-xxxxxxxx');
    expect(g.calls.length).toBe(before + 1);
    expect(decrypt(deps.cfg.key, h.store.oauthTokens[0]!.enc_access_token!, aadFor(h.student.id, 'google'))).toBe('ya29.access-two-xxxxxxxx');
  });
  it('disconnect needs a card; deletes the row even when revoke fails, and says so', async () => {
    const g = fakeGoogle({ revokeStatus: 503 });
    const h = await harness({ google: g.deps });
    const { state } = await start(h, g, await issueConnectToken(h.store, h.student.id, 15));
    await callback(h, `code=good-code&state=${state}`);
    expect(h.store.oauthTokens).toHaveLength(1);
    await post(h.http, textPayload(STUDENT, 'disconnect google'));
    await h.drain();
    expect(h.store.oauthTokens).toHaveLength(1); // nothing deleted before Yes
    const a = h.store.approvals[h.store.approvals.length - 1]!;
    await post(h.http, buttonPayload(STUDENT, buttonId(a, 'yes')));
    await h.drain();
    expect(h.store.oauthTokens).toHaveLength(0);
    expect(g.calls.some((c) => c.url.endsWith('/revoke'))).toBe(true);
    expect(h.sender.sent[h.sender.sent.length - 1]!.body).toMatch(/didn't confirm the revoke/);
  });
});

describe('modes (google)', () => {
  it('no Google env: boots, routes 404, tools answer "not configured"', async () => {
    const h = await harness();
    expect((await h.http.inject({ method: 'GET', url: '/api/oauth/google/start?t=x' })).statusCode).toBe(404);
    expect((await h.http.inject({ method: 'GET', url: '/api/oauth/google/callback?state=x' })).statusCode).toBe(404);
    await post(h.http, textPayload(STUDENT, 'connect google'));
    await h.drain();
    expect(h.sender.sent[h.sender.sent.length - 1]!.body).toMatch(/google_not_configured/);
  });
  it('env: partial Google vars or a bad TOKEN_ENC_KEY fail fast, by name only', () => {
    expect(() => loadEnv({ ...baseEnv, GOOGLE_CLIENT_ID: 'x' })).toThrow(/GOOGLE_CLIENT_ID/);
    const full = { ...baseEnv, GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'GOCSPX-abcdefghijkl', GOOGLE_REDIRECT_URI: 'https://s.test/cb', PUBLIC_BASE_URL: 'https://s.test' };
    expect(() => loadEnv({ ...full, TOKEN_ENC_KEY: Buffer.alloc(16).toString('base64') })).toThrow(/TOKEN_ENC_KEY/);
    try {
      loadEnv({ ...full, TOKEN_ENC_KEY: 'short' });
    } catch (e) {
      expect((e as Error).message).not.toContain('GOCSPX-abcdefghijkl');
    }
    expect(loadEnv({ ...full, TOKEN_ENC_KEY: randomBytes(32).toString('base64') }).googleOn).toBe(true);
  });
  it('the /connect page never redeems the token (it only links to the server route)', () => {
    const src = readFileSync(new URL('../../web/app/connect/page.tsx', import.meta.url), 'utf8');
    expect(src).toContain('/api/oauth/google/start?t=');
    expect(src).not.toMatch(/fetch\(|redeem|supabase|SERVICE_KEY|CLIENT_SECRET|TOKEN_ENC_KEY/);
  });
});

describe('redaction (phase 2 patterns)', () => {
  it('connect tokens, OAuth code/state, ya29., 1//, GOCSPX- and literal Google secrets', () => {
    setLiteralSecrets(['literal-token-enc-key-value-1234']);
    const out = redactText(
      'https://saathi.143.lat/connect?t=abcDEF123_-xyz and /cb?code=4/0AfJohXn&state=s7a7e9 ya29.a0AfB_byC1234567890 1//0gAbCdEfGhIjKlMn GOCSPX-AbCdEfGhIjKl literal-token-enc-key-value-1234',
    );
    for (const leak of ['abcDEF123', '4/0AfJohXn', 's7a7e9', 'a0AfB_byC', '0gAbCdEfGh', 'AbCdEfGhIjKl', 'literal-token-enc-key']) expect(out).not.toContain(leak);
    expect(out).toContain('connect?t=[REDACTED]');
  });
});

describe('redaction (phase 3 patterns)', () => {
  it('Google API error payloads that echo the Authorization header, alongside the phase 2 patterns', () => {
    const err = JSON.stringify({ error: { code: 401, message: 'Request had invalid authentication credentials.', details: [{ headers: { Authorization: 'Bearer ya29.leakyAccessToken123', authorization: 'shortTok99' } }] } });
    const out = redactText(`${err} authorization=abc123xyz Authorization: Bearer foo.bar.baz9 refresh 1//0gAbCdEfGhIjKlMn ya29.a0AfB_byC1234567890 GOCSPX-AbCdEfGhIjKl`);
    for (const leak of ['leakyAccessToken', 'shortTok99', 'abc123xyz', 'foo.bar.baz9', '0gAbCdEfGh', 'a0AfB_byC', 'AbCdEfGhIjKl']) expect(out).not.toContain(leak);
    expect(out).toContain('"Authorization":"[REDACTED]"');
  });
});

