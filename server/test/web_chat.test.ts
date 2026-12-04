import { describe, expect, it } from 'vitest';
import { LINES, WELCOME } from '../src/copy.js';
import { loadEnv, WEB_CHAT_DB_CONFIRM } from '../src/env.js';
import { challengeS256 } from '../src/oauth/google.js';
import { WebSender } from '../src/web/sender.js';
import type { ChatItem } from '../src/web/routes.js';
import { baseEnv, harness, STUDENT } from './helpers.js';

const CLIENT = 'client-123.apps.googleusercontent.com';
const ORIGIN = 'http://localhost:3141';
const REDIRECT = `${ORIGIN}/web-auth/google/callback`;
const GOOGLE_ENV = {
  WEB_CHAT_ENABLED: 'true', GOOGLE_CLIENT_ID: CLIENT, GOOGLE_CLIENT_SECRET: 'google-secret-xyz', GOOGLE_REDIRECT_URI: 'https://saathi.example/api/oauth/google/callback',
  TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64'), PUBLIC_BASE_URL: 'https://saathi.example', GOOGLE_LOGIN_REDIRECT_URI: REDIRECT,
};
type Who = { sub: string; email: string; email_verified?: boolean; name?: string };
const ASHA: Who = { sub: 'g-asha', email: 'asha@example.com', email_verified: true, name: 'Asha' };
const BEN: Who = { sub: 'g-ben', email: 'ben@example.com', email_verified: true, name: 'Ben' };

