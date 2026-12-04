import { describe, expect, it } from 'vitest';
import { LINES, WELCOME } from '../src/copy.js';
import { loadEnv, WA_CONFIRM, WEB_CHAT_DB_CONFIRM } from '../src/env.js';
import { WebSender, type WebMessage } from '../src/web/sender.js';
import { webAddress } from '../src/web/routes.js';
import { baseEnv, harness } from './helpers.js';

type H = Awaited<ReturnType<typeof harness>> & { web: WebSender };
const S1 = 'a'.repeat(32) + '-session-one';
const S2 = 'b'.repeat(32) + '-session-two';

async function setup(env: Record<string, string> = {}): Promise<H> {
  const web = new WebSender();
  const h = await harness({ web, env: { WEB_CHAT_ENABLED: 'true', ...env } });
  return { ...h, web };
}
const call = (h: H, path: string, payload: unknown, ip = '127.0.0.1') => h.http.inject({ method: 'POST', url: `/web-chat${path}`, payload: payload as object, remoteAddress: ip });
const say = async (h: H, sessionId: string, text: string) => {
  const r = await call(h, '', { sessionId, text });
  await h.drain();
  return r;
};
const tap = async (h: H, sessionId: string, buttonId: string) => {
  const r = await call(h, '/tap', { sessionId, buttonId });
  await h.drain();
  return r;
};
const inbox = async (h: H, sessionId: string, after = 0) => (await call(h, '/poll', { sessionId, after })).json().messages as WebMessage[];
const signUp = (h: H, sessionId: string) => say(h, sessionId, 'hi');
const lastCard = async (h: H, sessionId: string) => (await inbox(h, sessionId)).filter((m) => m.kind === 'card').at(-1)!;

describe('web chat route', () => {
  it('is a 404 unless WEB_CHAT_ENABLED=true', async () => {
    const h = await harness({ web: new WebSender() });
    expect((await h.http.inject({ method: 'POST', url: '/web-chat', payload: { sessionId: S1, text: 'hi' } })).statusCode).toBe(404);
  });

  it('refuses production, and a Supabase store without the confirmation, mock sends and the schedulers off', () => {
    const db = { ...baseEnv, WEB_CHAT_ENABLED: 'true', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_KEY: 'k' };
    expect(() => loadEnv({ ...baseEnv, WEB_CHAT_ENABLED: 'true', NODE_ENV: 'production' })).toThrow(/WEB_CHAT_ENABLED/);
    expect(() => loadEnv(db)).toThrow(/WEB_CHAT_DB_CONFIRM/);
    const ok = { ...db, WEB_CHAT_DB_CONFIRM: WEB_CHAT_DB_CONFIRM };
    expect(loadEnv(ok).WEB_CHAT_ENABLED).toBe(true);
    expect(() => loadEnv({ ...ok, REMINDERS_ENABLED: 'true' })).toThrow(/WEB_CHAT_ENABLED/);
    expect(() => loadEnv({ ...ok, WA_SEND_MODE: 'live', WA_TOKEN: 't', WA_LIVE_CONFIRM: WA_CONFIRM })).toThrow(/WA_SEND_MODE/);
  });

  it('needs no access code: the first message makes the student, gets the welcome and a reply, and never calls the WhatsApp sender', async () => {
    const h = await setup();
    expect((await say(h, S1, 'hello')).statusCode).toBe(202);
    const bodies = (await inbox(h, S1)).map((m) => m.body);
    expect(bodies.slice(0, 3)).toEqual([...WELCOME]);
    expect(bodies.length).toBeGreaterThan(3); // the message itself still gets a model reply
    expect(bodies).not.toContain(LINES.invite);
    const student = await h.store.findActiveStudentByPhone(webAddress(h.env.PHONE_HASH_PEPPER, S1));
    expect(student).not.toBeNull();
    expect(student!.wa_phone).toMatch(/^web:[0-9a-f]{32}$/);
    expect(JSON.stringify(h.store, (_k, v) => (v instanceof Map ? [...v] : v))).not.toContain(S1.slice(0, 32)); // only a hash of the session id is kept
    await say(h, S1, 'again'); // the welcome comes once per session
    expect((await inbox(h, S1)).filter((m) => m.body === WELCOME[0])).toHaveLength(1);
    expect(h.store.students.filter((s) => s.wa_phone.startsWith('web:'))).toHaveLength(1);
    expect(h.sender.sent).toEqual([]);
  });

  it('runs the same turn as WhatsApp and keeps each session to its own replies', async () => {
    const h = await setup();
    await signUp(h, S1);
    const before = (await inbox(h, S1)).at(-1)!.seq;
    await say(h, S1, 'remember: college=LPU');
    const msgs = await inbox(h, S1, before);
    expect(msgs.at(-1)).toMatchObject({ kind: 'card', body: expect.stringContaining('Save to your profile: College = LPU?') });
    expect(msgs.at(-1)!.buttons!.map((b) => b.title)).toEqual(['Yes', 'Edit', 'No']);
    expect(await inbox(h, S2)).toEqual([]);
    expect(h.sender.sent).toEqual([]);
  });

  it('rejects a bad session id, an empty message and a bad poll', async () => {
    const h = await setup();
    expect((await call(h, '', { sessionId: 'short', text: 'hi' })).statusCode).toBe(400);
    expect((await call(h, '', { sessionId: S1, text: '   ' })).statusCode).toBe(400);
    expect((await call(h, '', { sessionId: S1 })).statusCode).toBe(400);
    expect((await call(h, '/poll', { sessionId: S1, after: -1 })).statusCode).toBe(400);
  });

  it('caps new sessions per IP per day, so a script cannot make endless students', async () => {
    const h = await setup({ WEB_CHAT_SIGNUP_PER_IP_DAILY: '2' });
    const sid = (i: number) => `${'c'.repeat(32)}-${i}`;
    expect((await call(h, '', { sessionId: sid(1), text: 'AAAA-BBBB-CC' }, '10.0.0.9')).statusCode).toBe(202);
    expect((await call(h, '', { sessionId: sid(2), text: 'AAAA-BBBB-CD' }, '10.0.0.9')).statusCode).toBe(202);
    expect((await call(h, '', { sessionId: sid(3), text: 'AAAA-BBBB-CE' }, '10.0.0.9')).statusCode).toBe(429);
    expect((await call(h, '', { sessionId: sid(4), text: 'hi' }, '10.0.0.10')).statusCode).toBe(202);
  });
});