/** Google's token endpoint: answers for whoever `who` is, and records each form it was sent. */
function fakeGoogle() {
  const g = {
    who: ASHA as Who,
    status: 200,
    forms: [] as URLSearchParams[],
    fetch: (async (_url: string, init: RequestInit) => {
      g.forms.push(new URLSearchParams(String(init.body)));
      const claims = { iss: 'https://accounts.google.com', aud: CLIENT, exp: Math.floor(Date.now() / 1000) + 3600, ...g.who };
      const body = g.status === 200 ? { access_token: 'ya29.ACCESS-never-stored', refresh_token: '1//REFRESH-never-stored', id_token: `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig` } : { error: 'invalid_grant' };
      return new Response(JSON.stringify(body), { status: g.status, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch,
  };
  return g;
}

async function setup(env: Record<string, string> = {}) {
  const g = fakeGoogle();
  const h = await harness({ web: new WebSender(), loginFetch: g.fetch, env: { ...GOOGLE_ENV, ...env } });
  type R = Awaited<ReturnType<typeof h.http.inject>>;
  const cookiesOf = (r: R) => ([] as string[]).concat((r.headers['set-cookie'] as string | string[] | undefined) ?? []);
  const jar = (r: R) => cookiesOf(r).map((c) => c.split(';')[0]!).filter((c) => !c.endsWith('=')).join('; ');
  const start = async () => new URL((await h.http.inject({ method: 'GET', url: '/web-auth/google/start' })).headers.location as string);
  const callback = (state: string, extra = '', ip = '127.0.0.1') => h.http.inject({ method: 'GET', url: `/web-auth/google/callback?code=4%2Fcode&state=${encodeURIComponent(state)}${extra}`, remoteAddress: ip });
  const login = async (who: Who, ip?: string) => {
    g.who = who;
    const cb = await callback((await start()).searchParams.get('state')!, '', ip);
    return { cb, cookie: jar(cb), cookies: cookiesOf(cb) };
  };
  const post = (url: string, cookie: string, payload: object, origin = ORIGIN) => h.http.inject({ method: 'POST', url, headers: { cookie, origin }, payload });
  const say = async (cookie: string, text: string) => {
    const r = await post('/web-chat', cookie, { text });
    await h.drain();
    return r;
  };
  const tap = async (cookie: string, buttonId: string) => {
    const r = await post('/web-chat/tap', cookie, { buttonId });
    await h.drain();
    return r;
  };
  const history = async (cookie: string, query = '') => {
    const r = await h.http.inject({ method: 'GET', url: `/web-chat/history${query}`, headers: { cookie } });
    return { status: r.statusCode, ...(r.statusCode === 200 ? (r.json() as { messages: ChatItem[]; more: boolean }) : { messages: [] as ChatItem[], more: false }) };
  };
  const lastCard = async (cookie: string) => (await history(cookie)).messages.filter((m) => m.card).at(-1)!;
  const signedIn = async (who: Who) => {
    const { cookie } = await login(who);
    await h.drain(); // the welcome
    return cookie;
  };
  return { ...h, g, start, callback, login, post, say, tap, history, lastCard, signedIn, jar };
}

describe('web chat sign-in with Google', () => {
  it('is a 404 unless WEB_CHAT_ENABLED=true', async () => {
    const h = await harness({ web: new WebSender() });
    expect((await h.http.inject({ method: 'GET', url: '/web-auth/google/start' })).statusCode).toBe(404);
    expect((await h.http.inject({ method: 'GET', url: '/web-chat/history' })).statusCode).toBe(404);
  });

  it('refuses production, a missing Google client or login redirect, and Supabase without the confirmation', () => {
    const on = { ...baseEnv, ...GOOGLE_ENV };
    expect(loadEnv(on).WEB_CHAT_ENABLED).toBe(true);
    expect(() => loadEnv({ ...on, NODE_ENV: 'production' })).toThrow(/WEB_CHAT_ENABLED/);
    expect(() => loadEnv({ ...baseEnv, WEB_CHAT_ENABLED: 'true', GOOGLE_LOGIN_REDIRECT_URI: REDIRECT })).toThrow(/GOOGLE_CLIENT_ID/);
    expect(() => loadEnv({ ...on, GOOGLE_LOGIN_REDIRECT_URI: '' })).toThrow(/GOOGLE_LOGIN_REDIRECT_URI/);
    expect(() => loadEnv({ ...on, GOOGLE_LOGIN_REDIRECT_URI: 'http://evil.example/web-auth/google/callback' })).toThrow(/GOOGLE_LOGIN_REDIRECT_URI/);
    const db = { ...on, SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_KEY: 'k' };
    expect(() => loadEnv(db)).toThrow(/WEB_CHAT_DB_CONFIRM/);
    expect(loadEnv({ ...db, WEB_CHAT_DB_CONFIRM }).WEB_CHAT_ENABLED).toBe(true);
    expect(() => loadEnv({ ...db, WEB_CHAT_DB_CONFIRM, REMINDERS_ENABLED: 'true' })).toThrow(/WEB_CHAT_ENABLED/);
  });

  it('sends the student to Google with only openid email profile, a state and an S256 challenge; the token request carries the matching verifier', async () => {
    const h = await setup();
    const auth = await h.start();
    expect(auth.origin + auth.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(auth.searchParams.get('scope')).toBe('openid email profile');
    expect(auth.searchParams.get('client_id')).toBe(CLIENT);
    expect(auth.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('access_type')).toBeNull(); // no refresh token is asked for
    const state = auth.searchParams.get('state')!;
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect([...h.store.webLoginStates.keys()]).not.toContain(state); // only its hash is kept

    const cb = await h.callback(state);
    expect(cb.headers.location).toBe(`${ORIGIN}/chat`);
    const form = h.g.forms[0]!;
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('redirect_uri')).toBe(REDIRECT);
    expect(challengeS256(form.get('code_verifier')!)).toBe(auth.searchParams.get('code_challenge'));
  });

  it('sets an HttpOnly, Secure, SameSite=Lax session cookie, stores only its hash and never Google tokens', async () => {
    const h = await setup();
    const { cookies, cookie } = await h.login(ASHA);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^saathi_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800$/);
    const token = cookie.split('=')[1]!;
    const dump = JSON.stringify(h.store, (_k, v) => (v instanceof Map ? [...v] : v));
    expect(dump).not.toContain(token);
    expect(dump).not.toContain('ACCESS-never-stored');
    expect(dump).not.toContain('REFRESH-never-stored');
    expect(h.store.oauthTokens).toHaveLength(0);
  });

  it('one student per Google sub: a new account gets the welcome once, and signing in again finds the same student', async () => {
    const h = await setup();
    const first = await h.signedIn(ASHA);
    expect((await h.history(first)).messages.map((m) => m.body)).toEqual([...WELCOME]);
    const again = await h.signedIn(ASHA);
    expect(again).not.toBe(first);
    expect((await h.history(again)).messages.map((m) => m.body)).toEqual([...WELCOME]);
    // same email, another Google account: another student
    const other = await h.signedIn({ ...ASHA, sub: 'g-asha-2' });
    expect((await h.history(other)).messages.map((m) => m.body)).toEqual([...WELCOME]);
    expect(h.store.webIdentities.size).toBe(2);
    expect(h.sender.sent).toEqual([]);
  });

  it('refuses a reused, unknown or missing state, a cancelled consent and a failed exchange', async () => {
    const h = await setup();
    const state = (await h.start()).searchParams.get('state')!;
    expect((await h.callback(state)).headers.location).toBe(`${ORIGIN}/chat`);
    const replay = await h.callback(state);
    expect(replay.headers.location).toBe(`${ORIGIN}/login?error=expired`);
    expect(replay.headers['set-cookie']).toBeUndefined();
    expect((await h.callback('x'.repeat(43))).headers.location).toBe(`${ORIGIN}/login?error=expired`);
    expect((await h.callback('')).headers.location).toBe(`${ORIGIN}/login?error=expired`);
    expect((await h.callback((await h.start()).searchParams.get('state')!, '&error=access_denied')).headers.location).toBe(`${ORIGIN}/login?error=cancelled`);
    h.g.status = 400;
    const failed = await h.callback((await h.start()).searchParams.get('state')!);
    expect(failed.headers.location).toBe(`${ORIGIN}/login?error=failed`);
    expect(failed.headers['set-cookie']).toBeUndefined();
  });

  it('logout revokes the session, and an expired session is refused', async () => {
    const h = await setup();
    const cookie = await h.signedIn(ASHA);
    expect((await h.post('/web-auth/logout', cookie, {}, 'http://evil.example')).statusCode).toBe(403);
    const out = await h.post('/web-auth/logout', cookie, {});
    expect(out.statusCode).toBe(200);
    expect(out.headers['set-cookie']).toMatch(/^saathi_session=; .*Max-Age=0$/);
    expect((await h.history(cookie)).status).toBe(401);
    expect((await h.post('/web-chat', cookie, { text: 'hi' })).statusCode).toBe(401);

    const later = await h.signedIn(ASHA);
    expect((await h.history(later)).status).toBe(200);
    for (const s of h.store.webSessions.values()) s.expires_at = Date.now() - 1;
    expect((await h.history(later)).status).toBe(401);
  });

  it('caps new students per IP per day', async () => {
    const h = await setup({ WEB_CHAT_SIGNUP_PER_IP_DAILY: '1' });
    expect((await h.login(ASHA, '10.0.0.9')).cb.headers.location).toBe(`${ORIGIN}/chat`);
    expect((await h.login(BEN, '10.0.0.9')).cb.headers.location).toBe(`${ORIGIN}/login?error=limit`);
    expect((await h.login(ASHA, '10.0.0.9')).cb.headers.location).toBe(`${ORIGIN}/chat`); // a known student is not new
    expect((await h.login(BEN, '10.0.0.10')).cb.headers.location).toBe(`${ORIGIN}/chat`);
  });
});

describe('linking a WhatsApp account', () => {
  async function withWhatsAppStudent() {
    const h = await setup();
    await h.store.upsertOAuthTokens({ student_id: h.student.id, provider: 'google', scopes: [], enc_refresh_token: Buffer.from('x'), enc_access_token: null, access_expires_at: null, google_sub: 'g-from-connect', google_email: 'Asha@Example.com' });
    await h.store.insertMessage({ student_id: h.student.id, direction: 'in', wa_message_id: 'wamid.OLD', kind: 'text', body: 'sent on WhatsApp' });
    return h;
  }

  it('asks first (no session yet), then Yes links the same verified email to the WhatsApp student', async () => {
    const h = await withWhatsAppStudent();
    const { cb, cookie, cookies } = await h.login(ASHA);
    expect(cb.headers.location).toBe(`${ORIGIN}/login?link=1`);
    expect(cookies[0]).toMatch(/^saathi_link=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    expect(h.store.webSessions.size).toBe(0);
    expect(h.store.webIdentities.size).toBe(0);
    const q = await h.http.inject({ method: 'GET', url: '/web-auth/link', headers: { cookie } });
    expect(q.json()).toEqual({ email: 'asha@example.com' });

    expect((await h.post('/web-auth/link', cookie, { link: true }, 'http://evil.example')).statusCode).toBe(403);
    const yes = await h.post('/web-auth/link', cookie, { link: true });
    expect(yes.statusCode).toBe(200);
    const session = h.jar(yes);
    expect(session).toMatch(/^saathi_session=/);
    expect((await h.history(session)).messages.map((m) => m.body)).toEqual(['sent on WhatsApp']);
    expect(h.store.webIdentities.get(ASHA.sub)).toMatchObject({ student_id: h.student.id });
    expect((await h.post('/web-auth/link', cookie, { link: true })).statusCode).toBe(410); // single use

    // a web message from the linked student is answered on the web, never on WhatsApp
    await h.say(session, 'hello from the web');
    expect((await h.history(session)).messages.at(-1)!.mine).toBe(false);
    expect(h.sender.sent).toEqual([]);
  });

  it('No makes a separate web student; the WhatsApp one is untouched', async () => {
    const h = await withWhatsAppStudent();
    const { cookie } = await h.login(ASHA);
    const no = await h.post('/web-auth/link', cookie, { link: false });
    const session = h.jar(no);
    await h.drain();
    expect((await h.history(session)).messages.map((m) => m.body)).toEqual([...WELCOME]);
    expect(h.store.webIdentities.get(ASHA.sub)!.student_id).not.toBe(h.student.id);
  });

  it('matches on the Google sub even with another email, but never on an unverified email', async () => {
    const h = await withWhatsAppStudent();
    expect((await h.login({ sub: 'g-from-connect', email: 'new@example.com', email_verified: true })).cb.headers.location).toBe(`${ORIGIN}/login?link=1`);
    expect((await h.login({ ...ASHA, sub: 'g-x', email_verified: false })).cb.headers.location).toBe(`${ORIGIN}/chat`);
  });
});

describe('web chat history and isolation', () => {
  it('saves both sides, loads them on a new sign-in, and pages older messages', async () => {
    const h = await setup();
    const cookie = await h.signedIn(ASHA);
    await h.say(cookie, 'first message');
    await h.say(cookie, 'second message');
    const all = (await h.history(cookie)).messages;
    expect(all.filter((m) => m.mine).map((m) => m.body)).toEqual(['first message', 'second message']);
    expect(all.filter((m) => !m.mine).length).toBeGreaterThan(WELCOME.length);
    expect(all.map((m) => m.seq)).toEqual([...all.map((m) => m.seq)].sort((a, b) => a - b));

    await h.post('/web-auth/logout', cookie, {});
    const again = await h.signedIn(ASHA);
    expect((await h.history(again)).messages).toEqual(all);
    expect((await h.history(again, `?after=${all.at(-2)!.seq}`)).messages).toEqual([all.at(-1)]);

    for (let i = 0; i < 30; i++) await h.say(again, `m${i}`);
    const page = await h.history(again);
    expect(page.messages).toHaveLength(50);
    expect(page.more).toBe(true);
    const older = await h.history(again, `?before=${page.messages[0]!.seq}`);
    expect(older.messages.at(-1)!.seq).toBeLessThan(page.messages[0]!.seq);
    expect(older.messages[0]!.body).toBe(WELCOME[0]);
    expect(older.more).toBe(false);
    expect((await h.history(again, '?before=1&after=2')).status).toBe(400);
    expect((await h.history(again, '?before=-1')).status).toBe(400);
  });

  it('rejects a missing session, a foreign origin and bad input', async () => {
    const h = await setup();
    expect((await h.post('/web-chat', '', { text: 'hi' })).statusCode).toBe(401);
    expect((await h.history('saathi_session=nope')).status).toBe(401);
    const cookie = await h.signedIn(ASHA);
    expect((await h.post('/web-chat', cookie, { text: 'hi' }, 'http://evil.example')).statusCode).toBe(403);
    expect((await h.post('/web-chat', cookie, { text: '   ' })).statusCode).toBe(400);
    expect((await h.post('/web-chat/tap', cookie, { buttonId: 'approve everything' })).statusCode).toBe(400);
    // the body cannot pick a student: an old-style sessionId is ignored, the cookie decides
    expect((await h.post('/web-chat', '', { sessionId: 'a'.repeat(40), text: 'hi' })).statusCode).toBe(401);
  });

  it('Yes goes through the decision path once; afterwards the card shows as decided with no buttons', async () => {
    const h = await setup();
    const cookie = await h.signedIn(ASHA);
    await h.say(cookie, 'remember: college=LPU');
    const card = await h.lastCard(cookie);
    expect(card.body).toContain('Save to your profile: College = LPU?');
    expect(card.buttons!.map((b) => b.title)).toEqual(['Yes', 'Edit', 'No']);
    expect(h.store.approvals.at(-1)!.status).toBe('pending');

    const yes = card.buttons!.find((b) => b.title === 'Yes')!.id;
    expect((await h.tap(cookie, yes)).statusCode).toBe(202);
    const after = (await h.history(cookie)).messages;
    expect(after.at(-1)!.body).toBe('Saved to your profile: College = LPU.');
    expect(after.find((m) => m.seq === card.seq)).toMatchObject({ card: true, decided: 'Approved' });
    expect(after.find((m) => m.seq === card.seq)!.buttons).toBeUndefined();
    expect(h.store.facts[0]).toMatchObject({ key: 'college', status: 'confirmed' });

    await h.tap(cookie, yes); // a second tap changes nothing
    expect(h.store.facts.filter((f) => f.key === 'college')).toHaveLength(1);
    expect(h.sender.sent).toEqual([]);
  });

  it('No and a forged hash: declined shows as decided; a forged hash is refused and the card stays pending', async () => {
    const h = await setup();
    const cookie = await h.signedIn(ASHA);
    await h.say(cookie, 'remember: branch=CSE');
    const card = await h.lastCard(cookie);
    const id = card.buttons!.find((b) => b.title === 'Yes')!.id;
    const forged = id.replace(/:([0-9a-f]{12}):yes$/, (_m, hh: string) => `:${hh[0] === 'a' ? 'b' : 'a'}${hh.slice(1)}:yes`);
    await h.tap(cookie, forged);
    expect((await h.history(cookie)).messages.at(-1)!.body).toBe(LINES.verifyFailed);
    expect(h.store.approvals.at(-1)!.status).toBe('pending');
    await h.tap(cookie, card.buttons!.find((b) => b.title === 'No')!.id);
    expect((await h.history(cookie)).messages.find((m) => m.seq === card.seq)).toMatchObject({ decided: 'Declined' });
    expect(h.store.facts).toHaveLength(0);
  });

  it("student A can neither read nor approve student B's messages and cards", async () => {
    const h = await setup();
    const a = await h.signedIn(ASHA);
    const b = await h.signedIn(BEN);
    await h.say(b, 'remember: college=LPU');
    await h.say(b, 'ben private note');
    const bCard = await h.lastCard(b);
    const bYes = bCard.buttons!.find((x) => x.title === 'Yes')!.id;

    const aSees = (await h.history(a)).messages;
    expect(aSees.map((m) => m.body)).toEqual([...WELCOME]);
    expect(JSON.stringify(aSees)).not.toContain('ben private note');
    expect((await h.history(a, '?after=0')).messages.map((m) => m.body)).toEqual([...WELCOME]);

    expect((await h.tap(a, bYes)).statusCode).toBe(404);
    const bApproval = h.store.approvals.find((x) => x.id === bYes.split(':')[1])!;
    expect(bApproval.status).toBe('pending');
    expect(h.store.facts.find((f) => f.student_id === bApproval.student_id)).toMatchObject({ status: 'suggested' });
    expect((await h.lastCard(b)).buttons).toBeDefined();
    // the WhatsApp student's data is not reachable from either web session
    await h.store.insertMessage({ student_id: h.student.id, direction: 'in', wa_message_id: 'wamid.W', kind: 'text', body: `from ${STUDENT}` });
    expect(JSON.stringify((await h.history(a)).messages)).not.toContain(STUDENT);
  });
});