describe('web chat approval tap', () => {
  it('Yes goes through the decision path once; the model turn alone approves nothing', async () => {
    const h = await setup();
    await signUp(h, S1);
    await say(h, S1, 'remember: college=LPU');
    expect(h.store.approvals.at(-1)!.status).toBe('pending');
    expect(h.store.facts[0]).toMatchObject({ key: 'college', status: 'suggested' });

    const card = await lastCard(h, S1);
    const yes = card.buttons!.find((b) => b.title === 'Yes')!;
    expect((await tap(h, S1, yes.id)).statusCode).toBe(202);
    expect((await inbox(h, S1)).at(-1)!.body).toBe('Saved to your profile: College = LPU.');
    expect(h.store.facts[0]).toMatchObject({ key: 'college', status: 'confirmed', value: 'LPU' });
    expect(h.store.approvals.at(-1)!.status).toBe('consumed');

    await tap(h, S1, yes.id); // a second tap changes nothing
    expect((await inbox(h, S1)).at(-1)!.body).not.toContain('Saved');
    expect(h.store.facts.filter((f) => f.key === 'college')).toHaveLength(1);
    expect(h.sender.sent).toEqual([]);
  });

  it('No drops it; Edit asks for the change and makes a new card', async () => {
    const h = await setup();
    await signUp(h, S1);
    await say(h, S1, 'remember: branch=CSE');
    await tap(h, S1, (await lastCard(h, S1)).buttons!.find((b) => b.title === 'No')!.id);
    expect((await inbox(h, S1)).at(-1)!.body).toBe(LINES.declined);
    expect(h.store.facts).toHaveLength(0);

    await say(h, S1, 'remember: year=2');
    await tap(h, S1, (await lastCard(h, S1)).buttons!.find((b) => b.title === 'Edit')!.id);
    expect((await inbox(h, S1)).at(-1)!.body).toBe(LINES.editPrompt);
    await say(h, S1, '3');
    expect((await lastCard(h, S1)).body).toContain('Year = 3?');
  });

  it('refuses a changed hash and leaves the card pending', async () => {
    const h = await setup();
    await signUp(h, S1);
    await say(h, S1, 'remember: college=LPU');
    const id = (await lastCard(h, S1)).buttons![0]!.id;
    const forged = id.replace(/:([0-9a-f]{12}):yes$/, (_m, hh: string) => `:${hh[0] === 'a' ? 'b' : 'a'}${hh.slice(1)}:yes`);
    expect(forged).not.toBe(id);
    await tap(h, S1, forged);
    expect((await inbox(h, S1)).at(-1)!.body).toBe(LINES.verifyFailed);
    expect(h.store.approvals.at(-1)!.status).toBe('pending');
  });

  it("cannot approve another session's card", async () => {
    const h = await setup();
    await signUp(h, S1);
    await say(h, S1, 'remember: college=LPU');
    const yes = (await lastCard(h, S1)).buttons![0]!.id;
    await signUp(h, S2);
    await tap(h, S2, yes);
    expect((await inbox(h, S2)).at(-1)!.body).toBe(LINES.alreadyHandled);
    expect(h.store.approvals.at(-1)!.status).toBe('pending');
    expect(h.store.facts[0]).toMatchObject({ status: 'suggested' });
  });

  it('only queues a well-formed card button from a signed-in session', async () => {
    const h = await setup();
    expect((await call(h, '/tap', { sessionId: S1, buttonId: 'approve everything' })).statusCode).toBe(400);
    const wellFormed = `appr:${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}:${'a'.repeat(12)}:yes`;
    expect((await call(h, '/tap', { sessionId: S1, buttonId: wellFormed })).statusCode).toBe(403);
  });
});
